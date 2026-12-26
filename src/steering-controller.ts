import { t } from "./i18n.ts";
import { formatEditResult, truncateText } from "./format.ts";
import type { SessionCleanup } from "./session-cleanup.ts";
import { isSessionBusyError } from "./opencode.ts";
import { describeError } from "./telegram.ts";
import type { RevertInfo, SessionRecord } from "./types.ts";
import { findLastUserMessage } from "./event-payload.ts";
import type { GatewayServices } from "./gateway-services.ts";
import type { RetryController } from "./retry-controller.ts";
import type { ExecutionController } from "./execution-controller.ts";

const EDIT_BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 1500] as const;

interface Services extends GatewayServices {
  turns: import("./turn-output.ts").TurnOutput;
  cleanup: SessionCleanup;
  execution: ExecutionController;
  retries: RetryController;
  sleep: (ms: number) => Promise<void>;
}

export class SteeringController {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  // -- steering from Telegram ----------------------------------------------

  async steerRoot(
    record: SessionRecord,
    text: string,
    userId: number | undefined,
    messageId: number,
    chatId: number,
    threadId: number,
    image?: { uri: string; name: string },
  ): Promise<void> {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    const rootID = owner.sessionID;
    await this.services.retries.closeRetryPollsForRoot(rootID);
    const tree = this.services.cleanup.sessionTreeIDs(rootID);
    await this.services.cleanup.cancelPendingForms(tree, t("steer.cancelForm"));
    await this.services.cleanup.rejectPendingPermissions(tree);
    try {
      await this.services.opencode.interrupt(rootID);
    } catch (error) {
      this.services.logger.debug("gateway.steer.interrupt_failed", { sessionID: rootID, error: describeError(error) });
    }
    try {
      const submittedAt = this.services.now();
      const promptID = `msg_tg_${Math.abs(chatId)}_${messageId}`;
      await this.services.opencode.prompt({
        sessionID: rootID,
        id: promptID,
        text,
        ...(image ? { files: [image] } : {}),
        delivery: "steer",
        metadata: { source: "telegram", chatId, threadId, userId: userId ?? null, messageId },
      });
      await this.services.execution.beginPrompt(rootID, submittedAt, promptID);
    } catch (error) {
      if (image) {
        this.services.logger.warn("gateway.steer.image_failed", { sessionID: rootID });
        await this.services.safeSend(chatId, threadId, t("steer.imageFailed"));
        return;
      }
      this.services.logger.warn("gateway.steer.prompt_failed", { sessionID: rootID, error: describeError(error) });
      await this.services.safeSend(chatId, threadId, t("steer.failed", truncateText(describeError(error), 300)));
    }
  }

  // -- /edit: interrupt + revert to the previous user turn ------------------

  async handleEditCommand(owner: SessionRecord, chatId: number, threadId: number): Promise<void> {
    const rootID = owner.sessionID;
    await this.services.retries.closeRetryPollsForRoot(rootID);
    const tree = this.services.cleanup.sessionTreeIDs(rootID);
    await this.services.cleanup.cancelPendingForms(tree, t("edit.cancelForm"));
    await this.services.cleanup.rejectPendingPermissions(tree);
    for (const sessionID of tree) {
      try {
        await this.services.opencode.interrupt(sessionID);
      } catch (error) {
        this.services.logger.debug("gateway.edit.interrupt_failed", { sessionID, error: describeError(error) });
      }
    }

    let found: { id?: string; text: string } | undefined;
    try {
      found = findLastUserMessage(await this.services.opencode.context(rootID));
    } catch (error) {
      this.services.logger.debug("gateway.edit.context_failed", { sessionID: rootID, error: describeError(error) });
    }
    const messageID = found?.id ?? owner.lastUserMessageID;
    if (!messageID) {
      await this.services.safeSend(chatId, threadId, t("edit.missing"));
      return;
    }
    const promptText = found?.text ?? owner.lastUserPrompt ?? "";

    let revert: RevertInfo | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt <= EDIT_BUSY_RETRY_DELAYS_MS.length; attempt++) {
      try {
        revert = await this.services.opencode.stageRevert(rootID, messageID, { files: true });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isSessionBusyError(error) || attempt >= EDIT_BUSY_RETRY_DELAYS_MS.length) break;
        const delay = EDIT_BUSY_RETRY_DELAYS_MS[attempt]!;
        this.services.logger.debug("gateway.edit.busy_retry", { sessionID: rootID, messageID, attempt: attempt + 1, delayMs: delay });
        await this.services.sleep(delay);
      }
    }
    if (lastError !== undefined || !revert) {
      const failure = lastError ?? new Error(t("edit.noResult"));
      this.services.logger.warn("gateway.edit.revert_failed", { sessionID: rootID, messageID, error: describeError(failure) });
      await this.services.safeSend(chatId, threadId, t("edit.failed", truncateText(describeError(failure), 300)));
      return;
    }
    for (const id of tree) this.services.execution.clearExecution(id);
    const failed = revert.messageID === messageID ? await this.services.turns.remove(rootID, chatId, threadId, messageID) : 0;
    const result = formatEditResult(promptText, revert);
    await this.services.safeSend(chatId, threadId, failed ? `${result}\n${t("edit.cleanupFailed", failed)}` : result);
    this.services.logger.info("gateway.edit.reverted", { sessionID: rootID, messageID, files: revert.files?.length ?? 0 });
  }
}
