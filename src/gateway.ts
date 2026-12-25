import { isChatAllowed, isUserAllowed } from "./config.ts";
import { buildTopicName, formatDuration, formatEditResult, formatStatsLines, truncateText } from "./format.ts";
import { FormController, type FormRoute } from "./forms.ts";
import type { Logger } from "./logger.ts";
import { parseModelRef } from "./models.ts";
import { isAlreadySettledError, isSessionBusyError } from "./opencode.ts";
import { BotStore } from "./store.ts";
import { describeError } from "./telegram.ts";
import type {
  BotConfig,
  FormAnswer,
  FormInfo,
  OpenCodeEvent,
  OpenCodePort,
  PermissionRequest,
  RevertInfo,
  SendTextOptions,
  SessionRecord,
  ShellInfo,
  StorageLike,
  TelegramPort,
  TgCallbackQuery,
  TgMessageEntity,
  TgPollAnswer,
  TgUpdate,
} from "./types.ts";
import { asRecord, asString, asNumber, parseFormInfo, findLastUserMessage, eventSessionID } from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";
import { ModelController } from "./model-controller.ts";
import { RetryController } from "./retry-controller.ts";
import { SessionController } from "./session-controller.ts";
import { ExecutionController } from "./execution-controller.ts";


export interface GatewayOptions {
  config: BotConfig;
  telegram: TelegramPort;
  opencode: OpenCodePort;
  storage: StorageLike;
  logger: Logger;
  now?: () => number;
  botUsername?: string;
  /** Injectable sleep used while retrying `/edit` revert staging. */
  sleep?: (ms: number) => Promise<void>;
}

const EDIT_BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 1500] as const;
const GENERAL_TOPIC_THREAD_ID = 1;
const GLOBAL_SETTINGS_KEY = "tg/global-settings";

function helpText(): string {
  return [
    "🤖 OpenCode Telegram Bot",
    "直接在本话题发送文字：会打断 OpenCode 当前执行并把消息发给它（steer）。",
    "",
    "命令：",
    "/status 查看当前会话状态",
    "/compact 压缩当前会话上下文",
    "/modellist 按提供商选择并切换模型",
    "/stop 停止当前执行（含子代理）",
    "/M 用投票切换最近使用的模型；/M <模型名或 ID> 直接切换",
    "/edit 打断当前执行并回退到上一条用户消息",
    "/skip 跳过可选表单字段",
    "/done 立即提交多选并完成表单",
    "/cancel 取消当前表单",
    "/help 显示本帮助",
    "在 General 话题使用 /settings 调整 Bot 全局工具静默通知与 TPS 显示。",
    "",
    "投票/表单：单选直接点选；多选选好后稍等自动提交，或发送 /done 立即提交。",
    "Shell 命令的开始/结束会以静默消息通知；助手回复使用 Rich Messages 渲染（可在配置中关闭）。",
  ].join("\n");
}

/**
 * Orchestrates OpenCode events and Telegram updates:
 * topics per session, mirrored text/tool activity, forms, retry polls and steering.
 *
 * Every public entry point (`handleUpdate`, `handleEvent`, timers) is serialized
 * through one queue so state mutations never interleave.
 */
export class Gateway {
  private readonly config: BotConfig;
  private readonly telegram: TelegramPort;
  private readonly opencode: OpenCodePort;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly store: BotStore;
  private readonly forms: FormController;

  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private botUsername?: string;
  private readonly storage: StorageLike;
  private globalSettings: GlobalBotSettings = { silentToolNotifications: false, silentShellNotifications: true, showTps: true };


  private readonly models: ModelController;
  private readonly retries: RetryController;
  private readonly sessions: SessionController;
  private readonly execution: ExecutionController;

