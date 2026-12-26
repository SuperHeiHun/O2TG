import { createMemoryLogger, type Logger } from "../src/logger.ts";
import { BotStore, MemoryStorage } from "../src/store.ts";
import type {
  BotConfig,
  FormAnswer,
  FormInfo,
  ModelInfo,
  ModelRef,
  OpenCodePort,
  PermissionRequest,
  PromptInput,
  RevertInfo,
  SendPollParams,
  SendTextOptions,
  SessionInfo,
  SessionMessage,
  TelegramPort,
  TgMessage,
  TgUser,
} from "../src/types.ts";

export const CHAT_ID = -1001234567890;
export const USER_ID = 42;
export const THREAD_ID = 7;

export interface TestConfigOverrides extends Partial<BotConfig> {}

export function makeConfig(overrides: TestConfigOverrides = {}): BotConfig {
  return {
    enabled: true,
    botToken: "123456:TEST_TOKEN_abcdef",
    chatId: CHAT_ID,
    allowedUserIds: new Set([USER_ID]),
    allowedChatIds: new Set([CHAT_ID]),
    allowAllUsers: false,
    apiBaseUrl: "https://api.telegram.org",
    pollTimeoutSec: 30,
    retryPrompt: "继续",
    multiSelectSubmitDelayMs: 3500,
    toolFlushDelayMs: 1200,
    logLevel: "debug",
    syncActiveOnConnect: true,
    maxTopicNameLength: 128,
    shellNotifications: true,
    richMessages: true,
    ...overrides,
  };
}

export interface SentText {
  chatId: number;
  threadId: number;
  text: string;
  /** Present only when the message was sent silently. */
  silent?: boolean;
  replyMarkup?: SendTextOptions["replyMarkup"];
  entities?: SendTextOptions["entities"];
}

export interface SentRichText {
  chatId: number;
  threadId: number;
  markdown: string;
  silent?: boolean;
}

export interface SentPoll {
  chatId: number;
  threadId: number;
  question: string;
  options: string[];
  allowsMultipleAnswers: boolean;
  isAnonymous: boolean;
  messageId: number;
  pollId: string;
}

export interface FakeTelegramOptions {
  log?: string[];
  failCreateTopic?: (name: string, attempt: number) => Error | undefined;
  failSendPoll?: Error;
  failEditTopic?: Error;
  failSendText?: Error;
  failSendRich?: Error;
  failStopPoll?: Error;
  failGetMe?: Error;
}

export class FakeTelegram implements TelegramPort {
  readonly commandSets: Array<Array<{ command: string; description: string }>> = [];
  readonly answeredCallbacks: string[] = [];
  readonly texts: SentText[] = [];
  /** Calls made through `sendRichMarkdown` (also appended to `texts`). */
  readonly richTexts: SentRichText[] = [];
  readonly topics: Array<{ chatId: number; name: string; threadId: number }> = [];
  readonly topicEdits: Array<{ chatId: number; threadId: number; name: string }> = [];
  readonly polls: SentPoll[] = [];
  readonly stoppedPolls: Array<{ chatId: number; messageId: number }> = [];
  readonly deleted: Array<{ chatId: number; ids: number[] }> = [];

  async deleteMessages(chatId: number, ids: readonly number[]) {
    this.deleted.push({ chatId, ids: [...ids] });
  }
  private nextThreadId = 100;
  private nextMessageId = 5000;
  private nextPollSeq = 0;
  private createAttempts = 0;
  me: TgUser = { id: 999, is_bot: true, username: "TestBot" };

  private readonly options: FakeTelegramOptions;

  constructor(options: FakeTelegramOptions = {}) {
    this.options = options;
  }

  private log(entry: string): void {
    this.options.log?.push(entry);
  }

  async getMe(): Promise<TgUser> {
    if (this.options.failGetMe) throw this.options.failGetMe;
    return this.me;
  }

  async setMyCommands(commands: ReadonlyArray<{ command: string; description: string }>): Promise<void> {
    this.commandSets.push([...commands]);
  }

  readonly edits: {chatId: number; messageId: number; text: string; markup: NonNullable<SendTextOptions["replyMarkup"]>}[] = [];
  async editMessageText(chatId: number, messageId: number, text: string, markup: NonNullable<SendTextOptions["replyMarkup"]>): Promise<void> {
    this.edits.push({ chatId, messageId, text, markup });
  }

