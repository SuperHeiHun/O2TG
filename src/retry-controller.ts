import { t } from "./i18n.ts";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import { TELEGRAM_POLL_QUESTION_LIMIT, truncateText } from "./format.ts";
import { describeError } from "./telegram.ts";
import type { SessionRecord, TgMessage, TgPollAnswer } from "./types.ts";
import type { GatewayServices } from "./gateway-services.ts";

const RETRY_OPTION_RETRY = 0;
const RETRY_OPTION_DECLINE = 1;

interface Services extends GatewayServices {
  sessionTreeIDs(id: string): string[];
  cancelPendingForms(ids: readonly string[], message: string): Promise<void>;
  rejectPendingPermissions(ids: readonly string[]): Promise<void>;
  beginPrompt(id: string, submittedAt: number, promptID: string): Promise<void>;
}

export class RetryController {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  // -- retry polls ----------------------------------------------------------

  async sendRetryPoll(
    owner: SessionRecord,
    targetSessionID: string,
    error: { type?: string | undefined; message?: string | undefined; status?: number | undefined },
  ): Promise<void> {
    await this.closeRetryPollsForRoot(owner.sessionID);
    const detail = [error.type, error.message].filter((part): part is string => typeof part === "string" && part.length > 0).join(": ");
    const question = truncateText(t("retry.question", detail ? `\n${detail}` : ""), TELEGRAM_POLL_QUESTION_LIMIT);
    let message: TgMessage;
    try {
      message = await this.services.telegram.sendPoll({
        chatId: owner.chatId,
        threadId: owner.threadId,
        question,
        options: [{ text: t("retry.yes") }, { text: t("retry.no") }],
        allowsMultipleAnswers: false,
        isAnonymous: false,
      });
    } catch (sendError) {
      this.services.logger.warn("retry_poll.send_failed", { sessionID: targetSessionID, error: describeError(sendError) });
      return;
    }
    const pollId = message?.poll?.id;
    if (!pollId || typeof message.message_id !== "number") {
      this.services.logger.warn("retry_poll.missing_id", { sessionID: targetSessionID });
      return;
    }
    await this.services.store.saveRetryPoll({
      pollId,
      chatId: owner.chatId,
      threadId: owner.threadId,
      messageId: message.message_id,
      rootSessionID: owner.sessionID,
      targetSessionID,
      ...(error.type ? { errorType: error.type } : {}),
      ...(error.message ? { errorMessage: error.message } : {}),
      createdAt: this.services.now(),
    });
    this.services.logger.info("retry_poll.created", { pollId, rootSessionID: owner.sessionID, targetSessionID });
  }

  private async closeRetryPoll(record: { pollId: string; chatId: number; messageId: number; resolved?: boolean }): Promise<void> {
    if (record.resolved === true) return;
    try {
      await this.services.telegram.stopPoll(record.chatId, record.messageId);
    } catch (error) {
      this.services.logger.debug("telegram.stop_poll.failed", {
        chatId: record.chatId,
        messageId: record.messageId,
        error: describeError(error),
      });
    }
    record.resolved = true;
    const full = this.services.store.getRetryPoll(record.pollId);
    if (full) {
      full.resolved = true;
      try {
        await this.services.store.saveRetryPoll(full);
      } catch (error) {
        this.services.logger.warn("retry_poll.save_failed", { pollId: record.pollId, error: describeError(error) });
      }
    }
  }

  async closeRetryPollsForRoot(rootSessionID: string): Promise<void> {
    for (const poll of this.services.store.listActiveRetryPolls(rootSessionID)) {
      await this.closeRetryPoll(poll);
    }
  }

  async closeRetryPollsForSession(sessionID: string): Promise<void> {
    for (const poll of this.services.store.listActiveRetryPolls()) {
      if (poll.targetSessionID === sessionID) await this.closeRetryPoll(poll);
    }
  }

  async closeRetryPollsForExecution(sessionID: string): Promise<void> {
    for (const poll of this.services.store.listActiveRetryPolls()) {
      if (poll.targetSessionID === sessionID || poll.rootSessionID === sessionID) {
        await this.closeRetryPoll(poll);
      }
    }
  }

  /** Returns true when the poll belongs to the retry flow (even if ignored). */
  async handleRetryPollAnswer(pollId: string, answer: TgPollAnswer): Promise<boolean> {
    const record = this.services.store.getRetryPoll(pollId);
    if (!record) return false;
    if (record.resolved === true) return true;

    const userId = answer.user?.id;
    if (!isUserAllowed(this.services.config, userId)) {
      this.services.logger.debug("retry_poll.ignored_user", { pollId, userId });
      return true;
    }
    if (!isChatAllowed(this.services.config, record.chatId)) return true;

    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    if (optionIds.length === 0) return true;
    const choice = optionIds[0];

    if (choice === RETRY_OPTION_DECLINE) {
      await this.closeRetryPoll(record);
      await this.services.safeSend(record.chatId, record.threadId, t("retry.skipped"));
      this.services.logger.info("retry_poll.declined", { pollId, userId });
      return true;
    }
    if (choice !== RETRY_OPTION_RETRY) return true;

    // First valid vote wins: stop the poll before doing any work.
    await this.closeRetryPoll(record);
    const target = this.services.store.getSession(record.targetSessionID);
    if (!target) {
      await this.services.safeSend(record.chatId, record.threadId, t("retry.missing"));
      return true;
    }
    const owner = this.services.store.getTopicOwner(target.sessionID) ?? target;
    const ownerID = owner.sessionID;
    const tree = target.sessionID === ownerID ? this.services.sessionTreeIDs(ownerID) : [target.sessionID];
    this.services.logger.info("retry_poll.accepted", { pollId, userId, targetSessionID: target.sessionID, ownerSessionID: ownerID });

    await this.services.cancelPendingForms(tree, t("retry.cancelForm"));
    await this.services.rejectPendingPermissions(tree);
    try {
      await this.services.opencode.interrupt(target.sessionID);
    } catch (error) {
      this.services.logger.debug("retry.interrupt_failed", { sessionID: target.sessionID, error: describeError(error) });
    }
    await this.services.safeSend(record.chatId, record.threadId, t("retry.running"));
    try {
      const submittedAt = this.services.now();
      await this.services.opencode.prompt({
        sessionID: target.sessionID,
        id: `msg_tg_retry_${pollId}`,
        text: this.services.config.useDefaultRetryPrompt ? t("retry.prompt") : this.services.config.retryPrompt,
        delivery: "steer",
        metadata: {
          source: "telegram-retry",
          pollId,
          chatId: record.chatId,
          threadId: record.threadId,
          userId: userId ?? null,
          pollMessageId: record.messageId,
        },
      });
      await this.services.beginPrompt(target.sessionID, submittedAt, `msg_tg_retry_${pollId}`);
    } catch (error) {
      this.services.logger.warn("retry.prompt_failed", { sessionID: target.sessionID, error: describeError(error) });
      await this.services.safeSend(record.chatId, record.threadId, t("retry.failed", truncateText(describeError(error), 300)));
    }
    return true;
  }
}
