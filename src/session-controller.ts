import { t } from "./i18n.ts";
import { buildTopicName, shortSessionID } from "./format.ts";
import { FormController } from "./forms.ts";
import { parseModelRef, sameModel } from "./models.ts";
import { describeError, TelegramApiError } from "./telegram.ts";
import type { ModelRef, OpenCodeEvent, SessionInfo, SessionRecord, SessionRecordKind } from "./types.ts";
import { asRecord, asString, isForkMarker } from "./event-payload.ts";
import type { GatewayServices } from "./gateway-services.ts";

interface TopicMeta {
  title?: string | undefined;
  agent?: string | undefined;
  directory?: string | undefined;
  model?: ModelRef | undefined;
}

const MAX_BUFFERED_EVENTS_PER_SESSION = 200;
const MAX_BUFFERED_SESSIONS = 500;
const MAX_PARENT_DEPTH = 6;

interface Services extends GatewayServices {
  forms: FormController;
  processEvent(event: OpenCodeEvent): Promise<void>;
  clearExecution(id: string): void;
  closeRetryPollsForSession(id: string): Promise<void>;
  closeModelPollsForSession(id: string): Promise<void>;
}

export class SessionController {
  private readonly bufferedEvents = new Map<string, OpenCodeEvent[]>();

  bufferedSessionIDs(): string[] {
    return [...this.bufferedEvents.keys()];
  }

  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  // -- session records / topics --------------------------------------------

  private async safeGetSession(sessionID: string): Promise<SessionInfo | undefined> {
    try {
      return await this.services.opencode.getSession(sessionID);
    } catch (error) {
      this.services.logger.debug("session.get.failed", { sessionID, error: describeError(error) });
      return undefined;
    }
  }

  private async ensureSessionRecordSafe(sessionID: string): Promise<SessionRecord | undefined> {
    try {
      return await this.ensureSessionRecord(sessionID);
    } catch (error) {
      this.services.logger.warn("session.ensure_failed", { sessionID, error: describeError(error) });
      return undefined;
    }
  }

  /**
   * Return the record for `sessionID`, creating a topic/child record from the
   * OpenCode session metadata (walking the parent chain) when it is missing.
   */
  async ensureSessionRecord(
    sessionID: string,
    depth = 0,
    seen: Set<string> = new Set(),
  ): Promise<SessionRecord | undefined> {
    const existing = this.services.store.getSession(sessionID);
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
        if (parent) await this.services.safeSend(parent.chatId, parent.threadId, t("topic.forked", record.topicName ?? record.title));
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

  async recordForEvent(sessionID: string, event: OpenCodeEvent): Promise<SessionRecord | undefined> {
    const existing = this.services.store.getSession(sessionID);
    if (existing) return existing;
    let record: SessionRecord | undefined;
    try {
      record = await this.ensureSessionRecord(sessionID);
    } catch (error) {
      this.services.logger.warn("session.ensure_failed", { sessionID, error: describeError(error) });
      record = undefined;
    }
    if (!record) this.bufferEvent(sessionID, event);
    return record;
  }

  private bufferEvent(sessionID: string, event: OpenCodeEvent): void {
    let list = this.bufferedEvents.get(sessionID);
    if (!list) {
      if (this.bufferedEvents.size >= MAX_BUFFERED_SESSIONS) {
        this.services.logger.warn("event.buffer_full", { sessionID });
        return;
      }
      list = [];
      this.bufferedEvents.set(sessionID, list);
    }
    if (list.length >= MAX_BUFFERED_EVENTS_PER_SESSION) list.shift();
    list.push(event);
    this.services.logger.debug("event.buffered", { sessionID, type: event.type, size: list.length });
  }

  async flushBuffered(sessionID: string): Promise<void> {
    const list = this.bufferedEvents.get(sessionID);
    if (!list || list.length === 0) {
      this.bufferedEvents.delete(sessionID);
      return;
    }
    this.bufferedEvents.delete(sessionID);
    this.services.logger.debug("event.buffer.flushing", { sessionID, count: list.length });
    for (const event of list) {
      try {
        await this.services.processEvent(event);
      } catch (error) {
        this.services.logger.error("event.buffer.failed", { sessionID, type: event.type, error: describeError(error) });
      }
    }
  }

  private async createTopicRecord(sessionID: string, kind: Extract<SessionRecordKind, "root" | "fork">, meta: TopicMeta): Promise<SessionRecord> {
    let name = buildTopicName(meta.title, sessionID, this.services.config.maxTopicNameLength);
    let topic: { message_thread_id: number };
    try {
      topic = await this.services.telegram.createForumTopic(this.services.config.chatId, name);
    } catch (error) {
      if (error instanceof TelegramApiError && error.errorCode === 400) {
        name = buildTopicName(undefined, sessionID, this.services.config.maxTopicNameLength);
        this.services.logger.warn("topic.create.retry_fallback", { sessionID, name, error: describeError(error) });
        topic = await this.services.telegram.createForumTopic(this.services.config.chatId, name);
      } else {
        throw error;
      }
    }
    const now = this.services.now();
    const record: SessionRecord = {
      sessionID,
      chatId: this.services.config.chatId,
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
    await this.services.store.saveSession(record);

    const lines = [
      kind === "fork" ? t("topic.fork") : t("topic.created"),
      meta.title || t("topic.session", shortSessionID(sessionID)),
    ];
    if (meta.directory) lines.push(t("common.directory", meta.directory));
    if (meta.agent) lines.push(t("common.agent", meta.agent));
    await this.services.safeSend(record.chatId, record.threadId, lines.join("\n"));
    this.services.logger.info("topic.created", { sessionID, kind, threadId: record.threadId, name });
    return record;
  }

  private async createChildRecord(sessionID: string, parent: SessionRecord, meta: TopicMeta): Promise<SessionRecord> {
    const owner = this.services.store.getTopicOwner(parent.sessionID) ?? parent;
    const now = this.services.now();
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
    await this.services.store.saveSession(record);
    this.services.logger.info("session.child.created", {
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
      record.updatedAt = this.services.now();
      await this.services.store.saveSession(record);
    }
  }

  async handleSessionCreated(event: OpenCodeEvent): Promise<void> {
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
        await this.services.store.addRecentModel(model, undefined, this.services.now());
      } catch (error) {
        this.services.logger.warn("model.recent_save_failed", { sessionID, error: describeError(error) });
      }
    }

    const existing = this.services.store.getSession(sessionID);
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
      if (parent) await this.services.safeSend(parent.chatId, parent.threadId, t("topic.forked", record.topicName ?? record.title));
    } else if (parent) {
      await this.createChildRecord(sessionID, parent, fullMeta);
    } else {
      await this.createTopicRecord(sessionID, "root", fullMeta);
    }
    await this.flushBuffered(sessionID);
  }

