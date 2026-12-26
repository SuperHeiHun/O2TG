import { t } from "./i18n.ts";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import { TELEGRAM_POLL_QUESTION_LIMIT } from "./format.ts";
import type { GatewayServices } from "./gateway-services.ts";
import type { PermissionRequest, SessionRecord, TgPollAnswer } from "./types.ts";

interface Pending {
  sessionID: string;
  requestID: string;
  chatId: number;
  threadId: number;
  messageId: number;
}

export class PermissionController {
  private readonly services: GatewayServices;
  private readonly pending = new Map<string, Pending>();

  constructor(services: GatewayServices) {
    this.services = services;
  }

  detachTopic(chatId: number, oldThread: number): Set<string> {
    const sessions = new Set<string>();
    for (const [id, item] of this.pending) {
      if (item.chatId !== chatId || item.threadId !== oldThread) continue;
      this.pending.delete(id);
      sessions.add(item.sessionID);
    }
    return sessions;
  }

  async ask(record: SessionRecord, request: PermissionRequest): Promise<void> {
    const { sessionID, chatId, threadId } = record;
    if (!isChatAllowed(this.services.config, chatId) || (request.sessionID && request.sessionID !== sessionID)) return;
    for (const item of this.pending.values()) {
      if (item.sessionID === sessionID && item.requestID === request.id) return;
    }
    const label = record.kind === "child" ? t("permission.child", record.agent || "subagent") : "";
    const details = [request.action, ...(request.resources ?? []), request.message].filter(Boolean).join("\n");
    const question = t("permission.title", label, details);
    try {
      const long = question.length > TELEGRAM_POLL_QUESTION_LIMIT;
      const ref = request.id.slice(-10);
      if (long) await this.services.telegram.sendText(chatId, threadId, t("permission.details", ref, question));
      const msg = await this.services.telegram.sendPoll({
        chatId, threadId, question: long ? t("permission.confirm", ref) : question,
        options: [{ text: t("permission.once") }, { text: t("permission.reject") }], isAnonymous: false, allowsMultipleAnswers: false,
      });
      if (!msg.poll?.id) throw new Error("Missing poll ID");
      this.pending.set(msg.poll.id, { chatId, threadId: msg.message_thread_id ?? record.threadId, sessionID, requestID: request.id, messageId: msg.message_id });
    } catch {
      await this.services.safeSend(chatId, threadId, t("permission.failed"));
    }
  }

  async close(sessionID: string, requestID?: string): Promise<void> {
    for (const [id, item] of this.pending) {
      if (item.sessionID !== sessionID || (requestID !== undefined && requestID !== item.requestID)) continue;
      this.pending.delete(id);
      try {
        await this.services.telegram.stopPoll(item.chatId, item.messageId);
      } catch {
        this.services.logger.debug("permission.stop_poll_failed", { sessionID });
      }
    }
  }

  async sync(record: SessionRecord): Promise<void> {
    const { sessionID } = record;
    const requests = await this.services.opencode.listPermissions(sessionID).catch(() => undefined);
    if (!requests) return;
    for (const item of this.pending.values()) {
      if (item.sessionID === sessionID && !requests.some(r => r.id === item.requestID)) await this.close(sessionID, item.requestID);
    }
    for (const request of requests) await this.ask(record, request);
  }

  async answer(answer: TgPollAnswer): Promise<boolean> {
    const item = this.pending.get(answer.poll_id);
    if (!item) return false;
    const { sessionID, requestID, chatId, threadId } = item;
    const { config, opencode, store, safeSend } = this.services;
    const record = store.getSession(sessionID);
    if (!record || record.chatId !== chatId || record.threadId !== threadId || !isChatAllowed(config, chatId) ||
        !answer.user || answer.user.is_bot || !isUserAllowed(config, answer.user.id)) return true;
    const ids = answer.option_ids;
    if (!Array.isArray(ids) || ids.length !== 1 || (ids[0] !== 0 && ids[0] !== 1)) return true;
    const decision = ids[0] === 0 ? "once" : "reject";
    let result: string;
    try {
      const requests = await opencode.listPermissions(sessionID);
      if (requests.some(r => r.id === requestID && (!r.sessionID || r.sessionID === sessionID))) {
        await opencode.replyPermission(sessionID, requestID, decision);
        result = decision === "once" ? t("permission.allowed") : t("permission.rejected");
      } else result = t("permission.expired");
    } catch {
      result = t("permission.unknown");
    }
    await this.close(sessionID, requestID);
    await safeSend(chatId, threadId, result);
    return true;
  }
}