  constructor(options: GatewayOptions) {
    this.config = options.config;
    this.telegram = options.telegram;
    this.opencode = options.opencode;
    this.logger = options.logger;
    this.storage = options.storage;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.botUsername = options.botUsername ? options.botUsername.replace(/^@/, "").toLowerCase() : undefined;
    this.store = new BotStore(options.storage);
    this.forms = new FormController({
      config: this.config,
      port: this.opencode,
      telegram: this.telegram,
      store: this.store,
      logger: this.logger,
      now: this.now,
      enqueue: (task) => this.enqueue(task),
    });
    const services: GatewayServices = {
      config: this.config,
      telegram: this.telegram,
      opencode: this.opencode,
      logger: this.logger,
      store: this.store,
      now: this.now,
      safeSend: this.safeSend.bind(this),
    };
    this.models = new ModelController(services);
    this.retries = new RetryController({
      ...services,
      sessionTreeIDs: this.sessionTreeIDs.bind(this),
      cancelPendingForms: this.cancelPendingForms.bind(this),
      rejectPendingPermissions: this.rejectPendingPermissions.bind(this),
      beginPrompt: (...args) => this.execution.beginPrompt(...args),
    });
    this.sessions = new SessionController({
      ...services,
      forms: this.forms,
      processEvent: this.processEvent.bind(this),
      clearExecution: (...args) => this.execution.clearExecution(...args),
      closeRetryPollsForSession: (...args) => this.retries.closeRetryPollsForSession(...args),
      closeModelPollsForSession: (...args) => this.models.closeModelPollsForSession(...args),
    });
    this.execution = new ExecutionController({
      ...services,
      settings: () => this.globalSettings,
      enqueue: this.enqueue.bind(this),
      safeSendRich: this.safeSendRich.bind(this),
      safeSendShell: this.safeSendShell.bind(this),
      recordForEvent: (...args) => this.sessions.recordForEvent(...args),
      closeRetryPollsForExecution: (...args) => this.retries.closeRetryPollsForExecution(...args),
      sendRetryPoll: (...args) => this.retries.sendRetryPoll(...args),
      withModel: (...args) => this.models.withModel(...args),
    });
  }

  // -- lifecycle ------------------------------------------------------------

  async init(): Promise<void> {
    await this.store.load();
    try {
      const saved = asRecord(await this.storage.get(GLOBAL_SETTINGS_KEY));
      if (typeof saved.silentToolNotifications === "boolean") this.globalSettings.silentToolNotifications = saved.silentToolNotifications;
      if (typeof saved.silentShellNotifications === "boolean") this.globalSettings.silentShellNotifications = saved.silentShellNotifications;
      if (typeof saved.showTps === "boolean") this.globalSettings.showTps = saved.showTps;
    } catch (error) {
      this.logger.warn("settings.load_failed", { error: describeError(error) });
    }
    try {
      await this.telegram.setMyCommands([
        { command: "start", description: "开始使用 / 查看帮助" },
        { command: "help", description: "查看帮助" },
        { command: "status", description: "查看会话状态" },
        { command: "settings", description: "在 General 话题调整 Bot 全局设置" },
        { command: "compact", description: "压缩会话上下文" },
        { command: "modellist", description: "按提供商选择并切换模型" },
        { command: "model", description: "切换模型" },
        { command: "stop", description: "停止当前执行" },
        { command: "edit", description: "回退到上一条用户消息" },
      ]);
    } catch (error) {
      this.logger.warn("telegram.commands.register_failed", { error: describeError(error) });
    }
    this.logger.info("gateway.ready", { sessions: this.store.listSessions().length });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.execution.shutdown();
    await this.forms.shutdown();
  }

  setBotUsername(username: string | undefined): void {
    const clean = username?.trim().replace(/^@/, "").toLowerCase();
    if (clean) this.botUsername = clean;
  }

  getOffset(): number | undefined {
    return this.store.getOffset();
  }

  async setOffset(offset: number): Promise<void> {
    await this.store.setOffset(offset);
  }

