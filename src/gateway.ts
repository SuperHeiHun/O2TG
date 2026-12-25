import { createHash } from "node:crypto";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import {
  buildTopicName,
  createExecutionStats,
  extractEditPaths,
  extractReadPaths,
  formatDuration,
  formatChildText,
  formatCompletion,
  formatEditResult,
  formatFailure,
  formatInterrupted,
  formatShellEnded,
  formatShellStarted,
  formatStatsLines,
  formatToolBatch,
  formatUserMessage,
  hasActivity,
  recordEdit,
  recordRead,
  shortSessionID,
  TELEGRAM_POLL_QUESTION_LIMIT,
  truncateText,
  type ExecutionStats,
  type ToolBatchEntry,
} from "./format.ts";
import { FormController, type FormRoute } from "./forms.ts";
import type { Logger } from "./logger.ts";
import { formatModelLabel, formatModelOptionText, matchModels, modelKey, parseModelRef, sameModel, toModelRef } from "./models.ts";
import { isAlreadySettledError, isSessionBusyError } from "./opencode.ts";
import { BotStore } from "./store.ts";
import { describeError, TelegramApiError } from "./telegram.ts";
import type {
  BotConfig,
  FormAnswer,
  FormField,
  FormInfo,
  ModelInfo,
  ModelPollRecord,
  ModelRef,
  OpenCodeEvent,
  OpenCodePort,
  PermissionRequest,
  RevertInfo,
  SendTextOptions,
  SessionInfo,
  SessionMessage,
  SessionRecord,
  SessionRecordKind,
  ShellInfo,
  ShellOutputInfo,
  StorageLike,
  TelegramPort,
  TgCallbackQuery,
  TgMessage,
  TgMessageEntity,
  TgPollAnswer,
  TgUpdate,
} from "./types.ts";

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

interface ToolCallState {
  name?: string;
  input?: Record<string, unknown>;
  parsedInput?: Record<string, unknown>;
}

interface ExecutionState {
  sessionID: string;
  startedAt: number;
  stepIDs: Set<string>;
  stepStarts: Map<string, number>;
  awaitingToken: boolean;
  fromPrompt?: boolean;
  model?: ModelRef;
  stats: ExecutionStats;
  batch: ToolBatchEntry[];
  tools: Map<string, ToolCallState>;
  flushTimer?: ReturnType<typeof setTimeout>;
}

interface TopicMeta {
  title?: string | undefined;
  agent?: string | undefined;
  directory?: string | undefined;
  model?: ModelRef | undefined;
}

const RETRY_OPTION_RETRY = 0;
const RETRY_OPTION_DECLINE = 1;
const MAX_BUFFERED_EVENTS_PER_SESSION = 200;
const MAX_BUFFERED_SESSIONS = 500;
const MAX_PARENT_DEPTH = 6;
const RECENT_MODEL_POLL_COUNT = 5;
const MODEL_AMBIGUOUS_LIST_LIMIT = 10;
const EDIT_BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 1500] as const;
const GENERAL_TOPIC_THREAD_ID = 1;
const GLOBAL_SETTINGS_KEY = "tg/global-settings";

interface GlobalBotSettings {
  silentToolNotifications: boolean;
  silentShellNotifications: boolean;
  showTps: boolean;
}

// ---------------------------------------------------------------------------
// Small structural helpers for untyped event payloads
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isForkMarker(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

function tryParseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function isEditToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "edit" || lower === "write" || lower === "patch" || lower === "apply_patch" || lower === "multiedit" || lower === "multi_edit";
}

function isReadToolName(name: string): boolean {
  return name.toLowerCase() === "read";
}

function isNetworkToolName(name: string): boolean {
  return /(?:search|fetch|browser|http|url|web)/i.test(name);
}

function toolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      const item = asRecord(part);
      return asString(item.text) ?? asString(item.output) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

function isAbortedToolError(error: Record<string, unknown>): boolean {
  const type = asString(error.type) ?? "";
  const message = asString(error.message) ?? "";
  return /abort|cancel|interrupt/i.test(type) || /\b(aborted|cancelled|canceled|interrupted)\b/i.test(message);
}

function toolKey(assistantMessageID: string, id: string): string {
  return `${assistantMessageID}\u0000${id}`;
}

function parseFormInfo(value: unknown): FormInfo | undefined {
  const raw = asRecord(value);
  const id = asString(raw.id);
  const sessionID = asString(raw.sessionID);
  if (!id || !sessionID || !Array.isArray(raw.fields)) return undefined;
  const fields: FormField[] = [];
  for (const item of raw.fields) {
    const field = asRecord(item);
    if (typeof field.key === "string" && field.key && typeof field.type === "string" && field.type) {
      fields.push(field as unknown as FormField);
    }
  }
  const metadata = raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
    ? (raw.metadata as Record<string, unknown>)
    : undefined;
  return {
    id,
    sessionID,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(metadata ? { metadata } : {}),
    fields,
  };
}