  async answerCallbackQuery(callbackQueryId: string): Promise<void> {
    this.answeredCallbacks.push(callbackQueryId);
  }

  async sendText(chatId: number, threadId: number, text: string, options: SendTextOptions = {}): Promise<TgMessage[]> {
    if (this.options.failSendText) throw this.options.failSendText;
    this.texts.push({ chatId, threadId, text, ...(options.silent ? { silent: true } : {}), ...(options.replyMarkup ? { replyMarkup: options.replyMarkup } : {}), ...(options.entities ? { entities: options.entities } : {}) });
    this.log(`tg.sendText:${threadId}:${text.split("\n")[0]}`);
    return [{ message_id: ++this.nextMessageId, chat: { id: chatId }, message_thread_id: threadId, text }];
  }

  async sendRichMarkdown(chatId: number, threadId: number, markdown: string, options: SendTextOptions = {}): Promise<TgMessage[]> {
    if (this.options.failSendRich) throw this.options.failSendRich;
    this.texts.push({ chatId, threadId, text: markdown, ...(options.silent ? { silent: true } : {}) });
    this.richTexts.push({ chatId, threadId, markdown, ...(options.silent ? { silent: true } : {}) });
    this.log(`tg.sendRichMarkdown:${threadId}:${markdown.split("\n")[0]}`);
    return [{ message_id: ++this.nextMessageId, chat: { id: chatId }, message_thread_id: threadId, text: markdown }];
  }

  async createForumTopic(chatId: number, name: string): Promise<{ message_thread_id: number }> {
    this.createAttempts += 1;
    const failure = this.options.failCreateTopic?.(name, this.createAttempts);
    if (failure) throw failure;
    const threadId = ++this.nextThreadId;
    this.topics.push({ chatId, name, threadId });
    this.log(`tg.createForumTopic:${threadId}:${name}`);
    return { message_thread_id: threadId };
  }

  async editForumTopic(chatId: number, threadId: number, name: string): Promise<void> {
    if (this.options.failEditTopic) throw this.options.failEditTopic;
    this.topicEdits.push({ chatId, threadId, name });
    this.log(`tg.editForumTopic:${threadId}:${name}`);
  }

  async sendPoll(params: SendPollParams): Promise<TgMessage> {
    if (this.options.failSendPoll) throw this.options.failSendPoll;
    const pollId = `poll_${++this.nextPollSeq}`;
    const messageId = ++this.nextMessageId;
    const options = params.options.map((option) => option.text);
    this.polls.push({
      chatId: params.chatId,
      threadId: params.threadId,
      question: params.question,
      options,
      allowsMultipleAnswers: params.allowsMultipleAnswers,
      isAnonymous: params.isAnonymous ?? false,
      messageId,
      pollId,
    });
    this.log(`tg.sendPoll:${pollId}:${params.question.split("\n")[0]}`);
    return {
      message_id: messageId,
      chat: { id: params.chatId },
      message_thread_id: params.threadId,
      poll: {
        id: pollId,
        question: params.question,
        options: options.map((text) => ({ text, voter_count: 0 })),
        is_closed: false,
        allows_multiple_answers: params.allowsMultipleAnswers,
        total_voter_count: 0,
      },
    };
  }

  async stopPoll(chatId: number, messageId: number): Promise<void> {
    if (this.options.failStopPoll) throw this.options.failStopPoll;
    this.stoppedPolls.push({ chatId, messageId });
    this.log(`tg.stopPoll:${messageId}`);
  }

  lastText(): SentText | undefined {
    return this.texts[this.texts.length - 1];
  }

  textContents(): string[] {
    return this.texts.map((item) => item.text);
  }
}

export interface FakeOpenCodeOptions {
  log?: string[];
  sessions?: SessionInfo[];
  active?: string[];
  forms?: FormInfo[];
  permissions?: Record<string, PermissionRequest[]>;
  models?: ModelInfo[];
  contexts?: Record<string, SessionMessage[]>;
  failGetSession?: Error;
  failListActive?: Error;
  failListForms?: Error;
  failReplyForm?: Error;
  failCancelForm?: Error;
  failListPermissions?: Error;
  failReplyPermission?: Error;
  failInterrupt?: Error;
  failPrompt?: Error;
  failSwitchModel?: Error;
  failListModels?: Error;
  failContext?: Error;
  failStageRevert?: Error;
}

