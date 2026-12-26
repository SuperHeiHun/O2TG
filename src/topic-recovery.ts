import { buildTopicName } from "./format.ts";
import type { GatewayServices } from "./gateway-services.ts";
import { t } from "./i18n.ts";
import { describeError, isMissingTopicError } from "./telegram.ts";
import type { TelegramPort } from "./types.ts";

type Services = Omit<GatewayServices, "safeSend"> & {
  moved(rootID: string, chatId: number, oldThread: number, newThread: number): void;
};

// All sends run inside the gateway queue. Only outgoing traffic follows a move;
// incoming updates must still match the current persisted topic exactly.
export function withTopicRecovery(services: Services): TelegramPort {
  const { telegram, store, opencode, config, logger, now } = services;
  const moved = new Map<number, string>();
  const retryAfter = new Map<string, number>();

  async function send<T>(chatId: number, threadId: number, deliver: (thread: number) => Promise<T>): Promise<T> {
    if (chatId !== config.chatId || threadId <= 1) return deliver(threadId);
    const previous = moved.get(threadId);
    const current = previous && store.getSession(previous);
    if (current && current.chatId === chatId) threadId = current.threadId;
    try {
      return await deliver(threadId);
    } catch (error) {
      if (!isMissingTopicError(error)) throw error;
      const owner = store.getByThread(chatId, threadId);
      if (!owner || owner.kind === "child" || owner.threadId !== threadId) throw error;
      const rootID = owner.sessionID;
      if ((retryAfter.get(rootID) ?? -1) > now()) throw error;
      const active = await opencode.listActiveSessionIDs();
      if (!active.some(id => store.getTopicOwner(id)?.sessionID === rootID)) throw error;

      // A timed-out create may have succeeded on Telegram. Never loop on it.
      retryAfter.set(rootID, now() + 60_000);
      const name = buildTopicName(owner.topicName || owner.title, rootID, config.maxTopicNameLength);
      const { message_thread_id: replacement } = await telegram.createForumTopic(chatId, name, { retries: 0 });
      if (!Number.isSafeInteger(replacement) || replacement <= 1 || store.getByThread(chatId, replacement)) throw error;
      moved.set(threadId, rootID);
      await store.moveTopic(owner, replacement, now()).catch(cause => {
        logger.error("topic.recovery_save_failed", { sessionID: rootID, threadId: replacement, error: describeError(cause) });
      });
      services.moved(rootID, chatId, threadId, replacement);
      logger.info("topic.recreated", { sessionID: rootID, threadId: replacement, previousThreadId: threadId });
      await telegram.sendText(chatId, replacement, t("topic.recreated"), { silent: true }).catch(cause => {
        logger.warn("topic.recovery_notice_failed", { threadId: replacement, error: describeError(cause) });
      });
      return deliver(replacement);
    }
  }

  return {
    getMe: () => telegram.getMe(),
    setMyCommands: commands => telegram.setMyCommands(commands),
    answerCallbackQuery: (...args) => telegram.answerCallbackQuery(...args),
    editMessageText: (...args) => telegram.editMessageText(...args),
    createForumTopic: (...args) => telegram.createForumTopic(...args),
    editForumTopic: (...args) => telegram.editForumTopic(...args),
    stopPoll: (...args) => telegram.stopPoll(...args),
    get downloadImage() { return telegram.downloadImage?.bind(telegram); },
    sendText: (chat, thread, ...args) => send(chat, thread, id => telegram.sendText(chat, id, ...args)),
    sendRichMarkdown: (chat, thread, ...args) => send(chat, thread, id => telegram.sendRichMarkdown(chat, id, ...args)),
    sendPoll: params => send(params.chatId, params.threadId, id => telegram.sendPoll({ ...params, threadId: id })),
  };
}