  // -- serialized queue -----------------------------------------------------

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.closed) return;
      try {
        await task();
      } catch (error) {
        this.logger.error("gateway.task.failed", { error: describeError(error) });
      }
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  handleUpdate(update: TgUpdate): Promise<void> {
    return this.enqueue(() => this.processUpdate(update));
  }

  handleEvent(event: OpenCodeEvent): Promise<void> {
    return this.enqueue(() => this.processEvent(event));
  }

  /** Wait until queued work, tool flush timers and form timers have settled. */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.enqueue(async () => {});
      if (!this.execution.hasPendingFlushTimers()) {
        await this.forms.waitForIdle(Math.max(50, deadline - Date.now()));
        if (!this.execution.hasPendingFlushTimers()) {
          await this.enqueue(async () => {});
          return;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
  }


  // -- Telegram updates -----------------------------------------------------

  private async processUpdate(update: TgUpdate): Promise<void> {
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
    if (!isChatAllowed(this.config, chatId)) {
      this.logger.debug("tg.message.chat_ignored", { chatId });
      return;
    }
    if (!isUserAllowed(this.config, userId)) {
      this.logger.debug("tg.message.user_ignored", { chatId, userId });
      return;
    }
    if (message.poll) return;
    const rawText = message.text;
    if (typeof rawText !== "string") return;
    const text = rawText.trim();
    if (!text) return;

    if (threadId === GENERAL_TOPIC_THREAD_ID && /^\/settings(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i.test(text)) {
      await this.handleSettings(chatId, threadId);
      return;
    }
    if (typeof threadId !== "number") return;

    const record = this.store.getByThread(chatId, threadId);
    if (!record) {
      this.logger.debug("tg.message.unknown_thread", { chatId, threadId });
      return;
    }

    // Commands first.
    const commandMatch = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text);
    if (commandMatch) {
      const mention = commandMatch[2]?.toLowerCase();
      if (mention && this.botUsername && mention !== this.botUsername) {
        this.logger.debug("tg.message.other_bot_command", { chatId, threadId, mention });
        return;
      }
      const command = commandMatch[1]!.toLowerCase();
      if (await this.handleCommand(command, record, chatId, threadId, commandMatch[3] ?? "")) return;
    }

    // A pending form that expects free text (or accepts custom answers) takes priority.
    if (await this.forms.handleText(chatId, threadId, text, userId)) return;

    await this.steerRoot(record, text, userId, message.message_id, chatId, threadId);
  }

  /** Returns true when the command was recognized and fully handled. */
  private async handleCommand(
    command: string,
    record: SessionRecord,
    chatId: number,
    threadId: number,
    args = "",
  ): Promise<boolean> {
    const owner = this.store.getTopicOwner(record.sessionID) ?? record;
    switch (command) {
      case "help":
      case "start":
        await this.safeSend(chatId, threadId, helpText());
        return true;
      case "status":
        await this.safeSend(chatId, threadId, this.buildStatusText(record, chatId, threadId));
        return true;
      case "compact":
        try {
          await this.opencode.compact(owner.sessionID);
          await this.safeSend(chatId, threadId, "🗜️ 已请求压缩会话上下文；OpenCode 会在合适的步骤边界执行摘要。");
        } catch (error) {
          await this.safeSend(chatId, threadId, `⚠️ 压缩请求失败：${truncateText(describeError(error), 300)}`);
        }
        return true;
      case "modellist":
        await this.models.handleModelList(owner);
        return true;
      case "stop": {
        const rootID = owner.sessionID;
        const tree = this.sessionTreeIDs(rootID);
        await this.cancelPendingForms(tree, "用户请求停止，已取消表单");
        await this.rejectPendingPermissions(tree);
        let firstError: unknown;
        let failed = false;
        for (const sessionID of tree) {
          try {
            await this.opencode.interrupt(sessionID);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
            this.logger.debug("gateway.stop.interrupt_failed", { sessionID, error: describeError(error) });
          }
        }
        if (failed) {
          this.logger.warn("gateway.stop.failed", { sessionID: rootID, error: describeError(firstError) });
          await this.safeSend(chatId, threadId, `⚠️ 停止失败：${truncateText(describeError(firstError), 300)}`);
        } else {
          await this.safeSend(chatId, threadId, "⏹ 已请求停止当前执行。");
        }
        return true;
      }
      case "model":
      case "m":
        await this.models.handleModelCommand(owner, chatId, threadId, args);
        return true;
      case "edit":
        await this.handleEditCommand(owner, chatId, threadId);
        return true;
      case "skip":
      case "done":
      case "cancel": {
        const handled = await this.forms.handleCommand(chatId, threadId, command);
        if (!handled) await this.safeSend(chatId, threadId, "ℹ️ 当前没有等待回答的表单。");
        return true;
      }
      default:
        // Unknown slash commands are treated as ordinary text.
        return false;
    }
  }

  private async handleSettings(chatId: number, threadId: number, toggle?: keyof GlobalBotSettings): Promise<void> {
    if (toggle) {
      this.globalSettings[toggle] = !this.globalSettings[toggle];
      try {
        await this.storage.set(GLOBAL_SETTINGS_KEY, { ...this.globalSettings });
      } catch (error) {
        this.globalSettings[toggle] = !this.globalSettings[toggle];
        this.logger.warn("settings.save_failed", { error: describeError(error) });
        await this.safeSend(chatId, threadId, "⚠️ 设置保存失败，请稍后重试。");
        return;
      }
    }
    const silent = this.globalSettings.silentToolNotifications;
    const silentShell = this.globalSettings.silentShellNotifications;
    const tps = this.globalSettings.showTps;
    const text = [
      "⚙️ Bot 全局设置（仅影响之后的消息）",
      `工具调用消息静默通知：${silent ? "开" : "关"}`,
      `Shell 消息静默通知：${silentShell ? "开" : "关"}`,
      `执行总结显示 TPS：${tps ? "开" : "关"}`,
    ].join("\n");
    await this.safeSend(chatId, threadId, text, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: `工具消息静默：${silent ? "开" : "关"}`, callback_data: "settings:silentToolNotifications" }],
          [{ text: `Shell 消息静默：${silentShell ? "开" : "关"}`, callback_data: "settings:silentShellNotifications" }],
          [{ text: `TPS 显示：${tps ? "开" : "关"}`, callback_data: "settings:showTps" }],
        ],
      },
    });
  }

  private async handleCallbackQuery(query: TgCallbackQuery): Promise<void> {
    try {
      const message = query.message;
      const chatId = message?.chat?.id;
      const threadId = message?.message_thread_id ?? (message?.is_topic_message || message?.chat?.is_forum ? GENERAL_TOPIC_THREAD_ID : undefined);
      const userId = query.from?.id;
      if (query.data?.startsWith("ml:") && message && typeof chatId === "number" && threadId &&
          threadId !== GENERAL_TOPIC_THREAD_ID && !query.from?.is_bot && isChatAllowed(this.config, chatId) && isUserAllowed(this.config, userId)) {
        const record = this.store.getByThread(chatId, threadId);
        if (record) await this.models.handleModelList(this.store.getTopicOwner(record.sessionID) ?? record, query.data, message.message_id, userId);
        return;
      }
      const key = query.data?.startsWith("settings:") ? query.data.slice("settings:".length) : undefined;
      if (
        typeof chatId === "number" &&
        threadId === GENERAL_TOPIC_THREAD_ID &&
        isChatAllowed(this.config, chatId) &&
        isUserAllowed(this.config, userId) &&
        (key === "silentToolNotifications" || key === "silentShellNotifications" || key === "showTps")
      ) {
        await this.handleSettings(chatId, threadId, key);
      }
    } finally {
      try {
        await this.telegram.answerCallbackQuery(query.id);
      } catch (error) {
        this.logger.debug("telegram.callback.answer_failed", { error: describeError(error) });
      }
    }
  }

  private async handlePollAnswer(answer: TgPollAnswer): Promise<void> {
    const pollId = asString(answer?.poll_id);
    if (!pollId) return;
    if (await this.retries.handleRetryPollAnswer(pollId, answer)) return;
    if (await this.models.handleModelPollAnswer(pollId, answer)) return;
    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    await this.forms.handlePollAnswer(pollId, optionIds, answer.user?.id);
  }

  // -- steering from Telegram ----------------------------------------------

  private async steerRoot(
    record: SessionRecord,
    text: string,
    userId: number | undefined,
    messageId: number,
    chatId: number,
    threadId: number,
  ): Promise<void> {
    const owner = this.store.getTopicOwner(record.sessionID) ?? record;
    const rootID = owner.sessionID;
    await this.retries.closeRetryPollsForRoot(rootID);
    const tree = this.sessionTreeIDs(rootID);
    await this.cancelPendingForms(tree, "用户发送了新消息，已取消表单");
    await this.rejectPendingPermissions(tree);
    try {
      await this.opencode.interrupt(rootID);
    } catch (error) {
      this.logger.debug("gateway.steer.interrupt_failed", { sessionID: rootID, error: describeError(error) });
    }
    try {
      const submittedAt = this.now();
      await this.opencode.prompt({
        sessionID: rootID,
        id: `msg_tg_${Math.abs(chatId)}_${messageId}`,
        text,
        delivery: "steer",
        metadata: { source: "telegram", chatId, threadId, userId: userId ?? null, messageId },
      });
      await this.execution.beginPrompt(rootID, submittedAt);
    } catch (error) {
      this.logger.warn("gateway.steer.prompt_failed", { sessionID: rootID, error: describeError(error) });
      await this.safeSend(chatId, threadId, `⚠️ 发送失败：${truncateText(describeError(error), 300)}`);
    }
  }

  private sessionTreeIDs(rootSessionID: string): string[] {
    const ids = [rootSessionID];
    for (const child of this.store.findChildren(rootSessionID)) {
      if (!ids.includes(child.sessionID)) ids.push(child.sessionID);
    }
    return ids;
  }

  private async cancelPendingForms(sessionIDs: ReadonlyArray<string>, message: string): Promise<void> {
    try {
      await this.forms.cancelActiveFormsForSessions(sessionIDs, message);
    } catch (error) {
      this.logger.warn("gateway.cancel_forms.failed", { sessionIDs, error: describeError(error) });
    }
    for (const sessionID of sessionIDs) {
      let listed: FormInfo[] = [];
      try {
        listed = await this.opencode.listForms(sessionID);
      } catch (error) {
        this.logger.debug("gateway.list_forms.failed", { sessionID, error: describeError(error) });
        continue;
      }
      for (const form of listed) {
        if (this.forms.hasActiveForm(form.id)) continue;
        try {
          await this.opencode.cancelForm(sessionID, form.id, message);
        } catch (error) {
          if (!isAlreadySettledError(error)) {
            this.logger.debug("gateway.cancel_form.failed", { sessionID, formID: form.id, error: describeError(error) });
          }
        }
      }
    }
  }

  private async rejectPendingPermissions(sessionIDs: ReadonlyArray<string>): Promise<void> {
    for (const sessionID of sessionIDs) {
      let permissions: PermissionRequest[] = [];
      try {
        permissions = await this.opencode.listPermissions(sessionID);
      } catch (error) {
        this.logger.debug("gateway.list_permissions.failed", { sessionID, error: describeError(error) });
        continue;
      }
      for (const permission of permissions) {
        try {
          await this.opencode.replyPermission(permission.sessionID ?? sessionID, permission.id, "reject");
        } catch (error) {
          this.logger.debug("gateway.reject_permission.failed", {
            sessionID,
            requestID: permission.id,
            error: describeError(error),
          });
        }
      }
    }
  }

  // -- /edit: interrupt + revert to the previous user turn ------------------

  private async handleEditCommand(owner: SessionRecord, chatId: number, threadId: number): Promise<void> {
    const rootID = owner.sessionID;
    await this.retries.closeRetryPollsForRoot(rootID);
    const tree = this.sessionTreeIDs(rootID);
    await this.cancelPendingForms(tree, "用户请求回退，已取消表单");
    await this.rejectPendingPermissions(tree);
    for (const sessionID of tree) {
      try {
        await this.opencode.interrupt(sessionID);
      } catch (error) {
        this.logger.debug("gateway.edit.interrupt_failed", { sessionID, error: describeError(error) });
      }
    }

    let found: { id?: string; text: string } | undefined;
    try {
      found = findLastUserMessage(await this.opencode.context(rootID));
    } catch (error) {
      this.logger.debug("gateway.edit.context_failed", { sessionID: rootID, error: describeError(error) });
    }
    const messageID = found?.id ?? owner.lastUserMessageID;
    if (!messageID) {
      await this.safeSend(chatId, threadId, "⚠️ 未找到可回退的用户消息（会话可能已被压缩或清空）。");
      return;
    }
    const promptText = found?.text ?? owner.lastUserPrompt ?? "";

    let revert: RevertInfo | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt <= EDIT_BUSY_RETRY_DELAYS_MS.length; attempt++) {
      try {
        revert = await this.opencode.stageRevert(rootID, messageID, { files: true });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!isSessionBusyError(error) || attempt >= EDIT_BUSY_RETRY_DELAYS_MS.length) break;
        const delay = EDIT_BUSY_RETRY_DELAYS_MS[attempt]!;
        this.logger.debug("gateway.edit.busy_retry", { sessionID: rootID, messageID, attempt: attempt + 1, delayMs: delay });
        await this.sleep(delay);
      }
    }
    if (lastError !== undefined || !revert) {
      const failure = lastError ?? new Error("OpenCode 未返回回退结果");
      this.logger.warn("gateway.edit.revert_failed", { sessionID: rootID, messageID, error: describeError(failure) });
      await this.safeSend(chatId, threadId, `⚠️ 回退失败：${truncateText(describeError(failure), 300)}`);
      return;
    }
    await this.safeSend(chatId, threadId, formatEditResult(promptText, revert));
    this.logger.info("gateway.edit.reverted", { sessionID: rootID, messageID, files: revert.files?.length ?? 0 });
  }

  // -- OpenCode events ------------------------------------------------------

  private async processEvent(event: OpenCodeEvent): Promise<void> {
    const type = asString(event?.type);
    if (!type) return;
    this.logger.debug("event.received", { type, sessionID: eventSessionID(event) });
    const id = asString(asRecord(event.data).sessionID);
    const round = id ? this.execution.getExecution(id) : undefined;
    if (round && event.created !== undefined && event.created < round.startedAt &&
        /^session\.(execution\.|step\.|tool\.|text\.|reasoning\.|idle$)/.test(type) && round.fromPrompt) return;
    switch (type) {
      case "server.connected":
        await this.hydrate();
        return;
      case "session.created":
        await this.sessions.handleSessionCreated(event);
        return;
      case "session.forked":
        await this.sessions.handleSessionForked(event);
        return;
      case "session.deleted":
        await this.sessions.handleSessionDeleted(event);
        return;
      case "session.renamed":
        await this.sessions.handleSessionRenamed(event);
        return;
      case "session.agent.selected":
        await this.sessions.handleAgentSelected(event);
        return;
      case "session.model.selected":
        await this.sessions.handleSessionModelSelected(event);
        return;
      case "session.shell.started":
        await this.execution.handleShellStarted(event);
        return;
      case "session.shell.ended":
        await this.execution.handleShellEnded(event);
        return;
      case "session.text.ended":
        await this.execution.handleTextEnded(event);
        return;
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.input.delta":
        if (id && round?.awaitingToken && asString(asRecord(event.data).delta)?.trim()) {
          const owner = this.store.getTopicOwner(id) ?? this.store.getSession(id);
          if (!owner) return;
          round.awaitingToken = false;
          const elapsed = (event.created ?? this.now()) - round.startedAt;
          round.stats.firstTokenMs = elapsed;
          const model = round.model ?? this.store.getSession(id)?.model;
          await this.safeSend(owner.chatId, owner.threadId, this.models.withModel(`⚡ 首字响应：${formatDuration(elapsed)}`, model));
        }
        return;
      case "session.tool.input.started":
        await this.execution.handleToolInputStarted(event);
        return;
      case "session.tool.input.ended":
        await this.execution.handleToolInputEnded(event);
        return;
      case "session.tool.called":
        await this.execution.handleToolCalled(event);
        return;
      case "session.tool.success":
        await this.execution.handleToolSuccess(event);
        return;
      case "session.tool.failed":
        await this.execution.handleToolFailed(event);
        return;
      case "session.execution.started":
        await this.execution.handleExecutionStarted(event);
        return;
      case "session.idle":
        await this.execution.handleSessionIdle(event);
        return;
      case "session.compaction.started":
        await this.execution.handleCompactionStarted(event);
        return;
      case "session.compaction.ended":
        await this.execution.handleCompactionEnded(event);
        return;
      case "session.compaction.failed":
        await this.execution.handleCompactionFailed(event);
        return;
      case "session.step.started":
        if (id && await this.sessions.recordForEvent(id, event)) {
          const data = asRecord(event.data);
          const started = asNumber(data.started) ?? event.created;
          const exec = this.execution.executionFor(id, started);
          if (started !== undefined) exec.stepStarts.set(asString(data.assistantMessageID) ?? "", started);
          const model = parseModelRef(data.model);
          if (model) exec.model = model;
        }
        return;
      case "session.step.ended":
        await this.execution.handleStepEnded(event);
        return;
      case "session.execution.succeeded":
        await this.execution.handleExecutionSucceeded(event);
        return;
      case "session.execution.failed":
        await this.execution.handleExecutionFailed(event);
        return;
      case "session.execution.interrupted":
        await this.execution.handleExecutionInterrupted(event);
        return;
      case "session.inbox.enqueued":
        await this.execution.handleInboxEnqueued(event);
        return;
      case "form.created":
        await this.handleFormCreated(event);
        return;
      case "form.replied":
        await this.handleFormReplied(event);
        return;
      case "form.cancelled":
        await this.handleFormCancelled(event);
        return;
      default:
        // Reasoning events (`session.reasoning.*`), deltas, steps, permissions, etc. are intentionally ignored.
        return;
    }
  }

  // -- forms ----------------------------------------------------------------

  private async handleFormCreated(event: OpenCodeEvent): Promise<void> {
    const form = parseFormInfo(asRecord(event.data).form);
    if (!form) return;
    const record = await this.sessions.recordForEvent(form.sessionID, event);
    if (!record) return;
    await this.forms.activate(form, this.routeFor(record));
  }

  private async handleFormReplied(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const id = asString(data.id);
    const sessionID = asString(data.sessionID);
    if (!id || !sessionID) return;
    const answer = data.answer && typeof data.answer === "object" && !Array.isArray(data.answer)
      ? (data.answer as FormAnswer)
      : undefined;
    await this.forms.handleFormReplied(sessionID, id, answer);
  }

  private async handleFormCancelled(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const id = asString(data.id);
    const sessionID = asString(data.sessionID);
    if (!id || !sessionID) return;
    await this.forms.handleFormCancelled(sessionID, id);
  }

  private routeFor(record: SessionRecord): FormRoute {
    const owner = this.store.getTopicOwner(record.sessionID) ?? record;
    return {
      chatId: record.chatId,
      threadId: record.threadId,
      rootSessionID: owner.sessionID,
      ...(record.kind === "child" ? { originLabel: record.agent || "subagent" } : {}),
    };
  }

  // -- hydration (on server.connected) --------------------------------------

  private async hydrate(): Promise<void> {
    if (!this.config.syncActiveOnConnect) return;
    let activeIDs: string[] | undefined;
    try {
      activeIDs = await this.opencode.listActiveSessionIDs();
    } catch (error) {
      this.logger.warn("hydrate.active_failed", { error: describeError(error) });
      activeIDs = undefined;
    }

    if (activeIDs) {
      for (const sessionID of activeIDs) {
        try {
          await this.sessions.ensureSessionRecord(sessionID);
        } catch (error) {
          this.logger.warn("hydrate.session_failed", { sessionID, error: describeError(error) });
        }
      }
    }

    for (const sessionID of this.sessions.bufferedSessionIDs()) {
      if (this.store.getSession(sessionID)) {
        await this.sessions.flushBuffered(sessionID);
        continue;
      }
      try {
        await this.sessions.ensureSessionRecord(sessionID);
      } catch (error) {
        this.logger.warn("hydrate.buffered_session_failed", { sessionID, error: describeError(error) });
      }
    }

    const candidates = new Set<string>();
    if (activeIDs) for (const sessionID of activeIDs) candidates.add(sessionID);
    for (const poll of this.store.listFormPolls()) candidates.add(poll.sessionID);
    for (const progress of this.store.listFormProgress()) candidates.add(progress.sessionID);

    for (const sessionID of candidates) {
      let record = this.store.getSession(sessionID);
      if (!record) {
        try {
          record = await this.sessions.ensureSessionRecord(sessionID);
        } catch {
          record = undefined;
        }
      }
      if (!record) continue;
      let forms: FormInfo[];
      try {
        forms = await this.opencode.listForms(sessionID);
      } catch (error) {
        this.logger.debug("hydrate.list_forms_failed", { sessionID, error: describeError(error) });
        continue;
      }
      try {
        await this.forms.hydrateSession(sessionID, forms, this.routeFor(record));
      } catch (error) {
        this.logger.warn("hydrate.forms_failed", { sessionID, error: describeError(error) });
      }
    }

    if (activeIDs) {
      try {
        await this.forms.settleFormsOutsideSessions(new Set(activeIDs));
      } catch (error) {
        this.logger.warn("hydrate.settle_failed", { error: describeError(error) });
      }
    }
    this.logger.info("hydrate.done", { active: activeIDs ? activeIDs.length : null, candidates: candidates.size });
  }

  // -- status / helpers -----------------------------------------------------

  buildStatusText(record: SessionRecord, chatId: number, threadId: number): string {
    const owner = this.store.getTopicOwner(record.sessionID) ?? record;
    const lines: string[] = ["📊 会话状态"];
    lines.push(`会话: ${record.title || "(未命名)"} · ${record.sessionID}`);
    if (record.kind === "child") {
      lines.push(`子代理: ${record.agent || "subagent"}（归属话题 ${owner.sessionID}）`);
    } else {
      lines.push(`话题: ${record.topicName || buildTopicName(record.title, record.sessionID, this.config.maxTopicNameLength)}`);
    }
    if (owner.agent) lines.push(`代理: ${owner.agent}`);
    if (owner.model) lines.push(`模型: ${this.models.modelLabel(owner.model)}`);
    if (owner.directory) lines.push(`目录: ${owner.directory}`);
    const exec = this.execution.getExecution(owner.sessionID);
    lines.push(`执行: ${exec ? "进行中" : "空闲"}`);
    if (exec) {
      const statLines = formatStatsLines(exec.stats);
      if (statLines.length > 0) lines.push(...statLines);
    }
    const activeForms = this.forms.activeFormsInThread(chatId, threadId);
    lines.push(`待回答表单: ${activeForms.length > 0 ? activeForms.map((form) => form.title).join("、") : "无"}`);
    const retries = this.store.listActiveRetryPolls(owner.sessionID);
    lines.push(`待处理重试: ${retries.length > 0 ? `${retries.length} 个` : "无"}`);
    return lines.join("\n");
  }

  private async safeSend(chatId: number, threadId: number, text: string, options?: SendTextOptions): Promise<boolean> {
    try {
      await this.telegram.sendText(chatId, threadId, text, options);
      return true;
    } catch (error) {
      this.logger.warn("telegram.send.failed", { chatId, threadId, error: describeError(error) });
      return false;
    }
  }

  private async safeSendShell(chatId: number, threadId: number, text: string, shell: ShellInfo): Promise<void> {
    text = text.replace(/\r\n/g, "\n");
    const entities: TgMessageEntity[] = [];
    const command = truncateText(shell.command?.trim() ?? "", 1200).replace(/\r\n/g, "\n");
    const commandMarker = "\n命令: ";
    const commandIndex = command ? text.indexOf(commandMarker + command) : -1;
    let end = 0;
    if (commandIndex >= 0) {
      const start = commandIndex + commandMarker.length;
      end = start + command.length;
      entities.push({ type: "pre", offset: start, length: command.length });
    }
    const outputMarker = "\n输出:\n";
    const outputIndex = text.indexOf(outputMarker, end);
    if (outputIndex >= 0) {
      const start = outputIndex + outputMarker.length;
      if (start < text.length) entities.push({ type: "expandable_blockquote", offset: start, length: text.length - start });
    }
    try {
      await this.telegram.sendText(chatId, threadId, text, {
        silent: this.globalSettings.silentShellNotifications,
        ...(entities.length > 0 ? { entities } : {}),
      });
    } catch (error) {
      this.logger.warn("telegram.send_shell.failed", { chatId, threadId, error: describeError(error) });
    }
  }

  private async safeSendRich(chatId: number, threadId: number, markdown: string): Promise<void> {
    try {
      await this.telegram.sendRichMarkdown(chatId, threadId, markdown);
    } catch (error) {
      this.logger.warn("telegram.send_rich.failed", { chatId, threadId, error: describeError(error) });
    }
  }
}
