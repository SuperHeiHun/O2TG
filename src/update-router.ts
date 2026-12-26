import { agentMenu } from "./agent-controller.ts";
import { t, withLanguage } from "./i18n.ts";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { SessionController } from "./session-controller.ts";
import type { SessionCleanup } from "./session-cleanup.ts";
import { contextUsage } from "./context-usage.ts";
import type { PermissionController } from "./permission-controller.ts";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import { buildTopicName, formatStatsLines, truncateText } from "./format.ts";
import type { FormController } from "./forms.ts";
import { describeError } from "./telegram.ts";
import type { SessionRecord, TgCallbackQuery, TgPollAnswer, TgUpdate } from "./types.ts";
import { asString } from "./event-payload.ts";
import type { GatewayServices } from "./gateway-services.ts";
import type { ModelController } from "./model-controller.ts";
import type { RetryController } from "./retry-controller.ts";
import type { ExecutionController } from "./execution-controller.ts";
import type { SettingsController } from "./settings-controller.ts";
import type { SteeringController } from "./steering-controller.ts";

const GENERAL_TOPIC_THREAD_ID = 1;

function helpText(): string {
  return [
    "🤖 OpenCode Telegram Bot",
    t("help.intro"),
    "",
    t("help.commands"),
    t("help.new"),
    t("help.status"),
    t("help.compact"),
    t("help.models"),
    t("help.agent"),
    t("help.stop"),
    t("help.model"),
    t("help.edit"),
    t("help.skip"),
    t("help.done"),
    t("help.cancel"),
    t("help.help"),
    t("help.settings"),
    "",
    t("help.polls"),
    t("help.shell"),
  ].join("\n");
}

interface Services extends GatewayServices {
  sessions: SessionController;
  permissions: PermissionController;
  forms: FormController;
  settings: SettingsController;
  models: ModelController;
  retries: RetryController;
  execution: ExecutionController;
  cleanup: SessionCleanup;
  steering: SteeringController;
  botUsername: () => string | undefined;
}

export class UpdateRouter {
  private readonly awaitingDirectory = new Map<string, number>();
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  async registerCommands(): Promise<void> {
    try {
      await this.services.telegram.setMyCommands([
        { command: "start", description: t("cmd.start") },
        { command: "new", description: t("cmd.new") },
        { command: "help", description: t("cmd.help") },
        { command: "status", description: t("cmd.status") },
        { command: "settings", description: t("cmd.settings") },
        { command: "compact", description: t("cmd.compact") },
        { command: "modellist", description: t("cmd.modellist") },
        { command: "agentmode", description: t("cmd.agent") },
        { command: "am", description: t("cmd.agent") },
        { command: "model", description: t("cmd.model") },
        { command: "stop", description: t("cmd.stop") },
        { command: "edit", description: t("cmd.edit") },
      ]);
    } catch (error) {
      this.services.logger.warn("telegram.commands.register_failed", { error: describeError(error) });
    }
  }

  // -- Telegram updates -----------------------------------------------------