function parseShellInfo(value: unknown): ShellInfo | undefined {
  const raw = asRecord(value);
  const id = asString(raw.id);
  const command = asString(raw.command);
  if (!id && !command) return undefined;
  const timeRaw = asRecord(raw.time);
  const started = asNumber(timeRaw.started);
  const completed = asNumber(timeRaw.completed);
  const time =
    started !== undefined || completed !== undefined
      ? { ...(started !== undefined ? { started } : {}), ...(completed !== undefined ? { completed } : {}) }
      : undefined;
  const status = asString(raw.status);
  const cwd = asString(raw.cwd);
  const shell = asString(raw.shell);
  const file = asString(raw.file);
  const pid = asNumber(raw.pid);
  const exit = asNumber(raw.exit);
  const signal = asString(raw.signal);
  return {
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(shell ? { shell } : {}),
    ...(file ? { file } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(exit !== undefined ? { exit } : {}),
    ...(signal ? { signal } : {}),
    ...(time ? { time } : {}),
  };
}

function parseShellOutput(value: unknown): ShellOutputInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = asRecord(value);
  const cursor = asNumber(raw.cursor);
  const size = asNumber(raw.size);
  return {
    ...(typeof raw.output === "string" ? { output: raw.output } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
  };
}

/** Last non-empty `user` message in an OpenCode context listing. */
function findLastUserMessage(messages: ReadonlyArray<SessionMessage>): { id?: string; text: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.type !== "user") continue;
    const text = typeof message.text === "string" ? message.text : "";
    if (!text.trim()) continue;
    const id = asString(message.id);
    return { ...(id ? { id } : {}), text };
  }
  return undefined;
}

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

  private readonly bufferedEvents = new Map<string, OpenCodeEvent[]>();
  private readonly executions = new Map<string, ExecutionState>();
  private readonly compactionStartedAt = new Map<string, number>();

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
    for (const exec of this.executions.values()) {
      if (exec.flushTimer !== undefined) clearTimeout(exec.flushTimer);
      exec.flushTimer = undefined;
    }
    this.executions.clear();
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
      if (!this.hasPendingFlushTimers()) {
        await this.forms.waitForIdle(Math.max(50, deadline - Date.now()));
        if (!this.hasPendingFlushTimers()) {
          await this.enqueue(async () => {});
          return;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
  }

  private hasPendingFlushTimers(): boolean {
    for (const exec of this.executions.values()) {
      if (exec.flushTimer !== undefined) return true;
    }
    return false;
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
        await this.handleModelList(owner);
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
        await this.handleModelCommand(owner, chatId, threadId, args);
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
        if (record) await this.handleModelList(this.store.getTopicOwner(record.sessionID) ?? record, query.data, message.message_id, userId);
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
    if (await this.handleRetryPollAnswer(pollId, answer)) return;
    if (await this.handleModelPollAnswer(pollId, answer)) return;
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
    await this.closeRetryPollsForRoot(rootID);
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
      await this.beginPrompt(rootID, submittedAt);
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

  // -- retry polls ----------------------------------------------------------

  private async sendRetryPoll(
    owner: SessionRecord,
    targetSessionID: string,
    error: { type?: string | undefined; message?: string | undefined; status?: number | undefined },
  ): Promise<void> {
    await this.closeRetryPollsForRoot(owner.sessionID);
    const detail = [error.type, error.message].filter((part): part is string => typeof part === "string" && part.length > 0).join(": ");
    const question = truncateText(`❌ 执行失败，是否重试？${detail ? `\n${detail}` : ""}`, TELEGRAM_POLL_QUESTION_LIMIT);
    let message: TgMessage;
    try {
      message = await this.telegram.sendPoll({
        chatId: owner.chatId,
        threadId: owner.threadId,
        question,
        options: [{ text: "重试" }, { text: "不重试" }],
        allowsMultipleAnswers: false,
        isAnonymous: false,
      });
    } catch (sendError) {
      this.logger.warn("retry_poll.send_failed", { sessionID: targetSessionID, error: describeError(sendError) });
      return;
    }
    const pollId = message?.poll?.id;
    if (!pollId || typeof message.message_id !== "number") {
      this.logger.warn("retry_poll.missing_id", { sessionID: targetSessionID });
      return;
    }
    await this.store.saveRetryPoll({
      pollId,
      chatId: owner.chatId,
      threadId: owner.threadId,
      messageId: message.message_id,
      rootSessionID: owner.sessionID,
      targetSessionID,
      ...(error.type ? { errorType: error.type } : {}),
      ...(error.message ? { errorMessage: error.message } : {}),
      createdAt: this.now(),
    });
    this.logger.info("retry_poll.created", { pollId, rootSessionID: owner.sessionID, targetSessionID });
  }

  private async closeRetryPoll(record: { pollId: string; chatId: number; messageId: number; resolved?: boolean }): Promise<void> {
    if (record.resolved === true) return;
    try {
      await this.telegram.stopPoll(record.chatId, record.messageId);
    } catch (error) {
      this.logger.debug("telegram.stop_poll.failed", {
        chatId: record.chatId,
        messageId: record.messageId,
        error: describeError(error),
      });
    }
    record.resolved = true;
    const full = this.store.getRetryPoll(record.pollId);
    if (full) {
      full.resolved = true;
      try {
        await this.store.saveRetryPoll(full);
      } catch (error) {
        this.logger.warn("retry_poll.save_failed", { pollId: record.pollId, error: describeError(error) });
      }
    }
  }

  private async closeRetryPollsForRoot(rootSessionID: string): Promise<void> {
    for (const poll of this.store.listActiveRetryPolls(rootSessionID)) {
      await this.closeRetryPoll(poll);
    }
  }

  private async closeRetryPollsForSession(sessionID: string): Promise<void> {
    for (const poll of this.store.listActiveRetryPolls()) {
      if (poll.targetSessionID === sessionID) await this.closeRetryPoll(poll);
    }
  }

  private async closeRetryPollsForExecution(sessionID: string): Promise<void> {
    for (const poll of this.store.listActiveRetryPolls()) {
      if (poll.targetSessionID === sessionID || poll.rootSessionID === sessionID) {
        await this.closeRetryPoll(poll);
      }
    }
  }

  /** Returns true when the poll belongs to the retry flow (even if ignored). */
  private async handleRetryPollAnswer(pollId: string, answer: TgPollAnswer): Promise<boolean> {
    const record = this.store.getRetryPoll(pollId);
    if (!record) return false;
    if (record.resolved === true) return true;

    const userId = answer.user?.id;
    if (!isUserAllowed(this.config, userId)) {
      this.logger.debug("retry_poll.ignored_user", { pollId, userId });
      return true;
    }
    if (!isChatAllowed(this.config, record.chatId)) return true;

    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    if (optionIds.length === 0) return true;
    const choice = optionIds[0];

    if (choice === RETRY_OPTION_DECLINE) {
      await this.closeRetryPoll(record);
      await this.safeSend(record.chatId, record.threadId, "👌 已选择不重试。");
      this.logger.info("retry_poll.declined", { pollId, userId });
      return true;
    }
    if (choice !== RETRY_OPTION_RETRY) return true;

    // First valid vote wins: stop the poll before doing any work.
    await this.closeRetryPoll(record);
    const target = this.store.getSession(record.targetSessionID);
    if (!target) {
      await this.safeSend(record.chatId, record.threadId, "⚠️ 会话已不存在，无法重试。");
      return true;
    }
    const owner = this.store.getTopicOwner(target.sessionID) ?? target;
    const ownerID = owner.sessionID;
    const tree = target.sessionID === ownerID ? this.sessionTreeIDs(ownerID) : [target.sessionID];
    this.logger.info("retry_poll.accepted", { pollId, userId, targetSessionID: target.sessionID, ownerSessionID: ownerID });

    await this.cancelPendingForms(tree, "用户选择重试，已取消表单");
    await this.rejectPendingPermissions(tree);
    try {
      await this.opencode.interrupt(target.sessionID);
    } catch (error) {
      this.logger.debug("retry.interrupt_failed", { sessionID: target.sessionID, error: describeError(error) });
    }
    await this.safeSend(record.chatId, record.threadId, "🔁 正在重试…");
    try {
      const submittedAt = this.now();
      await this.opencode.prompt({
        sessionID: target.sessionID,
        id: `msg_tg_retry_${pollId}`,
        text: this.config.retryPrompt,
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
      await this.beginPrompt(target.sessionID, submittedAt);
    } catch (error) {
      this.logger.warn("retry.prompt_failed", { sessionID: target.sessionID, error: describeError(error) });
      await this.safeSend(record.chatId, record.threadId, `⚠️ 重试失败：${truncateText(describeError(error), 300)}`);
    }
    return true;
  }

  // -- model switching (/M) -------------------------------------------------

  private modelName(model: ModelRef): string | undefined {
    return this.store.getRecentModels().find((item) => modelKey(item) === modelKey(model))?.name;
  }

  private modelLabel(model: ModelRef): string {
    return formatModelLabel(model, this.modelName(model));
  }

  private withModel(text: string, model?: ModelRef): string {
    if (!model) return text;
    const name = this.modelName(model)?.trim() || model.id;
    const line = `🧠 模型：${name} · 提供商：${model.providerID}`;
    const split = text.indexOf("\n");
    return split < 0 ? `${text}\n${line}` : `${text.slice(0, split)}\n${line}${text.slice(split)}`;
  }

  private async handleModelCommand(owner: SessionRecord, chatId: number, threadId: number, args: string): Promise<void> {
    const query = args.trim();
    if (query) {
      await this.switchModelByQuery(owner, chatId, threadId, query);
      return;
    }
    await this.sendModelPoll(owner, chatId, threadId);
  }

  private async handleModelList(owner: SessionRecord, action = "ml:list:0", messageId?: number, userId?: number): Promise<void> {
    const { chatId, threadId, sessionID } = owner;
    const render = async (text: string, inline_keyboard: { text: string; callback_data: string }[][]) => {
      if (messageId === undefined) {
        await this.safeSend(chatId, threadId, text, { replyMarkup: { inline_keyboard } });
      } else {
        try {
          await this.telegram.editMessageText(chatId, messageId, text, { inline_keyboard });
        } catch (error) {
          this.logger.warn("model.menu_edit_failed", { messageId, error: describeError(error) });
        }
      }
    };
    // Short stable keys keep callback_data below 64 bytes even with long model IDs.
    const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify([sessionID, ...parts])).digest("base64url").slice(0, 20);
    const refresh = [[{ text: "🔄 刷新提供商", callback_data: "ml:list:0" }]];
    try {
      const models = (await this.opencode.listModels()).filter((model) => model.enabled !== false);
      if (!models.length) return await render("ℹ️ 当前没有可用模型。", refresh);
      const groups = new Map<string, ModelInfo[]>();
      for (const model of models) {
        if (!groups.has(model.providerID)) groups.set(model.providerID, []);
        groups.get(model.providerID)!.push(model);
      }
      const providers = [...groups.keys()].sort();
      const size = 10;
      const [, kind, token, pageArg] = action.split(":");
      const selected = kind === "pick" ? models.find(m => key(m.providerID, m.id) === token) : undefined;
      const provider = selected?.providerID ?? (kind === "group" ? providers.find(p => key(p) === token) : undefined);
      if (kind !== "list" && !provider) return await render("模型列表已变化，请刷新。", refresh);
      const items = provider ? groups.get(provider)! : [];
      let notice = "";
      if (selected) {
        const ok = await this.applyModelSwitch(owner, chatId, threadId, selected, { via: "menu", userId, name: selected.name });
        notice = ok ? "✅ 已切换模型\n" : "⚠️ 切换失败，请重试\n";
      }
      const buttons = provider ? items.map(m => ({
        text: `${owner.model?.providerID === provider && owner.model.id === m.id ? "✅ " : ""}${truncateText(m.name || m.id, 60)}`,
        callback_data: `ml:pick:${key(provider, m.id)}`,
      })) : providers.map(p => ({
        text: `${owner.model?.providerID === p ? "✅ " : ""}${truncateText(p, 48)} (${groups.get(p)!.length})`,
        callback_data: `ml:group:${key(p)}:0`,
      }));
      const pages = Math.ceil(buttons.length / size);
      const requested = selected ? Math.floor(items.indexOf(selected) / size) : Number(provider ? pageArg : token);
      const page = Number.isInteger(requested) && requested >= 0 && requested < pages ? requested : 0;
      const rows = buttons.slice(page * size, (page + 1) * size).map(b => [b]);
      const prefix = provider ? `ml:group:${key(provider)}` : "ml:list";
      const nav = [];
      if (page > 0) nav.push({ text: "‹ 上一页", callback_data: `${prefix}:${page - 1}` });
      if (page + 1 < pages) nav.push({ text: "下一页 ›", callback_data: `${prefix}:${page + 1}` });
      if (nav.length) rows.push(nav);
      if (provider) rows.push([{ text: "↩ 返回提供商", callback_data: `ml:list:${Math.floor(providers.indexOf(provider) / size)}` }]);
      const title = provider ? `${provider} · 点击切换模型` : "请选择提供商";
      const current = owner.model ? `\n当前：${this.modelLabel(owner.model)}` : "";
      await render(`${notice}🧠 ${title} (${page + 1}/${pages})${current}`, rows);
    } catch (error) {
      await render(`⚠️ 获取模型列表失败：${truncateText(describeError(error), 300)}`, refresh);
    }
  }

  private async sendModelPoll(owner: SessionRecord, chatId: number, threadId: number): Promise<void> {
    const recent = this.store.getRecentModels().slice(0, RECENT_MODEL_POLL_COUNT);
    if (recent.length === 0) {
      await this.safeSend(chatId, threadId, "ℹ️ 还没有最近使用的模型。\n用法：/M <模型名或 ID> 直接切换模型。");
      return;
    }
    if (recent.length < 2) {
      const only = recent[0]!;
      await this.safeSend(
        chatId,
        threadId,
        `ℹ️ 最近只使用过 1 个模型：${formatModelLabel(only, only.name)}\n先使用其他模型，或发送 /M <模型名或 ID> 直接切换。`,
      );
      return;
    }

    await this.closeModelPollsForRoot(owner.sessionID);

    const optionLabels = recent.map((model) => formatModelOptionText(model, model.name));
    const currentText = owner.model ? `（当前: ${this.modelLabel(owner.model)}）` : "";
    const question = truncateText(`🧠 选择要切换的模型${currentText}`, TELEGRAM_POLL_QUESTION_LIMIT);
    let message: TgMessage;
    try {
      message = await this.telegram.sendPoll({
        chatId,
        threadId,
        question,
        options: optionLabels.map((text) => ({ text })),
        allowsMultipleAnswers: false,
        isAnonymous: false,
      });
    } catch (error) {
      this.logger.warn("model_poll.send_failed", { sessionID: owner.sessionID, error: describeError(error) });
      await this.safeSend(chatId, threadId, `⚠️ 发送模型投票失败：${truncateText(describeError(error), 300)}`);
      return;
    }
    const pollId = message?.poll?.id;
    if (!pollId || typeof message.message_id !== "number") {
      this.logger.warn("model_poll.missing_id", { sessionID: owner.sessionID });
      return;
    }
    await this.store.saveModelPoll({
      pollId,
      chatId,
      threadId,
      messageId: message.message_id,
      rootSessionID: owner.sessionID,
      sessionID: owner.sessionID,
      models: recent.map((model) => toModelRef(model)),
      optionLabels,
      createdAt: this.now(),
    });
    this.logger.info("model_poll.created", { pollId, rootSessionID: owner.sessionID, options: recent.length });
  }

  /** Returns true when the poll belongs to the `/M` model flow (even if ignored). */
  private async handleModelPollAnswer(pollId: string, answer: TgPollAnswer): Promise<boolean> {
    const record = this.store.getModelPoll(pollId);
    if (!record) return false;
    if (record.resolved === true) return true;

    const userId = answer.user?.id;
    if (!isUserAllowed(this.config, userId)) {
      this.logger.debug("model_poll.ignored_user", { pollId, userId });
      return true;
    }
    if (!isChatAllowed(this.config, record.chatId)) return true;

    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    if (optionIds.length === 0) return true;
    const model = record.models[optionIds[0]!];
    if (!model) return true;

    // First valid vote wins: stop the poll before switching.
    await this.closeModelPoll(record);
    const target = this.store.getSession(record.sessionID) ?? this.store.getTopicOwner(record.sessionID);
    if (!target) {
      await this.safeSend(record.chatId, record.threadId, "⚠️ 会话已不存在，无法切换模型。");
      return true;
    }
    const owner = this.store.getTopicOwner(target.sessionID) ?? target;
    await this.applyModelSwitch(owner, record.chatId, record.threadId, toModelRef(model), { userId, via: "poll" });
    return true;
  }

  private async applyModelSwitch(
    owner: SessionRecord,
    chatId: number,
    threadId: number,
    model: ModelRef,
    context: { userId?: number | undefined; via: "poll" | "query" | "menu"; name?: string | undefined },
  ): Promise<boolean> {
    const ref = toModelRef(model);
    try {
      await this.opencode.switchModel(owner.sessionID, ref);
    } catch (error) {
      this.logger.warn("model.switch_failed", {
        sessionID: owner.sessionID,
        model: modelKey(ref),
        error: describeError(error),
      });
      if (context.via !== "menu") await this.safeSend(chatId, threadId, `⚠️ 切换模型失败：${truncateText(describeError(error), 300)}`);
      return false;
    }
    const name = context.name?.trim() || this.modelName(ref);
    if (!sameModel(owner.model, ref)) {
      owner.model = ref;
      owner.updatedAt = this.now();
      try {
        await this.store.saveSession(owner);
      } catch (error) {
        this.logger.warn("model.switch_save_failed", { sessionID: owner.sessionID, error: describeError(error) });
      }
    }
    try {
      await this.store.addRecentModel(ref, name, this.now());
    } catch (error) {
      this.logger.warn("model.recent_save_failed", { sessionID: owner.sessionID, error: describeError(error) });
    }
    if (context.via !== "menu") await this.safeSend(chatId, threadId, `✅ 已切换模型：${formatModelLabel(ref, name)}`);
    this.logger.info("model.switched", {
      sessionID: owner.sessionID,
      model: modelKey(ref),
      via: context.via,
      userId: context.userId,
    });
    return true;
  }

  private async switchModelByQuery(owner: SessionRecord, chatId: number, threadId: number, query: string): Promise<void> {
    let models: ModelInfo[];
    try {
      models = await this.opencode.listModels();
    } catch (error) {
      this.logger.warn("model.list_failed", { error: describeError(error) });
      await this.safeSend(chatId, threadId, `⚠️ 获取模型列表失败：${truncateText(describeError(error), 300)}`);
      return;
    }
    const { exact, partial } = matchModels(models, query);
    const candidates = exact.length > 0 ? exact : partial;
    if (candidates.length === 0) {
      await this.safeSend(
        chatId,
        threadId,
        `❓ 未找到匹配的模型：${truncateText(query, 120)}\n发送 /M 查看最近使用的模型。`,
      );
      return;
    }
    if (candidates.length > 1) {
      const lines = ["❓ 匹配到多个模型，请发送更精确的名称："];
      for (const model of candidates.slice(0, MODEL_AMBIGUOUS_LIST_LIMIT)) {
        lines.push(`• ${formatModelLabel(toModelRef(model), model.name)}`);
      }
      if (candidates.length > MODEL_AMBIGUOUS_LIST_LIMIT) {
        lines.push(`… 以及另外 ${candidates.length - MODEL_AMBIGUOUS_LIST_LIMIT} 个`);
      }
      await this.safeSend(chatId, threadId, truncateText(lines.join("\n"), 3500));
      return;
    }
    const match = candidates[0]!;
    await this.applyModelSwitch(owner, chatId, threadId, toModelRef(match), { via: "query", name: match.name });
  }

  private async closeModelPoll(record: ModelPollRecord): Promise<void> {
    if (record.resolved === true) return;
    try {
      await this.telegram.stopPoll(record.chatId, record.messageId);
    } catch (error) {
      this.logger.debug("telegram.stop_poll.failed", {
        chatId: record.chatId,
        messageId: record.messageId,
        error: describeError(error),
      });
    }
    record.resolved = true;
    try {
      await this.store.deleteModelPoll(record.pollId);
    } catch (error) {
      this.logger.warn("model_poll.delete_failed", { pollId: record.pollId, error: describeError(error) });
    }
  }

  private async closeModelPollsForRoot(rootSessionID: string): Promise<void> {
    for (const poll of this.store.listActiveModelPolls(rootSessionID)) {
      await this.closeModelPoll(poll);
    }
  }

  private async closeModelPollsForSession(sessionID: string): Promise<void> {
    for (const poll of this.store.listActiveModelPolls()) {
      if (poll.rootSessionID === sessionID || poll.sessionID === sessionID) {
        await this.closeModelPoll(poll);
      }
    }
  }

  // -- /edit: interrupt + revert to the previous user turn ------------------

  private async handleEditCommand(owner: SessionRecord, chatId: number, threadId: number): Promise<void> {
    const rootID = owner.sessionID;
    await this.closeRetryPollsForRoot(rootID);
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
    const round = id ? this.executions.get(id) : undefined;
    if (round && event.created !== undefined && event.created < round.startedAt &&
        /^session\.(execution\.|step\.|tool\.|text\.|reasoning\.|idle$)/.test(type) && round.fromPrompt) return;
    switch (type) {
      case "server.connected":
        await this.hydrate();
        return;
      case "session.created":
        await this.handleSessionCreated(event);
        return;
      case "session.forked":
        await this.handleSessionForked(event);
        return;
      case "session.deleted":
        await this.handleSessionDeleted(event);
        return;
      case "session.renamed":
        await this.handleSessionRenamed(event);
        return;
      case "session.agent.selected":
        await this.handleAgentSelected(event);
        return;
      case "session.model.selected":
        await this.handleSessionModelSelected(event);
        return;
      case "session.shell.started":
        await this.handleShellStarted(event);
        return;
      case "session.shell.ended":
        await this.handleShellEnded(event);
        return;
      case "session.text.ended":
        await this.handleTextEnded(event);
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
          await this.safeSend(owner.chatId, owner.threadId, this.withModel(`⚡ 首字响应：${formatDuration(elapsed)}`, model));
        }
        return;
      case "session.tool.input.started":
        await this.handleToolInputStarted(event);
        return;
      case "session.tool.input.ended":
        await this.handleToolInputEnded(event);
        return;
      case "session.tool.called":
        await this.handleToolCalled(event);
        return;
      case "session.tool.success":
        await this.handleToolSuccess(event);
        return;
      case "session.tool.failed":
        await this.handleToolFailed(event);
        return;
      case "session.execution.started":
        await this.handleExecutionStarted(event);
        return;
      case "session.idle":
        await this.handleSessionIdle(event);
        return;
      case "session.compaction.started":
        await this.handleCompactionStarted(event);
        return;
      case "session.compaction.ended":
        await this.handleCompactionEnded(event);
        return;
      case "session.compaction.failed":
        await this.handleCompactionFailed(event);
        return;
      case "session.step.started":
        if (id && await this.recordForEvent(id, event)) {
          const data = asRecord(event.data);
          const started = asNumber(data.started) ?? event.created;
          const exec = this.executionFor(id, started);
          if (started !== undefined) exec.stepStarts.set(asString(data.assistantMessageID) ?? "", started);
          const model = parseModelRef(data.model);
          if (model) exec.model = model;
        }
        return;
      case "session.step.ended":
        await this.handleStepEnded(event);
        return;
      case "session.execution.succeeded":
        await this.handleExecutionSucceeded(event);
        return;
      case "session.execution.failed":
        await this.handleExecutionFailed(event);
        return;
      case "session.execution.interrupted":
        await this.handleExecutionInterrupted(event);
        return;
      case "session.inbox.enqueued":
        await this.handleInboxEnqueued(event);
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

  // -- session records / topics --------------------------------------------

  private async safeGetSession(sessionID: string): Promise<SessionInfo | undefined> {
    try {
      return await this.opencode.getSession(sessionID);
    } catch (error) {
      this.logger.debug("session.get.failed", { sessionID, error: describeError(error) });
      return undefined;
    }
  }

  private async ensureSessionRecordSafe(sessionID: string): Promise<SessionRecord | undefined> {
    try {
      return await this.ensureSessionRecord(sessionID);
    } catch (error) {
      this.logger.warn("session.ensure_failed", { sessionID, error: describeError(error) });
      return undefined;
    }
  }

  /**
   * Return the record for `sessionID`, creating a topic/child record from the
   * OpenCode session metadata (walking the parent chain) when it is missing.
   */
  private async ensureSessionRecord(
    sessionID: string,
    depth = 0,
    seen: Set<string> = new Set(),
  ): Promise<SessionRecord | undefined> {
    const existing = this.store.getSession(sessionID);
    if (existing) return existing;
    if (depth > MAX_PARENT_DEPTH || seen.has(sessionID)) return undefined;
    seen.add(sessionID);

    const info = await this.safeGetSession(sessionID);
    if (!info) return undefined;
    const meta: TopicMeta = {
      title: info.title,
      agent: info.agent,
      directory: info.location?.directory,
      model: info.model,
    };
    const parentID = asString(info.parentID);
    let record: SessionRecord;
    if (!parentID) {
      record = await this.createTopicRecord(sessionID, "root", meta);
    } else {
      const parent = await this.ensureSessionRecord(parentID, depth + 1, seen);
      const isFork = isForkMarker(info.fork) || isForkMarker(asRecord(info.metadata).fork);
      if (isFork) {
        record = await this.createTopicRecord(sessionID, "fork", meta);
        if (parent) await this.safeSend(parent.chatId, parent.threadId, `🍴 会话已分叉到新话题：${record.topicName ?? record.title}`);
      } else if (parent) {
        record = await this.createChildRecord(sessionID, parent, meta);
      } else {
        // The parent no longer exists: give the session its own topic so output is not lost.
        record = await this.createTopicRecord(sessionID, "root", meta);
      }
    }
    await this.flushBuffered(sessionID);
    return record;
  }

  private async recordForEvent(sessionID: string, event: OpenCodeEvent): Promise<SessionRecord | undefined> {
    const existing = this.store.getSession(sessionID);
    if (existing) return existing;
    let record: SessionRecord | undefined;
    try {
      record = await this.ensureSessionRecord(sessionID);
    } catch (error) {
      this.logger.warn("session.ensure_failed", { sessionID, error: describeError(error) });
      record = undefined;
    }
    if (!record) this.bufferEvent(sessionID, event);
    return record;
  }

  private bufferEvent(sessionID: string, event: OpenCodeEvent): void {
    let list = this.bufferedEvents.get(sessionID);
    if (!list) {
      if (this.bufferedEvents.size >= MAX_BUFFERED_SESSIONS) {
        this.logger.warn("event.buffer_full", { sessionID });
        return;
      }
      list = [];
      this.bufferedEvents.set(sessionID, list);
    }
    if (list.length >= MAX_BUFFERED_EVENTS_PER_SESSION) list.shift();
    list.push(event);
    this.logger.debug("event.buffered", { sessionID, type: event.type, size: list.length });
  }

  private async flushBuffered(sessionID: string): Promise<void> {
    const list = this.bufferedEvents.get(sessionID);
    if (!list || list.length === 0) {
      this.bufferedEvents.delete(sessionID);
      return;
    }
    this.bufferedEvents.delete(sessionID);
    this.logger.debug("event.buffer.flushing", { sessionID, count: list.length });
    for (const event of list) {
      try {
        await this.processEvent(event);
      } catch (error) {
        this.logger.error("event.buffer.failed", { sessionID, type: event.type, error: describeError(error) });
      }
    }
  }

  private async createTopicRecord(sessionID: string, kind: Extract<SessionRecordKind, "root" | "fork">, meta: TopicMeta): Promise<SessionRecord> {
    let name = buildTopicName(meta.title, sessionID, this.config.maxTopicNameLength);
    let topic: { message_thread_id: number };
    try {
      topic = await this.telegram.createForumTopic(this.config.chatId, name);
    } catch (error) {
      if (error instanceof TelegramApiError && error.errorCode === 400) {
        name = buildTopicName(undefined, sessionID, this.config.maxTopicNameLength);
        this.logger.warn("topic.create.retry_fallback", { sessionID, name, error: describeError(error) });
        topic = await this.telegram.createForumTopic(this.config.chatId, name);
      } else {
        throw error;
      }
    }
    const now = this.now();
    const record: SessionRecord = {
      sessionID,
      chatId: this.config.chatId,
      threadId: topic.message_thread_id,
      kind,
      rootSessionID: sessionID,
      title: meta.title ?? "",
      topicName: name,
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.directory ? { directory: meta.directory } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveSession(record);

    const lines = [
      kind === "fork" ? "🍴 已为分叉会话创建话题" : "🆕 已为 OpenCode 会话创建话题",
      meta.title || `会话 ${shortSessionID(sessionID)}`,
    ];
    if (meta.directory) lines.push(`目录: ${meta.directory}`);
    if (meta.agent) lines.push(`代理: ${meta.agent}`);
    await this.safeSend(record.chatId, record.threadId, lines.join("\n"));
    this.logger.info("topic.created", { sessionID, kind, threadId: record.threadId, name });
    return record;
  }

  private async createChildRecord(sessionID: string, parent: SessionRecord, meta: TopicMeta): Promise<SessionRecord> {
    const owner = this.store.getTopicOwner(parent.sessionID) ?? parent;
    const now = this.now();
    const record: SessionRecord = {
      sessionID,
      chatId: owner.chatId,
      threadId: owner.threadId,
      kind: "child",
      rootSessionID: owner.sessionID,
      title: meta.title ?? "",
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.directory ? { directory: meta.directory } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveSession(record);
    this.logger.info("session.child.created", {
      sessionID,
      parentID: parent.sessionID,
      rootSessionID: owner.sessionID,
      threadId: owner.threadId,
    });
    return record;
  }

  private async enrichRecord(record: SessionRecord, meta: TopicMeta): Promise<void> {
    let changed = false;
    if (!record.title && meta.title) {
      record.title = meta.title;
      changed = true;
    }
    if (!record.agent && meta.agent) {
      record.agent = meta.agent;
      changed = true;
    }
    if (!record.directory && meta.directory) {
      record.directory = meta.directory;
      changed = true;
    }
    if (!record.model && meta.model) {
      record.model = meta.model;
      changed = true;
    }
    if (changed) {
      record.updatedAt = this.now();
      await this.store.saveSession(record);
    }
  }

  private async handleSessionCreated(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const dataLocation = asRecord(data.location);
    const model = parseModelRef(data.model);
    const meta: TopicMeta = {
      title: asString(data.title),
      agent: asString(data.agent),
      directory: asString(event.location?.directory) ?? asString(dataLocation.directory),
      ...(model ? { model } : {}),
    };
    if (model) {
      try {
        await this.store.addRecentModel(model, undefined, this.now());
      } catch (error) {
        this.logger.warn("model.recent_save_failed", { sessionID, error: describeError(error) });
      }
    }

    const existing = this.store.getSession(sessionID);
    if (existing) {
      await this.enrichRecord(existing, meta);
      return;
    }

    const parentID = asString(data.parentID);
    if (!parentID) {
      await this.createTopicRecord(sessionID, "root", meta);
      await this.flushBuffered(sessionID);
      return;
    }

    const parent = await this.ensureSessionRecordSafe(parentID);
    const info = await this.safeGetSession(sessionID);
    const fullMeta: TopicMeta = {
      title: meta.title ?? info?.title,
      agent: meta.agent ?? info?.agent,
      directory: meta.directory ?? info?.location?.directory,
      model: meta.model ?? info?.model,
    };
    const metadata = asRecord(data.metadata);
    const isFork = isForkMarker(info?.fork) || isForkMarker(metadata.fork);
    if (isFork) {
      const record = await this.createTopicRecord(sessionID, "fork", fullMeta);
      if (parent) await this.safeSend(parent.chatId, parent.threadId, `🍴 会话已分叉到新话题：${record.topicName ?? record.title}`);
    } else if (parent) {
      await this.createChildRecord(sessionID, parent, fullMeta);
    } else {
      await this.createTopicRecord(sessionID, "root", fullMeta);
    }
    await this.flushBuffered(sessionID);
  }

  private async handleSessionForked(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const existing = this.store.getSession(sessionID);
    if (existing && existing.kind !== "child") return;

    const parentID = asString(data.parentID);
    const parent = parentID ? await this.ensureSessionRecordSafe(parentID) : undefined;
    const info = await this.safeGetSession(sessionID);
    const record = await this.createTopicRecord(sessionID, "fork", {
      title: info?.title ?? existing?.title,
      agent: info?.agent ?? existing?.agent,
      directory: info?.location?.directory ?? existing?.directory ?? asString(event.location?.directory),
      model: info?.model ?? existing?.model,
    });
    if (parent) await this.safeSend(parent.chatId, parent.threadId, `🍴 会话已分叉到新话题：${record.topicName ?? record.title}`);
    await this.flushBuffered(sessionID);
  }

  private async handleSessionDeleted(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    this.clearExecution(sessionID);
    this.bufferedEvents.delete(sessionID);
    const record = this.store.getSession(sessionID);
    if (!record) return;
    try {
      await this.forms.forgetSession(sessionID);
    } catch (error) {
      this.logger.warn("session.forget_forms_failed", { sessionID, error: describeError(error) });
    }
    await this.closeRetryPollsForSession(sessionID);
    await this.closeModelPollsForSession(sessionID);
    await this.store.deleteSession(sessionID);
    this.logger.info("session.deleted", { sessionID });
  }

  private async handleSessionRenamed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID || typeof data.title !== "string") return;
    const title = data.title;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    record.title = title;
    record.updatedAt = this.now();
    if (record.kind !== "child") {
      const name = buildTopicName(title, record.sessionID, this.config.maxTopicNameLength);
      if (name !== record.topicName) {
        try {
          await this.telegram.editForumTopic(record.chatId, record.threadId, name);
          record.topicName = name;
        } catch (error) {
          this.logger.warn("topic.rename.failed", { sessionID, threadId: record.threadId, error: describeError(error) });
        }
      }
    }
    await this.store.saveSession(record);
  }

  private async handleAgentSelected(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const agent = asString(data.agent);
    if (!sessionID || !agent) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    if (record.agent !== agent) {
      record.agent = agent;
      record.updatedAt = this.now();
      await this.store.saveSession(record);
    }
  }

  private async handleSessionModelSelected(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const model = parseModelRef(data.model);
    if (!model) return;
    try {
      await this.store.addRecentModel(model, undefined, this.now());
    } catch (error) {
      this.logger.warn("model.recent_save_failed", { sessionID, error: describeError(error) });
    }
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    if (!sameModel(record.model, model)) {
      record.model = model;
      record.updatedAt = this.now();
      await this.store.saveSession(record);
    }
  }

  // -- shell notifications --------------------------------------------------

  private async handleShellStarted(event: OpenCodeEvent): Promise<void> {
    if (!this.config.shellNotifications) return;
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const shell = parseShellInfo(data.shell);
    if (!sessionID || !shell) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const text = formatShellStarted(shell, this.labelFor(record));
    if (!text) return;
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    await this.safeSendShell(owner.chatId, owner.threadId, text, shell);
  }

  private async handleShellEnded(event: OpenCodeEvent): Promise<void> {
    if (!this.config.shellNotifications) return;
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const shell = parseShellInfo(data.shell);
    if (!sessionID || !shell) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const text = formatShellEnded(shell, parseShellOutput(data.output), this.labelFor(record));
    if (!text) return;
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    await this.safeSendShell(owner.chatId, owner.threadId, text, shell);
  }

  // -- assistant text / inbox mirroring -------------------------------------

  private async handleTextEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const text = typeof data.text === "string" ? data.text : undefined;
    if (!sessionID || text === undefined || !text.trim()) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    this.executionFor(sessionID, event.created);
    await this.flushExecutionToolsFor(sessionID);
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    const output = record.kind === "child" ? formatChildText(record.agent, text) : text;
    if (this.config.richMessages) {
      await this.safeSendRich(owner.chatId, owner.threadId, output);
    } else {
      await this.safeSend(owner.chatId, owner.threadId, output);
    }
  }

  private async beginPrompt(sessionID: string, submittedAt: number): Promise<void> {
    await this.flushExecutionToolsFor(sessionID);
    this.clearExecution(sessionID);
    const round = this.executionFor(sessionID, submittedAt);
    round.fromPrompt = true;
    round.awaitingToken = true;
  }

  private async handleInboxEnqueued(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    if (record.kind === "child") return;
    const item = asRecord(data.item);
    if (item.type !== "user") return;
    const payload = asRecord(item.payload);
    const text = asString(payload.text);
    if (!text || !text.trim()) return;

    // Remember the latest user prompt on the topic owner so `/edit` still works
    // when the context no longer exposes the user message (e.g. after compaction).
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    const inboxID = asString(data.inboxID);
    let tracked = false;
    if (inboxID && owner.lastUserMessageID !== inboxID) {
      owner.lastUserMessageID = inboxID;
      tracked = true;
    }
    if (owner.lastUserPrompt !== text) {
      owner.lastUserPrompt = text;
      tracked = true;
    }
    if (tracked) {
      owner.updatedAt = this.now();
      try {
        await this.store.saveSession(owner);
      } catch (error) {
        this.logger.warn("inbox.track_save_failed", { sessionID, error: describeError(error) });
      }
    }

    const metadata = asRecord(payload.metadata);
    const source = asString(metadata.source);
    if (source === "telegram" || source === "telegram-retry") return;
    await this.beginPrompt(sessionID, event.created ?? this.now());
    await this.safeSend(owner.chatId, owner.threadId, formatUserMessage(text));
  }

  // -- tool activity --------------------------------------------------------

  private executionFor(sessionID: string, startedAt?: number): ExecutionState {
    let exec = this.executions.get(sessionID);
    if (!exec) {
      const start = startedAt ?? this.now();
      exec = {
        sessionID,
        startedAt: start,
        stepIDs: new Set(),
        stepStarts: new Map(),
        awaitingToken: false,
        stats: createExecutionStats(start),
        batch: [],
        tools: new Map(),
      };
      this.executions.set(sessionID, exec);
    }
    return exec;
  }

  private clearExecution(sessionID: string): void {
    const exec = this.executions.get(sessionID);
    if (!exec) return;
    if (exec.flushTimer !== undefined) {
      clearTimeout(exec.flushTimer);
      exec.flushTimer = undefined;
    }
    this.executions.delete(sessionID);
  }

  private scheduleToolFlush(exec: ExecutionState): void {
    if (exec.flushTimer !== undefined) return;
    const sessionID = exec.sessionID;
    const timer = setTimeout(() => {
      exec.flushTimer = undefined;
      void this.enqueue(async () => {
        const current = this.executions.get(sessionID);
        if (current !== exec) return;
        await this.flushExecutionTools(exec);
      });
    }, Math.max(0, this.config.toolFlushDelayMs));
    const maybeUnref = timer as unknown as { unref?: () => void };
    maybeUnref.unref?.();
    exec.flushTimer = timer;
  }

  private async flushExecutionTools(exec: ExecutionState): Promise<void> {
    if (exec.flushTimer !== undefined) {
      clearTimeout(exec.flushTimer);
      exec.flushTimer = undefined;
    }
    if (exec.batch.length === 0) return;
    const entries = exec.batch.splice(0, exec.batch.length);
    const text = formatToolBatch(entries);
    if (!text) return;
    const record = this.store.getSession(exec.sessionID);
    if (!record) return;
    const owner = this.store.getTopicOwner(exec.sessionID) ?? record;
    await this.safeSend(owner.chatId, owner.threadId, text, { silent: this.globalSettings.silentToolNotifications });
  }

  private async flushExecutionToolsFor(sessionID: string): Promise<void> {
    const exec = this.executions.get(sessionID);
    if (exec) await this.flushExecutionTools(exec);
  }

  private labelFor(record: SessionRecord): string | undefined {
    return record.kind === "child" ? record.agent || "subagent" : undefined;
  }

  private async handleToolInputStarted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    const name = asString(data.name);
    if (name) tool.name = name;
    exec.tools.set(key, tool);
  }

  private async handleToolInputEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    const parsed = tryParseJsonObject(asString(data.text));
    if (parsed && !tool.input) tool.parsedInput = parsed;
    exec.tools.set(key, tool);
  }

  private async handleToolCalled(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    if (data.input && typeof data.input === "object" && !Array.isArray(data.input)) {
      tool.input = data.input as Record<string, unknown>;
    }
    exec.tools.set(key, tool);
    if (this.config.shellNotifications && tool.name && /^(?:shell|bash|powershell|cmd)$/i.test(tool.name)) {
      const input = tool.input ?? tool.parsedInput ?? {};
      const shell: ShellInfo = {
        id,
        command: asString(input.command) ?? asString(input.cmd) ?? "",
        cwd: asString(input.cwd) ?? asString(input.workdir),
        status: "running",
      };
      const text = formatShellStarted(shell, this.labelFor(record));
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.safeSendShell(owner.chatId, owner.threadId, text, shell);
    } else if (tool.name && isNetworkToolName(tool.name)) {
      const input = tool.input ?? tool.parsedInput ?? {};
      const target = asString(input.url) ?? asString(input.href) ?? asString(input.query) ?? asString(input.q) ?? asString(input.prompt);
      const lines = [`🌐 网络工具开始 · ${tool.name}`];
      if (target) lines.push(truncateText(target, 1000));
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      await this.safeSend(owner.chatId, owner.threadId, lines.join("\n"), { silent: this.globalSettings.silentToolNotifications });
    }
  }

  private async handleToolSuccess(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key);
    exec.tools.delete(key);
    const name = tool?.name;
    if (!name) return;
    exec.stats.toolCalls += 1;
    const input = tool?.input ?? tool?.parsedInput;
    const label = this.labelFor(record);
    const metadata = asRecord(data.metadata);

    if (this.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 0 };
      const content = Array.isArray(data.content) ? data.content.map((part) => asString(asRecord(part).text) ?? "").join("\n") : asString(data.content);
      const text = formatShellEnded(shell, content ? { output: content } : undefined, this.labelFor(record));
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const output = truncateText(toolOutputText(data.content), 1400);
      const lines = [`🌐 网络工具完成 · ${name}`];
      if (output) lines.push(`结果:\n${output}`);
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      await this.safeSend(owner.chatId, owner.threadId, lines.join("\n"), { silent: this.globalSettings.silentToolNotifications });
      return;
    }

    if (isReadToolName(name)) {
      const paths = extractReadPaths(input);
      if (paths.length === 0) return;
      recordRead(exec.stats, paths);
      exec.batch.push({ kind: "read", paths, ...(label ? { label } : {}) });
      this.scheduleToolFlush(exec);
      return;
    }
    if (isEditToolName(name)) {
      const paths = extractEditPaths(name, input, Object.keys(metadata).length > 0 ? metadata : undefined);
      recordEdit(exec.stats, paths);
      exec.batch.push({ kind: "edit", tool: name, paths, ...(label ? { label } : {}) });
      this.scheduleToolFlush(exec);
    }
  }

  private async handleToolFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key);
    exec.tools.delete(key);
    const name = tool?.name;
    if (!name) return;
    const error = asRecord(data.error);
    if (isAbortedToolError(error)) return;
    exec.stats.toolCalls += 1;
    const input = tool?.input ?? tool?.parsedInput;
    const paths = isReadToolName(name) ? extractReadPaths(input) : extractEditPaths(name, input, asRecord(data.metadata));
    const label = this.labelFor(record);
    const message = asString(error.message) ?? "未知错误";
    if (this.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 1 };
      const text = formatShellEnded(shell, { output: message }, label);
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const message = asString(error.message) ?? "网络工具调用失败";
      const owner = this.store.getTopicOwner(sessionID) ?? record;
      await this.safeSend(owner.chatId, owner.threadId, `⚠️ 网络工具失败 · ${name}\n${truncateText(message, 1000)}`, { silent: this.globalSettings.silentToolNotifications });
      return;
    }
    if (!isReadToolName(name) && !isEditToolName(name)) return;
    exec.batch.push({ kind: "failure", tool: name, paths, message, ...(label ? { label } : {}) });
    this.scheduleToolFlush(exec);
  }

  // -- execution lifecycle --------------------------------------------------

  private async handleExecutionStarted(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    await this.closeRetryPollsForExecution(sessionID);
    // Resumed executions can emit another start within the same prompt.
    const round = this.executionFor(sessionID, event.created);
    if (!round.fromPrompt && event.created !== undefined && event.created < round.startedAt) {
      round.stats.startedAt = round.startedAt = event.created;
    }
    this.logger.debug("execution.started", { sessionID });
  }

  private async handleStepEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const tokens = asRecord(data.tokens);
    const output = asNumber(tokens.output);
    if (output === undefined) return;
    if (!this.executions.has(sessionID) && !await this.recordForEvent(sessionID, event)) return;
    const exec = this.executionFor(sessionID, asNumber(event.created));
    const key = event.id ?? asString(data.assistantMessageID);
    if (key && exec.stepIDs.has(key)) return;
    if (key) exec.stepIDs.add(key);
    const step = asString(data.assistantMessageID) ?? "";
    const start = exec.stepStarts.get(step);
    exec.stepStarts.delete(step);
    exec.stats.modelCalls++;
    if (start !== undefined && event.created !== undefined && event.created >= start) {
      exec.stats.modelMs += event.created - start;
      exec.stats.timedCalls++;
    }
    exec.stats.reasoningTokens += Math.max(0, asNumber(tokens.reasoning) ?? 0);
    exec.stats.outputTokens += Math.max(0, output);
  }

  private async sendEditedFiles(record: SessionRecord, stats: ExecutionStats): Promise<void> {
    if (!stats.editedFiles.size) return;
    const owner = this.store.getTopicOwner(record.sessionID) ?? record;
    const label = this.labelFor(record);
    const header = `📝 本轮修改文件 · ${stats.editedFiles.size} 个${label ? ` · 子代理 ${label}` : ""}\n`;
    const files = [...stats.editedFiles].map(([path, count]) => count > 1 ? `${path} ×${count}` : path).join("\n");
    await this.safeSend(owner.chatId, owner.threadId, header + files, {
      silent: this.globalSettings.silentToolNotifications,
      entities: [{ type: "expandable_blockquote", offset: header.length, length: files.length }],
    });
  }

  private async handleExecutionSucceeded(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    await this.closeRetryPollsForExecution(sessionID);
    const exec = this.executions.get(sessionID);
    if (exec) await this.flushExecutionTools(exec);
    const stats = exec?.stats ?? createExecutionStats();
    this.clearExecution(sessionID);
    const endedAt = asNumber(event.created) ?? this.now();
    const durationMs = stats.startedAt !== undefined ? Math.max(0, endedAt - stats.startedAt) : undefined;
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    const summary = formatCompletion(stats, durationMs, this.labelFor(record), this.globalSettings.showTps);
    await this.sendEditedFiles(record, stats);
    await this.safeSend(owner.chatId, owner.threadId, this.withModel(summary, exec?.model ?? record.model));
  }

  private async handleSessionIdle(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    // `session.idle` is a fallback completion signal only when the execution
    // lifecycle's succeeded event was missed; clearing the state prevents duplicates.
    if (!sessionID || !this.executions.has(sessionID)) return;
    await this.handleExecutionSucceeded(event);
  }

  private async handleCompactionStarted(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (sessionID) this.compactionStartedAt.set(sessionID, asNumber(event.created) ?? this.now());
  }

  private async handleCompactionEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const startedAt = this.compactionStartedAt.get(sessionID);
    this.compactionStartedAt.delete(sessionID);
    const endedAt = asNumber(event.created) ?? this.now();
    const duration = startedAt !== undefined && endedAt >= startedAt ? ` · ${formatDuration(endedAt - startedAt)}` : "";
    const tokens = asRecord(data.tokens);
    const tokenCount = asNumber(tokens.output);
    const lines = [`🗜️ 会话压缩完成${duration}`];
    if (tokenCount !== undefined && tokenCount > 0) lines.push(`压缩输出: ${tokenCount} tokens`);
    const text = asString(data.text)?.trim();
    if (text) lines.push(`摘要:\n${truncateText(text, 1800)}`);
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    await this.safeSend(owner.chatId, owner.threadId, lines.join("\n"));
  }

  private async handleCompactionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    this.compactionStartedAt.delete(sessionID);
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const message = asString(asRecord(data.error).message) ?? "未知错误";
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    await this.safeSend(owner.chatId, owner.threadId, `⚠️ 会话压缩失败：${truncateText(message, 500)}`);
  }

  private async handleExecutionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executions.get(sessionID);
    if (exec) await this.flushExecutionTools(exec);
    const stats = exec?.stats ?? createExecutionStats();
    this.clearExecution(sessionID);

    const errorRaw = asRecord(data.error);
    const error = {
      type: asString(errorRaw.type),
      message: asString(errorRaw.message),
      status: asNumber(errorRaw.status),
    };
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    const summary = formatFailure(stats, error, this.labelFor(record));
    await this.sendEditedFiles(record, stats);
    await this.safeSend(owner.chatId, owner.threadId, this.withModel(summary, exec?.model ?? record.model));
    await this.sendRetryPoll(owner, sessionID, error);
  }

  private async handleExecutionInterrupted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executions.get(sessionID);
    if (!exec) return;
    await this.flushExecutionTools(exec);
    const stats = exec.stats;
    this.clearExecution(sessionID);
    if (!hasActivity(stats)) return;
    await this.sendEditedFiles(record, stats);
    const owner = this.store.getTopicOwner(sessionID) ?? record;
    await this.safeSend(
      owner.chatId,
      owner.threadId,
      this.withModel(formatInterrupted(stats, asString(data.reason), this.labelFor(record)), exec.model ?? record.model),
    );
  }

  // -- forms ----------------------------------------------------------------

  private async handleFormCreated(event: OpenCodeEvent): Promise<void> {
    const form = parseFormInfo(asRecord(event.data).form);
    if (!form) return;
    const record = await this.recordForEvent(form.sessionID, event);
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
          await this.ensureSessionRecord(sessionID);
        } catch (error) {
          this.logger.warn("hydrate.session_failed", { sessionID, error: describeError(error) });
        }
      }
    }

    for (const sessionID of [...this.bufferedEvents.keys()]) {
      if (this.store.getSession(sessionID)) {
        await this.flushBuffered(sessionID);
        continue;
      }
      try {
        await this.ensureSessionRecord(sessionID);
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
          record = await this.ensureSessionRecord(sessionID);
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
    if (owner.model) lines.push(`模型: ${this.modelLabel(owner.model)}`);
    if (owner.directory) lines.push(`目录: ${owner.directory}`);
    const exec = this.executions.get(owner.sessionID);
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

function eventSessionID(event: OpenCodeEvent): string | undefined {
  const data = asRecord(event.data);
  const direct = asString(data.sessionID);
  if (direct) return direct;
  const form = asRecord(data.form);
  return asString(form.sessionID);
}