export class FakeOpenCode implements OpenCodePort {
  readonly sessions = new Map<string, SessionInfo>();
  active: string[] = [];
  readonly forms = new Map<string, FormInfo>();
  readonly permissions = new Map<string, PermissionRequest[]>();
  readonly log: string[] = [];
  readonly prompts: PromptInput[] = [];
  readonly interrupts: string[] = [];
  readonly compactions: string[] = [];
  readonly formReplies: Array<{ sessionID: string; formID: string; answer: FormAnswer }> = [];
  readonly formCancels: Array<{ sessionID: string; formID: string; message?: string }> = [];
  readonly permissionReplies: Array<{ sessionID: string; requestID: string; decision: string }> = [];
  readonly listFormsCalls: string[] = [];
  readonly modelSwitches: Array<{ sessionID: string; model: ModelRef }> = [];
  readonly contextCalls: string[] = [];
  readonly revertStages: Array<{ sessionID: string; messageID: string; options?: { files?: boolean } }> = [];
  models: ModelInfo[] = [];
  readonly contexts = new Map<string, SessionMessage[]>();
  listModelsCalls = 0;

  failGetSession?: Error;
  failListActive?: Error;
  failListForms?: Error;
  failReplyForm?: Error;
  failCancelForm?: Error;
  failListPermissions?: Error;
  failReplyPermission?: Error;
  failInterrupt?: Error;
  failPrompt?: Error;
  failSwitchModel?: Error;
  failListModels?: Error;
  failContext?: Error;
  failStageRevert?: Error;
  /** Errors thrown by successive `stageRevert` calls before one succeeds. */
  stageRevertFailures: Error[] = [];
  stageRevertResult?: RevertInfo | ((sessionID: string, messageID: string) => RevertInfo);

  constructor(options: FakeOpenCodeOptions = {}) {
    for (const session of options.sessions ?? []) this.sessions.set(session.id, session);
    this.active = [...(options.active ?? [])];
    for (const form of options.forms ?? []) this.forms.set(form.id, form);
    for (const [sessionID, list] of Object.entries(options.permissions ?? {})) this.permissions.set(sessionID, [...list]);
    for (const [sessionID, list] of Object.entries(options.contexts ?? {})) this.contexts.set(sessionID, [...list]);
    this.models = [...(options.models ?? [])];
    for (const key of [
      "failGetSession",
      "failListActive",
      "failListForms",
      "failReplyForm",
      "failCancelForm",
      "failListPermissions",
      "failReplyPermission",
      "failInterrupt",
      "failPrompt",
      "failSwitchModel",
      "failListModels",
      "failContext",
      "failStageRevert",
    ] as const) {
      if (options[key]) this[key] = options[key];
    }
    this.log = options.log ?? [];
  }

  addSession(session: SessionInfo): void {
    this.sessions.set(session.id, session);
  }

  addForm(form: FormInfo): void {
    this.forms.set(form.id, form);
  }

  private formsFor(sessionID: string): FormInfo[] {
    return [...this.forms.values()].filter((form) => form.sessionID === sessionID);
  }

  async getSession(sessionID: string): Promise<SessionInfo | undefined> {
    if (this.failGetSession) throw this.failGetSession;
    return this.sessions.get(sessionID);
  }

  async listActiveSessionIDs(): Promise<string[]> {
    if (this.failListActive) throw this.failListActive;
    return [...this.active];
  }

  async listForms(sessionID: string): Promise<FormInfo[]> {
    this.listFormsCalls.push(sessionID);
    if (this.failListForms) throw this.failListForms;
    return this.formsFor(sessionID);
  }

  async replyForm(sessionID: string, formID: string, answer: FormAnswer): Promise<void> {
    this.log.push(`opencode.replyForm:${formID}`);
    if (this.failReplyForm) throw this.failReplyForm;
    this.formReplies.push({ sessionID, formID, answer });
    this.forms.delete(formID);
  }

