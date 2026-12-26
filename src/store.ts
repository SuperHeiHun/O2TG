import { modelKey, parseModelRef } from "./models.ts";
import type {
  FormPollRecord,
  FormProgressRecord,
  ModelPollRecord,
  ModelRef,
  RecentModelRecord,
  RetryPollRecord,
  SessionRecord,
  SessionRecordKind,
  StorageLike,
} from "./types.ts";

type StoredJson = Parameters<StorageLike["set"]>[1];

export const STORE_PREFIX = "tg/";
export const OFFSET_KEY = "tg/offset";
export const SESSION_PREFIX = "tg/session/";
export const POLL_PREFIX = "tg/poll/";
export const RETRY_PREFIX = "tg/retry/";
export const FORM_PREFIX = "tg/form/";
export const RECENT_MODELS_KEY = "tg/models/recent";
export const MODEL_POLL_PREFIX = "tg/modelpoll/";
export const MAX_RECENT_MODELS = 10;

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isKind(value: unknown): value is SessionRecordKind {
  return value === "root" || value === "fork" || value === "child";
}

function parseSessionRecord(value: unknown): SessionRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { sessionID, chatId, threadId, kind, rootSessionID, title } = value;
  if (typeof sessionID !== "string" || !sessionID) return undefined;
  if (typeof chatId !== "number" || !Number.isFinite(chatId)) return undefined;
  if (typeof threadId !== "number" || !Number.isFinite(threadId)) return undefined;
  if (!isKind(kind)) return undefined;
  if (typeof rootSessionID !== "string" || !rootSessionID) return undefined;
  const model = parseModelRef(value.model);
  const output = isRecord(value.turnOutput) ? value.turnOutput : undefined;
  return {
    sessionID,
    chatId,
    threadId,
    kind,
    rootSessionID,
    title: typeof title === "string" ? title : "",
    ...(typeof value.topicName === "string" ? { topicName: value.topicName } : {}),
    ...(typeof value.agent === "string" ? { agent: value.agent } : {}),
    ...(typeof value.directory === "string" ? { directory: value.directory } : {}),
    ...(model ? { model } : {}),
    ...(typeof value.lastUserMessageID === "string" && value.lastUserMessageID ? { lastUserMessageID: value.lastUserMessageID } : {}),
    ...(typeof value.lastUserPrompt === "string" && value.lastUserPrompt ? { lastUserPrompt: value.lastUserPrompt } : {}),
    ...(output && typeof output.promptID === "string" && output.promptID && Array.isArray(output.ids) ? {
      turnOutput: { promptID: output.promptID, ids: output.ids.filter(id => Number.isSafeInteger(id) && id > 0) },
    } : {}),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
  };
}

function parseRecentModels(value: unknown): RecentModelRecord[] {
  const rawList = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.models) ? value.models : [];
  const result: RecentModelRecord[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const ref = parseModelRef(item);
    if (!ref) continue;
    const key = modelKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const record = isRecord(item) ? item : {};
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
    const usedAt = typeof record.usedAt === "number" && Number.isFinite(record.usedAt) ? record.usedAt : 0;
    result.push({ ...ref, ...(name ? { name } : {}), usedAt });
    if (result.length >= MAX_RECENT_MODELS) break;
  }
  return result;
}

function parseModelPollRecord(value: unknown, pollIdFromKey: string): ModelPollRecord | undefined {
  if (!isRecord(value)) return undefined;
  const pollId = typeof value.pollId === "string" && value.pollId ? value.pollId : pollIdFromKey;
  if (!pollId) return undefined;
  if (typeof value.chatId !== "number" || typeof value.threadId !== "number" || typeof value.messageId !== "number") return undefined;
  if (typeof value.rootSessionID !== "string" || typeof value.sessionID !== "string") return undefined;
  if (!Array.isArray(value.models)) return undefined;
  const models: ModelRef[] = [];
  for (const item of value.models) {
    const ref = parseModelRef(item);
    if (!ref) return undefined;
    models.push(ref);
  }
  if (!Array.isArray(value.optionLabels) || !value.optionLabels.every((label) => typeof label === "string")) return undefined;
  return {
    pollId,
    chatId: value.chatId,
    threadId: value.threadId,
    messageId: value.messageId,
    rootSessionID: value.rootSessionID,
    sessionID: value.sessionID,
    models,
    optionLabels: [...value.optionLabels],
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    ...(value.resolved === true ? { resolved: true } : {}),
  };
}

