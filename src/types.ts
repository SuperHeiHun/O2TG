import type { LogLevel } from "./logger.ts";

// ---------------------------------------------------------------------------
// OpenCode V2 event / domain types (structural subset used by this plugin)
// ---------------------------------------------------------------------------

export interface OpenCodeEvent {
  id?: string;
  type: string;
  created?: number;
  data?: unknown;
  location?: { directory?: string };
  durable?: { aggregateID?: string; seq?: number; version?: number };
}

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface ModelInfo {
  contextLimit?: number;
  id: string;
  modelID?: string;
  providerID: string;
  name?: string;
  enabled?: boolean;
  status?: string;
}

/** Token usage reported by OpenCode step / compaction events. */
export interface TokenUsageInfo {
  input: number;
  output: number;
  reasoning: number;
  cache: {
    read: number;
    write: number;
  };
}

export interface SessionMessage {
  tokens?: Record<string, unknown>;
  model?: ModelRef;
  id?: string;
  type?: string;
  text?: string;
  time?: { created?: number };
  metadata?: Record<string, unknown>;
}

export interface RevertFileInfo {
  file?: string;
  path?: string;
  status?: string;
}

export interface RevertInfo {
  messageID: string;
  partID?: string;
  snapshot?: string;
  files?: RevertFileInfo[];
}

export interface ShellInfo {
  id?: string;
  status?: string;
  command?: string;
  cwd?: string;
  shell?: string;
  file?: string;
  pid?: number;
  exit?: number;
  signal?: string;
  time?: { started?: number; completed?: number };
}

export interface ShellOutputInfo {
  output?: string;
  cursor?: number;
  size?: number;
  truncated?: boolean;
}

export interface SessionInfo {
  id: string;
  parentID?: string;
  fork?: unknown;
  title?: string;
  slug?: string;
  agent?: string;
  model?: ModelRef;
  location?: { directory?: string };
  metadata?: Record<string, unknown>;
}

export interface PermissionRequest {
  message?: string;
  id: string;
  sessionID?: string;
  action?: string;
  resources?: ReadonlyArray<string>;
}

export type FormValue = string | number | boolean | string[];
export type FormAnswer = Record<string, FormValue>;

export interface FormOption {
  value: string;
  label: string;
  description?: string;
}

export interface FormWhen {
  key: string;
  op: "eq" | "neq";
  value: string | number | boolean;
}

export interface FormField {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external" | string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: ReadonlyArray<FormWhen>;
  // string
  format?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  placeholder?: string;
  default?: unknown;
  options?: ReadonlyArray<FormOption>;
  custom?: boolean;
  // number / integer
  minimum?: number;
  maximum?: number;
  // multiselect
  minItems?: number;
  maxItems?: number;
  // external
  url?: string;
}

export interface FormInfo {
  id: string;
  sessionID: string;
  title?: string;
  metadata?: Record<string, unknown>;
  fields: ReadonlyArray<FormField>;
}

export interface PromptInput {
  files?: { uri: string; name: string }[];
  sessionID: string;
  id?: string;
  text: string;
  delivery?: "steer" | "queue";
  metadata?: Record<string, unknown>;
}

/**
 * The narrow OpenCode surface the gateway needs. Production uses
 * `CtxOpenCodePort` (plugin ctx + the forms HTTP endpoint); tests inject a fake.
 */