  async cancelForm(sessionID: string, formID: string, message?: string): Promise<void> {
    this.log.push(`opencode.cancelForm:${formID}`);
    if (this.failCancelForm) throw this.failCancelForm;
    this.formCancels.push({ sessionID, formID, ...(message !== undefined ? { message } : {}) });
    this.forms.delete(formID);
  }

  async listPermissions(sessionID: string): Promise<PermissionRequest[]> {
    if (this.failListPermissions) throw this.failListPermissions;
    return [...(this.permissions.get(sessionID) ?? [])];
  }

  async replyPermission(sessionID: string, requestID: string, decision: "once" | "reject"): Promise<void> {
    this.log.push(`opencode.replyPermission:${requestID}:${decision}`);
    if (this.failReplyPermission) throw this.failReplyPermission;
    this.permissionReplies.push({ sessionID, requestID, decision });
    const list = this.permissions.get(sessionID) ?? [];
    this.permissions.set(
      sessionID,
      list.filter((item) => item.id !== requestID),
    );
  }

  async interrupt(sessionID: string): Promise<void> {
    this.log.push(`opencode.interrupt:${sessionID}`);
    this.interrupts.push(sessionID);
    if (this.failInterrupt) throw this.failInterrupt;
  }

  async compact(sessionID: string): Promise<void> {
    this.compactions.push(sessionID);
  }

  async prompt(input: PromptInput): Promise<void> {
    this.log.push(`opencode.prompt:${input.sessionID}:${input.text}`);
    this.prompts.push(input);
    if (this.failPrompt) throw this.failPrompt;
  }

  async switchModel(sessionID: string, model: ModelRef): Promise<void> {
    this.log.push(`opencode.switchModel:${sessionID}:${model.providerID}/${model.id}`);
    if (this.failSwitchModel) throw this.failSwitchModel;
    this.modelSwitches.push({ sessionID, model });
    const session = this.sessions.get(sessionID);
    if (session) this.sessions.set(sessionID, { ...session, model });
  }

  async listModels(): Promise<ModelInfo[]> {
    this.listModelsCalls += 1;
    if (this.failListModels) throw this.failListModels;
    return [...this.models];
  }

  async context(sessionID: string): Promise<SessionMessage[]> {
    this.contextCalls.push(sessionID);
    if (this.failContext) throw this.failContext;
    return [...(this.contexts.get(sessionID) ?? [])];
  }

  async stageRevert(sessionID: string, messageID: string, options: { files?: boolean } = {}): Promise<RevertInfo> {
    this.log.push(`opencode.stageRevert:${sessionID}:${messageID}`);
    this.revertStages.push({ sessionID, messageID, ...(options.files !== undefined ? { options } : {}) });
    const queued = this.stageRevertFailures.shift();
    if (queued) throw queued;
    if (this.failStageRevert) throw this.failStageRevert;
    const result =
      typeof this.stageRevertResult === "function" ? this.stageRevertResult(sessionID, messageID) : this.stageRevertResult;
    return result ?? { messageID, files: [] };
  }
}

export function makeStore(storage?: MemoryStorage): BotStore {
  return new BotStore(storage ?? new MemoryStorage());
}

export async function makeLoadedStore(storage?: MemoryStorage): Promise<BotStore> {
  const store = new BotStore(storage ?? new MemoryStorage());
  await store.load();
  return store;
}

export interface TestLogger {
  logger: Logger;
  lines: string[];
}

export function makeLogger(): TestLogger {
  return createMemoryLogger("debug");
}

export function messageUpdate(updateId: number, text: string, overrides: { chatId?: number; threadId?: number; userId?: number; messageId?: number; isBot?: boolean } = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: overrides.messageId ?? 900 + updateId,
      date: 1700000000,
      chat: { id: overrides.chatId ?? CHAT_ID, type: "supergroup", is_forum: true },
      from: { id: overrides.userId ?? USER_ID, is_bot: overrides.isBot ?? false, first_name: "Tester" },
      message_thread_id: overrides.threadId ?? THREAD_ID,
      is_topic_message: true,
      text,
    },
  };
}

export function pollAnswerUpdate(updateId: number, pollId: string, optionIds: number[], userId: number = USER_ID) {
  return {
    update_id: updateId,
    poll_answer: {
      poll_id: pollId,
      user: { id: userId, is_bot: false, first_name: "Tester" },
      option_ids: optionIds,
    },
  };
}