function parseFormPollRecord(value: unknown, pollIdFromKey: string): FormPollRecord | undefined {
  if (!isRecord(value)) return undefined;
  const pollId = typeof value.pollId === "string" && value.pollId ? value.pollId : pollIdFromKey;
  if (!pollId) return undefined;
  if (typeof value.chatId !== "number" || typeof value.threadId !== "number" || typeof value.messageId !== "number") return undefined;
  if (typeof value.formID !== "string" || typeof value.sessionID !== "string" || typeof value.rootSessionID !== "string") return undefined;
  if (typeof value.fieldKey !== "string") return undefined;
  if (value.mode !== "single" && value.mode !== "multi") return undefined;
  if (value.valueType !== "string" && value.valueType !== "boolean" && value.valueType !== "number" && value.valueType !== "integer" && value.valueType !== "multiselect") return undefined;
  if (!Array.isArray(value.optionValues) || !value.optionValues.every((v) => typeof v === "string")) return undefined;
  if (!Array.isArray(value.optionLabels) || !value.optionLabels.every((v) => typeof v === "string")) return undefined;
  return {
    pollId,
    chatId: value.chatId,
    threadId: value.threadId,
    messageId: value.messageId,
    formID: value.formID,
    sessionID: value.sessionID,
    rootSessionID: value.rootSessionID,
    fieldKey: value.fieldKey,
    mode: value.mode,
    valueType: value.valueType,
    optionValues: [...value.optionValues],
    optionLabels: [...value.optionLabels],
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    ...(value.closed === true ? { closed: true } : {}),
  };
}

function parseRetryPollRecord(value: unknown, pollIdFromKey: string): RetryPollRecord | undefined {
  if (!isRecord(value)) return undefined;
  const pollId = typeof value.pollId === "string" && value.pollId ? value.pollId : pollIdFromKey;
  if (!pollId) return undefined;
  if (typeof value.chatId !== "number" || typeof value.threadId !== "number" || typeof value.messageId !== "number") return undefined;
  if (typeof value.rootSessionID !== "string" || typeof value.targetSessionID !== "string") return undefined;
  return {
    pollId,
    chatId: value.chatId,
    threadId: value.threadId,
    messageId: value.messageId,
    rootSessionID: value.rootSessionID,
    targetSessionID: value.targetSessionID,
    ...(typeof value.errorType === "string" ? { errorType: value.errorType } : {}),
    ...(typeof value.errorMessage === "string" ? { errorMessage: value.errorMessage } : {}),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    ...(value.resolved === true ? { resolved: true } : {}),
  };
}

function parseFormProgress(value: unknown, formIDFromKey: string): FormProgressRecord | undefined {
  if (!isRecord(value)) return undefined;
  const formID = typeof value.formID === "string" && value.formID ? value.formID : formIDFromKey;
  if (!formID || typeof value.sessionID !== "string") return undefined;
  if (!isRecord(value.answers)) return undefined;
  const answers: FormProgressRecord["answers"] = {};
  for (const [key, answer] of Object.entries(value.answers)) {
    if (typeof answer === "string" || typeof answer === "number" || typeof answer === "boolean") answers[key] = answer;
    else if (Array.isArray(answer) && answer.every((item) => typeof item === "string")) answers[key] = [...answer];
  }
  const skipped = Array.isArray(value.skipped) ? value.skipped.filter((item): item is string => typeof item === "string") : [];
  return {
    formID,
    sessionID: value.sessionID,
    answers,
    skipped,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
  };
}

function threadKey(chatId: number, threadId: number): string {
  return `${chatId}:${threadId}`;
}

/**
 * Durable state on top of the plugin `ctx.storage` KV store.
 *
 * Layout:
 *   tg/offset                    next Telegram update offset
 *   tg/session/<sessionID>       SessionRecord
 *   tg/poll/<pollId>             FormPollRecord (pending form poll)
 *   tg/retry/<pollId>            RetryPollRecord (execution-failed retry poll)
 *   tg/form/<formID>             FormProgressRecord (answers collected so far)
 *   tg/models/recent             { models: RecentModelRecord[] }
 *   tg/modelpoll/<pollId>        ModelPollRecord (`/M` model switch poll)
 */
export class BotStore {
  private sessions = new Map<string, SessionRecord>();
  private polls = new Map<string, FormPollRecord>();
  private retryPolls = new Map<string, RetryPollRecord>();
  private progresses = new Map<string, FormProgressRecord>();
  private modelPolls = new Map<string, ModelPollRecord>();
  private recentModels: RecentModelRecord[] = [];
  private threadOwners = new Map<string, string>();
  private offset: number | undefined;
  private loaded = false;