  async handleSessionForked(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const existing = this.services.store.getSession(sessionID);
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
    if (parent) await this.services.safeSend(parent.chatId, parent.threadId, t("topic.forked", record.topicName ?? record.title));
    await this.flushBuffered(sessionID);
  }

  async handleSessionDeleted(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    this.services.clearExecution(sessionID);
    this.bufferedEvents.delete(sessionID);
    const record = this.services.store.getSession(sessionID);
    if (!record) return;
    try {
      await this.services.forms.forgetSession(sessionID);
    } catch (error) {
      this.services.logger.warn("session.forget_forms_failed", { sessionID, error: describeError(error) });
    }
    await this.services.closeRetryPollsForSession(sessionID);
    await this.services.closeModelPollsForSession(sessionID);
    await this.services.store.deleteSession(sessionID);
    this.services.logger.info("session.deleted", { sessionID });
  }

  async handleSessionRenamed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID || typeof data.title !== "string") return;
    const title = data.title;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    record.title = title;
    record.updatedAt = this.services.now();
    if (record.kind !== "child") {
      const name = buildTopicName(title, record.sessionID, this.services.config.maxTopicNameLength);
      if (name !== record.topicName) {
        try {
          await this.services.telegram.editForumTopic(record.chatId, record.threadId, name);
          record.topicName = name;
        } catch (error) {
          this.services.logger.warn("topic.rename.failed", { sessionID, threadId: record.threadId, error: describeError(error) });
        }
      }
    }
    await this.services.store.saveSession(record);
  }

  async handleAgentSelected(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const agent = asString(data.agent);
    if (!sessionID || !agent) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    if (record.agent !== agent) {
      record.agent = agent;
      record.updatedAt = this.services.now();
      await this.services.store.saveSession(record);
    }
  }

  async handleSessionModelSelected(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const model = parseModelRef(data.model);
    if (!model) return;
    try {
      await this.services.store.addRecentModel(model, undefined, this.services.now());
    } catch (error) {
      this.services.logger.warn("model.recent_save_failed", { sessionID, error: describeError(error) });
    }
    if (!sessionID) return;
    const record = await this.recordForEvent(sessionID, event);
    if (!record) return;
    if (!sameModel(record.model, model)) {
      record.model = model;
      record.updatedAt = this.services.now();
      await this.services.store.saveSession(record);
    }
  }
}