  async processUpdate(update: TgUpdate): Promise<void> {
    if (!update) return;
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message);
      return;
    }
    if (update.poll_answer) {
      await this.handlePollAnswer(update.poll_answer);
      return;
    }
  }

  private async handleMessage(message: NonNullable<TgUpdate["message"]>): Promise<void> {
    const chatId = message.chat?.id;
    const userId = message.from?.id;
    const threadId = message.message_thread_id ?? (message.is_topic_message || message.chat?.is_forum ? GENERAL_TOPIC_THREAD_ID : undefined);
    if (typeof chatId !== "number") return;
    if (message.from?.is_bot === true) return;
    if (!isChatAllowed(this.services.config, chatId)) {
      this.services.logger.debug("tg.message.chat_ignored", { chatId });
      return;
    }
    if (!isUserAllowed(this.services.config, userId)) {
      this.services.logger.debug("tg.message.user_ignored", { chatId, userId });
      return;
    }
    if (message.poll) return;
    const photo = message.photo?.length ? message.photo.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b) : undefined;
    const image = photo ?? (message.document?.mime_type?.startsWith("image/") ? message.document : undefined);
    const text = message.text?.trim() ?? "";
    if (!text && !image) return;

    if (threadId === GENERAL_TOPIC_THREAD_ID && /^\/settings(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i.test(text)) {
      await this.services.settings.handleSettings(chatId, threadId);
      return;
    }
    if (typeof threadId !== "number") return;

    const record = this.services.store.getByThread(chatId, threadId);
    if (!image && text && userId !== undefined && (record || threadId === GENERAL_TOPIC_THREAD_ID)) {
      if (await this.handleNewSession(chatId, threadId, userId, text)) return;
    }
    if (!record) {
      this.services.logger.debug("tg.message.unknown_thread", { chatId, threadId });
      return;
    }

    if (image) {
      if (threadId === GENERAL_TOPIC_THREAD_ID) return;
      let attachment;
      try {
        if (!this.services.telegram.downloadImage) throw new Error("Image download unavailable");
        attachment = await this.services.telegram.downloadImage(image.file_id);
      } catch {
        await this.services.safeSend(chatId, threadId, t("image.invalid"));
        return;
      }
      await this.services.steering.steerRoot(record, message.caption?.trim() || t("image.prompt"), userId, message.message_id, chatId, threadId, attachment);
      return;
    }

    // Commands first.
    const commandMatch = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text);
    if (commandMatch) {
      const mention = commandMatch[2]?.toLowerCase();
      if (mention && this.services.botUsername() && mention !== this.services.botUsername()) {
        this.services.logger.debug("tg.message.other_bot_command", { chatId, threadId, mention });
        return;
      }
      const command = commandMatch[1]!.toLowerCase();
      if (await this.handleCommand(command, record, chatId, threadId, commandMatch[3] ?? "")) return;
    }

    // A pending form that expects free text (or accepts custom answers) takes priority.
    if (await this.services.forms.handleText(chatId, threadId, text, userId)) return;

    await this.services.steering.steerRoot(record, text, userId, message.message_id, chatId, threadId);
  }

  /** Returns true when the command was recognized and fully handled. */
  private async handleNewSession(chatId: number, threadId: number, userId: number, text: string): Promise<boolean> {
    const key = `${chatId}:${threadId}:${userId}`;
    const now = this.services.now();
    const match = /^\/(new|cancel)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(text);
    const waiting = this.awaitingDirectory.has(key);
    if (!waiting && match?.[1]?.toLowerCase() !== "new") return false;
    if (match?.[2] && match[2].toLowerCase() !== this.services.botUsername()) return true;
    const send = (message: string) => this.services.safeSend(chatId, threadId, message);
    if (match?.[1]?.toLowerCase() === "cancel") {
      this.awaitingDirectory.delete(key);
      await send(t("new.cancelled"));
      return true;
    }
    if (!match && /^\/(stop|status|help|start|edit|compact|model|modellist|m|agentmode|am|done|skip)(?:@\w+)?(?:\s|$)/i.test(text)) return false;
    if (!match && now >= this.awaitingDirectory.get(key)!) {
      this.awaitingDirectory.delete(key);
      await send(t("new.timeout"));
      return true;
    }
    const input = match ? match[3]?.trim() : text;
    if (!input) {
      if (await send(t("new.ask"))) {
        this.awaitingDirectory.set(key, now + 300_000);
      }
      return true;
    }
    const directory = input.replace(/^(["'])(.*)\1$/, "$2");
    const absolute = process.platform === "win32" ? /^[a-z]:[\\/]/i.test(directory) : path.isAbsolute(directory);
    if (!absolute || /[\r\n\0]/.test(directory) || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
      await send(t("new.invalid", waiting ? t("new.retry") : t("new.usage")));
      return true;
    }
    this.awaitingDirectory.delete(key);
    let session;
    try {
      if (!this.services.opencode.createSession) throw new Error("session.create unavailable");
      session = await this.services.opencode.createSession(directory);
    } catch {
      await send(t("new.failed"));
      return true;
    }
    try {
      await this.services.sessions.handleSessionCreated({
        type: "session.created", data: { sessionID: session.id, title: session.title, location: { directory } },
      });
      const topic = this.services.store.getSession(session.id);
      await send(t("new.created", topic?.topicName ?? session.id));
    } catch {
      await send(t("new.topicFailed", session.id));
    }
    return true;
  }

  private async handleCommand(
    command: string,
    record: SessionRecord,
    chatId: number,
    threadId: number,
    args = "",
  ): Promise<boolean> {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    switch (command) {
      case "help":
      case "start":
        await this.services.safeSend(chatId, threadId, helpText());
        return true;
      case "status":
        await this.services.safeSend(chatId, threadId, this.buildStatusText(record, chatId, threadId, await contextUsage(this.services.opencode, owner)));
        return true;
      case "compact":
        try {
          await this.services.opencode.compact(owner.sessionID);
          await this.services.safeSend(chatId, threadId, t("compact.requested"));
        } catch (error) {
          await this.services.safeSend(chatId, threadId, t("compact.requestFailed", truncateText(describeError(error), 300)));
        }
        return true;
      case "agentmode":
      case "am":
        await agentMenu(this.services, owner, args);
        return true;
      case "modellist":
        await this.services.models.handleModelList(owner);
        return true;
      case "stop": {
        const rootID = owner.sessionID;
        const tree = this.services.cleanup.sessionTreeIDs(rootID);
        await this.services.cleanup.cancelPendingForms(tree, t("stop.cancelForm"));
        await this.services.cleanup.rejectPendingPermissions(tree);
        let firstError: unknown;
        let failed = false;
        for (const sessionID of tree) {
          try {
            await this.services.opencode.interrupt(sessionID);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
            this.services.logger.debug("gateway.stop.interrupt_failed", { sessionID, error: describeError(error) });
          }
        }
        if (failed) {
          this.services.logger.warn("gateway.stop.failed", { sessionID: rootID, error: describeError(firstError) });
          await this.services.safeSend(chatId, threadId, t("stop.failed", truncateText(describeError(firstError), 300)));
        } else {
          await this.services.safeSend(chatId, threadId, t("stop.requested"));
        }
        return true;
      }
      case "model":
      case "m":
        await this.services.models.handleModelCommand(owner, chatId, threadId, args);
        return true;
      case "edit":
        await this.services.steering.handleEditCommand(owner, chatId, threadId);
        return true;
      case "skip":
      case "done":
      case "cancel": {
        const handled = await this.services.forms.handleCommand(chatId, threadId, command);
        if (!handled) await this.services.safeSend(chatId, threadId, t("form.none"));
        return true;
      }
      default:
        // Unknown slash commands are treated as ordinary text.
        return false;
    }
  }

  private async handleCallbackQuery(query: TgCallbackQuery): Promise<void> {
    let notice: string | undefined;
    let refreshCommands = false;
    try {
      const message = query.message;
      const chatId = message?.chat?.id;
      const threadId = message?.message_thread_id ?? (message?.is_topic_message || message?.chat?.is_forum ? GENERAL_TOPIC_THREAD_ID : undefined);
      const userId = query.from?.id;
      if ((query.data?.startsWith("ml:") || query.data?.startsWith("am:")) && message && typeof chatId === "number" && threadId &&
          threadId !== GENERAL_TOPIC_THREAD_ID && !query.from?.is_bot && isChatAllowed(this.services.config, chatId) && isUserAllowed(this.services.config, userId)) {
        const record = this.services.store.getByThread(chatId, threadId);
        if (!record) return;
        const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
        if (query.data.startsWith("am:")) await agentMenu(this.services, owner, query.data, message.message_id);
        else await this.services.models.handleModelList(owner, query.data, message.message_id, userId);
        return;
      }
      const key = query.data?.startsWith("settings:") ? query.data.slice("settings:".length) : undefined;
      if (
        typeof chatId === "number" &&
        threadId === GENERAL_TOPIC_THREAD_ID &&
        isChatAllowed(this.services.config, chatId) &&
        isUserAllowed(this.services.config, userId) &&
        message && !query.from?.is_bot &&
        (key === "silentToolNotifications" || key === "silentShellNotifications" || key === "showTps" || key === "zh-CN" || key === "en-US")
      ) {
        const previous = this.services.settings.language;
        notice = await this.services.settings.change(chatId, message.message_id, key);
        refreshCommands = previous !== this.services.settings.language;
      }
    } finally {
      try {
        await this.services.telegram.answerCallbackQuery(query.id, notice);
      } catch (error) {
        this.services.logger.debug("telegram.callback.answer_failed", { error: describeError(error) });
      }
      if (refreshCommands) await withLanguage(this.services.settings.language, () => this.registerCommands());
    }
  }

  private async handlePollAnswer(answer: TgPollAnswer): Promise<void> {
    const pollId = asString(answer?.poll_id);
    if (!pollId) return;
    if (await this.services.permissions.answer(answer)) return;
    if (await this.services.retries.handleRetryPollAnswer(pollId, answer)) return;
    if (await this.services.models.handleModelPollAnswer(pollId, answer)) return;
    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    await this.services.forms.handlePollAnswer(pollId, optionIds, answer.user?.id);
  }

  // -- status / helpers -----------------------------------------------------

  buildStatusText(record: SessionRecord, chatId: number, threadId: number, usage?: string): string {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    const lines: string[] = [t("status.title")];
    lines.push(t("status.session", record.title || t("status.untitled"), record.sessionID));
    if (record.kind === "child") {
      lines.push(t("status.child", record.agent || "subagent", owner.sessionID));
    } else {
      lines.push(t("status.topic", record.topicName || buildTopicName(record.title, record.sessionID, this.services.config.maxTopicNameLength)));
    }
    if (owner.agent) lines.push(t("common.agent", owner.agent));
    if (owner.model) lines.push(t("status.model", this.services.models.modelLabel(owner.model)));
    if (usage) lines.push(t("status.context", usage));
    if (owner.directory) lines.push(t("common.directory", owner.directory));
    const exec = this.services.execution.getExecution(owner.sessionID);
    lines.push(t("status.execution", exec ? t("status.running") : t("status.idle")));
    if (exec) {
      const statLines = formatStatsLines(exec.stats);
      if (statLines.length > 0) lines.push(...statLines);
    }
    const activeForms = this.services.forms.activeFormsInThread(chatId, threadId);
    lines.push(t("status.forms", activeForms.length > 0 ? activeForms.map((form) => form.title).join(t("common.separator")) : t("status.none")));
    const retries = this.services.store.listActiveRetryPolls(owner.sessionID);
    lines.push(t("status.retries", retries.length > 0 ? t("status.count", retries.length) : t("status.none")));
    return lines.join("\n");
  }
}