  private readonly storage: StorageLike;

  constructor(storage: StorageLike) {
    this.storage = storage;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  async load(): Promise<void> {
    this.sessions.clear();
    this.polls.clear();
    this.retryPolls.clear();
    this.progresses.clear();
    this.modelPolls.clear();
    this.recentModels = [];
    this.threadOwners.clear();
    this.offset = undefined;

    let after: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < 10_000; page++) {
      const result = await this.storage.scan({
        prefix: STORE_PREFIX,
        ...(after !== undefined ? { after } : {}),
        limit: 200,
      });
      for (const entry of result.entries) this.applyEntry(entry.key, entry.value);
      if (!result.next || seenCursors.has(result.next)) break;
      seenCursors.add(result.next);
      after = result.next;
    }
    this.rebuildThreadOwners();
    this.loaded = true;
  }

  private applyEntry(key: string, value: unknown): void {
    if (key === OFFSET_KEY) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) this.offset = value;
      return;
    }
    if (key === RECENT_MODELS_KEY) {
      this.recentModels = parseRecentModels(value);
      return;
    }
    if (key.startsWith(SESSION_PREFIX)) {
      const record = parseSessionRecord(value);
      if (record) {
        record.sessionID = key.slice(SESSION_PREFIX.length) || record.sessionID;
        this.sessions.set(record.sessionID, record);
      }
      return;
    }
    if (key.startsWith(POLL_PREFIX)) {
      const record = parseFormPollRecord(value, key.slice(POLL_PREFIX.length));
      if (record) this.polls.set(record.pollId, record);
      return;
    }
    if (key.startsWith(RETRY_PREFIX)) {
      const record = parseRetryPollRecord(value, key.slice(RETRY_PREFIX.length));
      if (record) this.retryPolls.set(record.pollId, record);
      return;
    }
    if (key.startsWith(FORM_PREFIX)) {
      const record = parseFormProgress(value, key.slice(FORM_PREFIX.length));
      if (record) this.progresses.set(record.formID, record);
      return;
    }
    if (key.startsWith(MODEL_POLL_PREFIX)) {
      const record = parseModelPollRecord(value, key.slice(MODEL_POLL_PREFIX.length));
      if (record) this.modelPolls.set(record.pollId, record);
    }
  }

  private rebuildThreadOwners(): void {
    this.threadOwners.clear();
    const ordered = [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const record of ordered) {
      const key = threadKey(record.chatId, record.threadId);
      const existingID = this.threadOwners.get(key);
      if (!existingID) {
        this.threadOwners.set(key, record.sessionID);
        continue;
      }
      const existing = this.sessions.get(existingID);
      if (existing && existing.kind === "child" && record.kind !== "child") {
        this.threadOwners.set(key, record.sessionID);
      }
    }
  }

  private recomputeOwner(chatId: number, threadId: number): void {
    const key = threadKey(chatId, threadId);
    let owner: SessionRecord | undefined;
    for (const record of this.sessions.values()) {
      if (record.chatId !== chatId || record.threadId !== threadId) continue;
      if (!owner) {
        owner = record;
        continue;
      }
      const ownerIsChild = owner.kind === "child";
      const candidateIsOwnerKind = record.kind !== "child";
      if ((ownerIsChild && candidateIsOwnerKind) || (ownerIsChild === candidateIsOwnerKind && record.createdAt < owner.createdAt)) {
        owner = record;
      }
    }
    if (owner) this.threadOwners.set(key, owner.sessionID);
    else this.threadOwners.delete(key);
  }

  // -- offset ---------------------------------------------------------------

  getOffset(): number | undefined {
    return this.offset;
  }

  async setOffset(offset: number): Promise<void> {
    this.offset = offset;
    await this.storage.set(OFFSET_KEY, offset);
  }

  // -- sessions -------------------------------------------------------------

  getSession(sessionID: string): SessionRecord | undefined {
    return this.sessions.get(sessionID);
  }

  /** Topic owner (root/fork preferred); children share the root topic. */
  getByThread(chatId: number, threadId: number): SessionRecord | undefined {
    const ownerID = this.threadOwners.get(threadKey(chatId, threadId));
    if (ownerID) {
      const record = this.sessions.get(ownerID);
      if (record) return record;
    }
    let fallback: SessionRecord | undefined;
    for (const record of this.sessions.values()) {
      if (record.chatId !== chatId || record.threadId !== threadId) continue;
      if (record.kind !== "child") return record;
      if (!fallback || record.createdAt < fallback.createdAt) fallback = record;
    }
    return fallback;
  }

  async moveTopic(owner: SessionRecord, threadId: number, updatedAt: number): Promise<void> {
    if (owner.turnOutput) owner.turnOutput.ids = [];
    const records = [owner, ...this.findChildren(owner.sessionID).filter(r => r.chatId === owner.chatId && r.threadId === owner.threadId)];
    // Keep references held by the current event in sync before any further sends.
    for (const record of records) Object.assign(record, { threadId, updatedAt });
    this.rebuildThreadOwners();
    const persist = (record: SessionRecord) => this.storage.set(SESSION_PREFIX + record.sessionID, clone(record) as unknown as StoredJson);
    const results = await Promise.allSettled(records.map(persist));
    for (const [i, result] of results.entries()) {
      if (result.status === "rejected") await persist(records[i]!);
    }
  }

  async saveSession(record: SessionRecord): Promise<void> {
    const previous = this.sessions.get(record.sessionID);
    const copy = clone(record);
    this.sessions.set(copy.sessionID, copy);
    await this.storage.set(SESSION_PREFIX + copy.sessionID, copy as unknown as StoredJson);
    if (previous) this.recomputeOwner(previous.chatId, previous.threadId);
    this.recomputeOwner(copy.chatId, copy.threadId);
  }

  async deleteSession(sessionID: string): Promise<void> {
    const record = this.sessions.get(sessionID);
    if (!record) return;
    this.sessions.delete(sessionID);
    await this.storage.remove(SESSION_PREFIX + sessionID);
    this.recomputeOwner(record.chatId, record.threadId);
  }

  listSessions(): SessionRecord[] {
    return [...this.sessions.values()];
  }

  findChildren(rootSessionID: string): SessionRecord[] {
    const children: SessionRecord[] = [];
    for (const record of this.sessions.values()) {
      if (record.rootSessionID === rootSessionID && record.sessionID !== rootSessionID) children.push(record);
    }
    return children;
  }

  /** The root/fork record owning the topic for any tracked session. */
  getTopicOwner(sessionID: string): SessionRecord | undefined {
    const record = this.sessions.get(sessionID);
    if (!record) return undefined;
    if (record.kind !== "child") return record;
    return this.sessions.get(record.rootSessionID) ?? record;
  }

  // -- form polls -----------------------------------------------------------

  async saveFormPoll(record: FormPollRecord): Promise<void> {
    const copy = clone(record);
    this.polls.set(copy.pollId, copy);
    await this.storage.set(POLL_PREFIX + copy.pollId, copy as unknown as StoredJson);
  }

  getFormPoll(pollId: string): FormPollRecord | undefined {
    return this.polls.get(pollId);
  }

  async deleteFormPoll(pollId: string): Promise<void> {
    if (!this.polls.has(pollId)) return;
    this.polls.delete(pollId);
    await this.storage.remove(POLL_PREFIX + pollId);
  }

  listFormPolls(): FormPollRecord[] {
    return [...this.polls.values()];
  }

  listFormPollsByForm(formID: string): FormPollRecord[] {
    return [...this.polls.values()].filter((record) => record.formID === formID && record.closed !== true);
  }

  listFormPollsBySession(sessionID: string): FormPollRecord[] {
    return [...this.polls.values()].filter((record) => record.sessionID === sessionID);
  }

  // -- retry polls ----------------------------------------------------------

  async saveRetryPoll(record: RetryPollRecord): Promise<void> {
    const copy = clone(record);
    this.retryPolls.set(copy.pollId, copy);
    await this.storage.set(RETRY_PREFIX + copy.pollId, copy as unknown as StoredJson);
  }

  getRetryPoll(pollId: string): RetryPollRecord | undefined {
    return this.retryPolls.get(pollId);
  }

  async deleteRetryPoll(pollId: string): Promise<void> {
    if (!this.retryPolls.has(pollId)) return;
    this.retryPolls.delete(pollId);
    await this.storage.remove(RETRY_PREFIX + pollId);
  }

  listRetryPolls(): RetryPollRecord[] {
    return [...this.retryPolls.values()];
  }

  listActiveRetryPolls(rootSessionID?: string): RetryPollRecord[] {
    return [...this.retryPolls.values()].filter(
      (record) => record.resolved !== true && (rootSessionID === undefined || record.rootSessionID === rootSessionID),
    );
  }

  // -- form progress --------------------------------------------------------

  async saveFormProgress(record: FormProgressRecord): Promise<void> {
    const copy = clone(record);
    this.progresses.set(copy.formID, copy);
    await this.storage.set(FORM_PREFIX + copy.formID, copy as unknown as StoredJson);
  }

  getFormProgress(formID: string): FormProgressRecord | undefined {
    return this.progresses.get(formID);
  }

  async deleteFormProgress(formID: string): Promise<void> {
    if (!this.progresses.has(formID)) return;
    this.progresses.delete(formID);
    await this.storage.remove(FORM_PREFIX + formID);
  }

  listFormProgress(): FormProgressRecord[] {
    return [...this.progresses.values()];
  }

  // -- recent models --------------------------------------------------------

  getRecentModels(): RecentModelRecord[] {
    return this.recentModels.map((record) => ({ ...record }));
  }

  /** Move `model` to the front of the recent list (deduped by provider/id, capped). */
  async addRecentModel(model: ModelRef, name?: string, usedAt: number = Date.now()): Promise<void> {
    const key = modelKey(model);
    const existing = this.recentModels.find((item) => modelKey(item) === key);
    const resolvedName = name?.trim() || existing?.name;
    const record: RecentModelRecord = {
      id: model.id,
      providerID: model.providerID,
      ...(model.variant ? { variant: model.variant } : {}),
      ...(resolvedName ? { name: resolvedName } : {}),
      usedAt,
    };
    this.recentModels = [record, ...this.recentModels.filter((item) => modelKey(item) !== key)].slice(0, MAX_RECENT_MODELS);
    await this.storage.set(RECENT_MODELS_KEY, { models: clone(this.recentModels) } as unknown as StoredJson);
  }

  // -- model switch polls ---------------------------------------------------

  async saveModelPoll(record: ModelPollRecord): Promise<void> {
    const copy = clone(record);
    this.modelPolls.set(copy.pollId, copy);
    await this.storage.set(MODEL_POLL_PREFIX + copy.pollId, copy as unknown as StoredJson);
  }

  getModelPoll(pollId: string): ModelPollRecord | undefined {
    return this.modelPolls.get(pollId);
  }

  async deleteModelPoll(pollId: string): Promise<void> {
    if (!this.modelPolls.has(pollId)) return;
    this.modelPolls.delete(pollId);
    await this.storage.remove(MODEL_POLL_PREFIX + pollId);
  }

  listModelPolls(): ModelPollRecord[] {
    return [...this.modelPolls.values()];
  }

  listActiveModelPolls(rootSessionID?: string): ModelPollRecord[] {
    return [...this.modelPolls.values()].filter(
      (record) => record.resolved !== true && (rootSessionID === undefined || record.rootSessionID === rootSessionID),
    );
  }
}