export interface OpenCodePort {
  listAgents?(directory?: string): Promise<{ id: string; name: string }[]>;
  switchAgent?(sessionID: string, agent: string): Promise<void>;
  createSession?(directory: string): Promise<{ id: string; title?: string }>;
  getSession(sessionID: string): Promise<SessionInfo | undefined>;
  listActiveSessionIDs(): Promise<string[]>;
  listForms(sessionID: string): Promise<FormInfo[]>;
  replyForm(sessionID: string, formID: string, answer: FormAnswer): Promise<void>;
  cancelForm(sessionID: string, formID: string, message?: string): Promise<void>;
  listPermissions(sessionID: string): Promise<PermissionRequest[]>;
  replyPermission(sessionID: string, requestID: string, decision: "once" | "reject"): Promise<void>;
  /** Must call `session.interrupt({ sessionID, resume: false })`. */
  interrupt(sessionID: string): Promise<void>;
  /** Request context compaction for the session (runs at the next step boundary). */
  compact(sessionID: string): Promise<void>;
  prompt(input: PromptInput): Promise<void>;
  switchModel(sessionID: string, model: ModelRef): Promise<void>;
  listModels(): Promise<ModelInfo[]>;
  context(sessionID: string): Promise<SessionMessage[]>;
  /** Stage a revert at `messageID` (mirrors OpenCode `/undo`). */
  stageRevert(sessionID: string, messageID: string, options?: { files?: boolean }): Promise<RevertInfo>;
}

// ---------------------------------------------------------------------------
// Telegram Bot API subset
// ---------------------------------------------------------------------------

export interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

export interface TgChat {
  id: number;
  type?: string;
  title?: string;
  is_forum?: boolean;
}

export interface TgPoll {
  id: string;
  question?: string;
  options?: Array<{ text: string; voter_count?: number }>;
  is_closed?: boolean;
  allows_multiple_answers?: boolean;
  total_voter_count?: number;
}

export interface TgMessage {
  caption?: string;
  photo?: { file_id: string; width: number; height: number; file_size?: number }[];
  document?: { file_id: string; mime_type?: string; file_size?: number };
  message_id: number;
  date?: number;
  chat?: TgChat;
  from?: TgUser;
  message_thread_id?: number;
  is_topic_message?: boolean;
  text?: string;
  poll?: TgPoll;
}

export interface TgPollAnswer {
  poll_id: string;
  user?: TgUser;
  option_ids: number[];
  chat_instance?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  poll_answer?: TgPollAnswer;
  callback_query?: TgCallbackQuery;
}

export interface TgCallbackQuery {
  id: string;
  from?: TgUser;
  data?: string;
  message?: TgMessage;
}

export interface SendPollParams {
  chatId: number;
  threadId: number;
  question: string;
  options: ReadonlyArray<{ text: string }>;
  allowsMultipleAnswers: boolean;
  isAnonymous?: boolean;
}

/** Inline keyboard button that copies its text to the clipboard (1-256 chars). */
export interface TgCopyTextButton {
  text: string;
}

