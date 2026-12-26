import type { Logger } from "./logger.ts";
import type { BotStore } from "./store.ts";
import { describeError } from "./telegram.ts";
import type { SessionRecord, TelegramPort, TgMessage } from "./types.ts";

// Wrap only task output. User mirrors, topic notices and command replies use
// the regular port, so their message IDs never enter the deletion list.
export class TurnOutput {
  private readonly store: BotStore;
  private readonly logger: Logger;
  private readonly api: TelegramPort;

  constructor(store: BotStore, logger: Logger, api: TelegramPort) {
    this.store = store;
    this.logger = logger;
    this.api = api;
  }

  private async save(owner: SessionRecord) {
    try {
      await this.store.saveSession(owner);
    } catch (error) {
      this.logger.warn("turn.save_failed", { sessionID: owner.sessionID, error: describeError(error) });
    }
  }

  async begin(sessionID: string, promptID: string | undefined) {
    const owner = this.store.getSession(sessionID);
    if (!owner || owner.kind === "child" || owner.turnOutput?.promptID === promptID) return;
    if (promptID) owner.turnOutput = { promptID, ids: [] };
    else delete owner.turnOutput;
    await this.save(owner);
  }

  private async remember(chat: number, thread: number, sent: TgMessage[]) {
    const actualThread = sent[0]?.message_thread_id ?? thread;
    const owner = this.store.getByThread(chat, actualThread);
    if (!owner?.turnOutput || owner.kind === "child" || actualThread <= 1) return;
    for (const msg of sent) {
      if (msg.chat && msg.chat.id !== chat || msg.message_thread_id !== undefined && msg.message_thread_id !== actualThread) continue;
      if (Number.isSafeInteger(msg.message_id) && msg.message_id > 0) owner.turnOutput.ids.push(msg.message_id);
    }
    await this.save(owner);
  }

  wrap(port: TelegramPort): TelegramPort {
    const track = async <T extends TgMessage | TgMessage[]>(chat: number, thread: number, result: Promise<T>) => {
      const sent = await result;
      await this.remember(chat, thread, Array.isArray(sent) ? sent : [sent]);
      return sent;
    };
    return {
      ...port,
      sendText: (chat, thread, ...args) => track(chat, thread, port.sendText(chat, thread, ...args)),
      sendRichMarkdown: (chat, thread, ...args) => track(chat, thread, port.sendRichMarkdown(chat, thread, ...args)),
      sendPoll: params => track(params.chatId, params.threadId, port.sendPoll(params)),
    };
  }

  async remove(sessionID: string, chat: number, thread: number, promptID: string): Promise<number> {
    const owner = this.store.getSession(sessionID);
    if (!owner || owner.chatId !== chat || owner.threadId !== thread || thread <= 1 || owner.turnOutput?.promptID !== promptID) return 0;
    const ids = [...new Set(owner.turnOutput.ids)].reverse();
    const remaining: number[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      try {
        if (!this.api.deleteMessages) throw new Error("deleteMessages unavailable");
        await this.api.deleteMessages(chat, batch);
      } catch (error) {
        this.logger.warn("turn.delete_failed", { sessionID, count: batch.length, error: describeError(error) });
        remaining.push(...batch);
      }
    }
    if (remaining.length) owner.turnOutput.ids = remaining.reverse();
    else delete owner.turnOutput;
    await this.save(owner);
    return remaining.length;
  }
}