// ---------------------------------------------------------------------------
// In-memory storage for tests (JSON-cloning like the real host storage)
// ---------------------------------------------------------------------------

export class MemoryStorage implements StorageLike {
  readonly data = new Map<string, unknown>();
  /** Set to false to share object references instead of JSON-cloning values. */
  cloneValues = true;

  constructor(initial?: Record<string, unknown> | Map<string, unknown>) {
    if (initial instanceof Map) {
      for (const [key, value] of initial) this.data.set(key, this.cloneValues ? clone(value) : value);
    } else if (initial) {
      for (const [key, value] of Object.entries(initial)) this.data.set(key, this.cloneValues ? clone(value) : value);
    }
  }

  async get(key: string): Promise<unknown> {
    if (!this.data.has(key)) return undefined;
    const value = this.data.get(key);
    return this.cloneValues ? clone(value) : value;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, this.cloneValues ? clone(value) : value);
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }

  async scan(options: { prefix: string; after?: string; limit?: number }): Promise<{
    entries: ReadonlyArray<{ key: string; value: unknown }>;
    next?: string;
  }> {
    const keys = [...this.data.keys()]
      .filter((key) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort();
    const limit = options.limit !== undefined && options.limit > 0 ? options.limit : keys.length;
    const selected = keys.slice(0, limit);
    const entries = selected.map((key) => {
      const value = this.data.get(key);
      return { key, value: this.cloneValues ? clone(value) : value };
    });
    if (keys.length > selected.length && selected.length > 0) {
      return { entries, next: selected[selected.length - 1]! };
    }
    return { entries };
  }
}