export interface TgInlineKeyboardButton {
  text: string;
  copy_text?: TgCopyTextButton;
  callback_data?: string;
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface TgInlineKeyboardMarkup {
  inline_keyboard: TgInlineKeyboardButton[][];
}

export interface TgBotCommand {
  command: string;
  description: string;
}

export interface SendTextOptions {
  /** Send without a Telegram notification sound. */
  silent?: boolean;
  /** Inline keyboard attached to the last chunk of the message. */
  replyMarkup?: TgInlineKeyboardMarkup;
  entities?: ReadonlyArray<TgMessageEntity>;
}

export interface TelegramPort {
  downloadImage?(fileId: string): Promise<{ uri: string; name: string }>;
  getMe(): Promise<TgUser>;
  /** Register the bot command menu shown in Telegram clients. */
  setMyCommands(commands: ReadonlyArray<TgBotCommand>): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  editMessageText(chatId: number, messageId: number, text: string, markup: TgInlineKeyboardMarkup): Promise<void>;
  sendText(chatId: number, threadId: number, text: string, options?: SendTextOptions): Promise<TgMessage[]>;
  /** Render Markdown via `sendRichMessage`; falls back to plain text when unsupported. */
  sendRichMarkdown(chatId: number, threadId: number, markdown: string, options?: SendTextOptions): Promise<TgMessage[]>;
  createForumTopic(chatId: number, name: string, options?: { retries?: number }): Promise<{ message_thread_id: number }>;
  editForumTopic(chatId: number, threadId: number, name: string): Promise<void>;
  sendPoll(params: SendPollParams): Promise<TgMessage>;
  stopPoll(chatId: number, messageId: number): Promise<void>;
  deleteMessages?(chatId: number, messageIds: readonly number[]): Promise<void>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface BotConfig {
  language?: import("./i18n.ts").Language;
  enabled: boolean;
  botToken: string;
  chatId: number;
  allowedUserIds: ReadonlySet<number>;
  allowedChatIds: ReadonlySet<number>;
  allowAllUsers: boolean;
  apiBaseUrl: string;
  pollTimeoutSec: number;
  retryPrompt: string;
  useDefaultRetryPrompt?: boolean;
  multiSelectSubmitDelayMs: number;
  toolFlushDelayMs: number;
  logLevel: LogLevel;
  logFile?: string;
  opencodeUrl?: string;
  opencodePassword?: string;
  opencodeServiceFile?: string;
  syncActiveOnConnect: boolean;
  maxTopicNameLength: number;
  /** Notify (silently) when OpenCode starts/finishes a shell command. */
  shellNotifications: boolean;
  /** Render assistant text with Telegram Rich Messages (`sendRichMessage`). */
  richMessages: boolean;
}

// ---------------------------------------------------------------------------
// Persistence records
// ---------------------------------------------------------------------------

export type SessionRecordKind = "root" | "fork" | "child";

export interface SessionRecord {
  sessionID: string;
  chatId: number;
  threadId: number;
  kind: SessionRecordKind;
  /** Root (or fork) session that owns the Telegram topic. */
  rootSessionID: string;
  title: string;
  topicName?: string;
  agent?: string;
  directory?: string;
  model?: ModelRef;
  /** Last known user message ID (inbox ID), used as an `/edit` fallback. */
  lastUserMessageID?: string;
  /** Text of the last known user prompt, used as an `/edit` fallback. */
  lastUserPrompt?: string;
  /** Only IDs returned by Telegram for bot output in the latest user turn. */
  turnOutput?: { promptID: string; ids: number[] };
  createdAt: number;
  updatedAt: number;
}

export type PollValueType = "string" | "boolean" | "number" | "integer" | "multiselect";

export interface FormPollRecord {
  pollId: string;
  chatId: number;
  threadId: number;
  messageId: number;
  formID: string;
  sessionID: string;
  rootSessionID: string;
  fieldKey: string;
  mode: "single" | "multi";
  valueType: PollValueType;
  /** Option values indexed by Telegram option index. */
  optionValues: string[];
  optionLabels: string[];
  createdAt: number;
  closed?: boolean;
}

export interface RetryPollRecord {
  pollId: string;
  chatId: number;
  threadId: number;
  messageId: number;
  rootSessionID: string;
  /** Session whose execution failed and that will be prompted on retry. */
  targetSessionID: string;
  errorType?: string;
  errorMessage?: string;
  createdAt: number;
  resolved?: boolean;
}

/** A model used recently (most recent first in the store). */
export interface RecentModelRecord extends ModelRef {
  name?: string;
  usedAt: number;
}

/** `/M` poll that switches the session model when answered. */
export interface ModelPollRecord {
  pollId: string;
  chatId: number;
  threadId: number;
  messageId: number;
  rootSessionID: string;
  sessionID: string;
  /** Model options indexed by Telegram option index. */
  models: ModelRef[];
  optionLabels: string[];
  createdAt: number;
  resolved?: boolean;
}

/** Per-form progress persisted so answers survive a plugin restart. */
export interface FormProgressRecord {
  formID: string;
  sessionID: string;
  answers: FormAnswer;
  skipped: string[];
  updatedAt: number;
}

export interface StorageLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>;
    next?: string;
  }>;
}
