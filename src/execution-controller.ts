import { t } from "./i18n.ts";
import { parseModelRef } from "./models.ts";
import {
  createExecutionStats,
  formatDuration,
  formatChildText,
  formatCompletion,
  formatFileActivity,
  foldedText,
  recordEdit,
  recordRead,
  formatFailure,
  formatInterrupted,
  formatUserMessage,
  hasActivity,
  truncateText,
} from "./format.ts";
import { describeError } from "./telegram.ts";
import type { OpenCodeEvent, SessionRecord, ShellInfo } from "./types.ts";
import { asRecord, asString, asNumber, isReadToolName } from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";
import type { RetryController } from "./retry-controller.ts";
import type { ModelController } from "./model-controller.ts";
import { labelFor, type ExecutionState } from "./execution-state.ts";
import { ToolController } from "./tool-controller.ts";
import { toolRule } from "./tool-settings.ts";

interface Services extends GatewayServices {
  turns: import("./turn-output.ts").TurnOutput;
  sendUserMirror: GatewayServices["safeSend"];
  settings(): GlobalBotSettings;
  enqueue(task: () => Promise<void>): Promise<void>;
  safeSendRich(chatId: number, threadId: number, markdown: string): Promise<void>;
  observeTool(name: string): void;
  safeSendShell(chatId: number, threadId: number, text: string, shell: ShellInfo, name?: string): Promise<void>;
  recordForEvent(id: string, event: OpenCodeEvent): Promise<SessionRecord | undefined>;
  closeRetryPollsForExecution(id: string): Promise<void>;
  sendRetryPoll: RetryController["sendRetryPoll"];
  withModel: ModelController["withModel"];
}

export class ExecutionController {
  private readonly executions = new Map<string, ExecutionState>();
  private readonly compactionStartedAt = new Map<string, number>();

  getExecution(id: string): ExecutionState | undefined {
    return this.executions.get(id);
  }

  shutdown(): void {
    for (const exec of this.executions.values()) {
      if (exec.flushTimer !== undefined) clearTimeout(exec.flushTimer);
      exec.flushTimer = undefined;
    }
    this.executions.clear();
  }

  hasPendingFlushTimers(): boolean {
    for (const exec of this.executions.values()) {
      if (exec.flushTimer !== undefined) return true;
    }
    return false;
  }

  private readonly services: Services;

  readonly tools: ToolController;

  constructor(services: Services) {
    this.services = services;
    this.tools = new ToolController({
      ...services,
      getExecution: (id) => this.getExecution(id),
      executionFor: (id) => this.executionFor(id),
    });
  }

  async handleTextEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const text = typeof data.text === "string" ? data.text : undefined;
    if (!sessionID || text === undefined || !text.trim()) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    this.executionFor(sessionID, event.created);
    await this.tools.flushExecutionToolsFor(sessionID);
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const output = record.kind === "child" ? formatChildText(record.agent, text) : text;
    if (this.services.config.richMessages) {
      await this.services.safeSendRich(owner.chatId, owner.threadId, output);
    } else {
      await this.services.safeSend(owner.chatId, owner.threadId, output);
    }
  }

  async beginPrompt(sessionID: string, submittedAt: number, promptID?: string): Promise<void> {
    await this.tools.flushExecutionToolsFor(sessionID);
    this.clearExecution(sessionID);
    await this.services.turns.begin(sessionID, promptID);
    const round = this.executionFor(sessionID, submittedAt);
    round.fromPrompt = true;
    round.awaitingToken = true;
  }

  async handleInboxEnqueued(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    if (record.kind === "child") return;
    const item = asRecord(data.item);
    if (item.type !== "user") return;
    const payload = asRecord(item.payload);
    const text = asString(payload.text);
    if (!text || !text.trim()) return;

    // Remember the latest user prompt on the topic owner so `/edit` still works
    // when the context no longer exposes the user message (e.g. after compaction).
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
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
      owner.updatedAt = this.services.now();
      try {
        await this.services.store.saveSession(owner);
      } catch (error) {
        this.services.logger.warn("inbox.track_save_failed", { sessionID, error: describeError(error) });
      }
    }

    const metadata = asRecord(payload.metadata);
    const source = asString(metadata.source);
    if (source === "telegram" || source === "telegram-retry") {
      if (inboxID) await this.services.turns.begin(sessionID, inboxID);
      return;
    }
    await this.beginPrompt(sessionID, event.created ?? this.services.now(), inboxID);
    await this.services.sendUserMirror(owner.chatId, owner.threadId, formatUserMessage(text));
  }

  private executionFor(sessionID: string, startedAt?: number): ExecutionState {
    let exec = this.executions.get(sessionID);
    if (!exec) {
      const start = startedAt ?? this.services.now();
      exec = {
        sessionID,
        startedAt: start,
        stepIDs: new Set(),
        stepStarts: new Map(),
        awaitingToken: false,
        stats: createExecutionStats(start),
        batch: [],
        files: [],
        tools: new Map(),
      };
      this.executions.set(sessionID, exec);
    }
    return exec;
  }

  clearExecution(sessionID: string): void {
    const exec = this.executions.get(sessionID);
    if (!exec) return;
    if (exec.flushTimer !== undefined) {
      clearTimeout(exec.flushTimer);
      exec.flushTimer = undefined;
    }
    this.executions.delete(sessionID);
  }

  // -- execution lifecycle --------------------------------------------------

  async handleExecutionStarted(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    await this.services.closeRetryPollsForExecution(sessionID);
    // Resumed executions can emit another start within the same prompt.
    const round = this.executionFor(sessionID, event.created);
    if (record.kind !== "child" && round.stats.firstTokenMs === undefined) round.awaitingToken = true;
    if (!round.fromPrompt && event.created !== undefined && event.created < round.startedAt) {
      round.stats.startedAt = round.startedAt = event.created;
    }
    this.services.logger.debug("execution.started", { sessionID });
  }

  async handleDelta(id: string | undefined, event: OpenCodeEvent): Promise<void> {
    const round = id ? this.getExecution(id) : undefined;
    const ended = event.type.endsWith(".ended");
    // A final reply after tool work is too late to approximate the first token.
    if (ended && (event.created === undefined || round?.stats.toolCalls || round?.tools.size)) return;
    if (id && round?.awaitingToken && asString(asRecord(event.data)[ended ? "text" : "delta"])?.trim()) {
      const owner = this.services.store.getTopicOwner(id) ?? this.services.store.getSession(id);
      if (!owner) return;
      const elapsed = (event.created ?? this.services.now()) - round.startedAt;
      if (elapsed < 0) return;
      round.awaitingToken = false;
      round.stats.firstTokenMs = elapsed;
      round.stats.firstTokenUpperBound = ended;
      const model = round.model ?? this.services.store.getSession(id)?.model;
      await this.services.safeSend(owner.chatId, owner.threadId, this.services.withModel(t("stats.firstToken", ended ? "≤ " : "", formatDuration(elapsed)), model));
    }
  }

  async handleStepStarted(id: string | undefined, event: OpenCodeEvent): Promise<void> {
    const record = id && await this.services.recordForEvent(id, event);
    if (id && record) {
      const data = asRecord(event.data);
      const started = asNumber(data.started) ?? event.created;
      const exec = this.executionFor(id, started);
      if (record.kind !== "child" && exec.stats.firstTokenMs === undefined) exec.awaitingToken = true;
      if (started !== undefined) exec.stepStarts.set(asString(data.assistantMessageID) ?? "", started);
      const model = parseModelRef(data.model);
      if (model) exec.model = model;
    }
  }

  async handleStepEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const tokens = asRecord(data.tokens);
    const output = asNumber(tokens.output);
    if (output === undefined) return;
    if (!this.executions.has(sessionID) && !await this.services.recordForEvent(sessionID, event)) return;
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
    const reasoning = asNumber(tokens.reasoning);
    if (reasoning !== undefined) {
      exec.stats.reasoningReported = true;
      exec.stats.reasoningTokens += Math.max(0, reasoning);
    }
    exec.stats.outputTokens += Math.max(0, output);
  }

  private async sendFileActivity(record: SessionRecord, exec?: ExecutionState): Promise<void> {
    if (!exec?.files.length) return;
    const stats = createExecutionStats();
    let silent = true;
    for (const { name, paths } of exec.files) {
      const rule = toolRule(this.services.settings(), name);
      if (!rule.send || !paths.length) continue;
      silent &&= rule.silent;
      if (isReadToolName(name)) recordRead(stats, paths);
      else recordEdit(stats, paths);
    }
    const activity = formatFileActivity(stats, labelFor(record));
    if (!activity) return;
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, activity.text, {
      silent,
      entities: activity.entities,
    });
  }

  async handleExecutionSucceeded(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    await this.services.closeRetryPollsForExecution(sessionID);
    const exec = this.executions.get(sessionID);
    if (exec) await this.tools.flushExecutionTools(exec);
    const stats = exec?.stats ?? createExecutionStats();
    this.clearExecution(sessionID);
    const endedAt = asNumber(event.created) ?? this.services.now();
    const durationMs = stats.startedAt !== undefined ? Math.max(0, endedAt - stats.startedAt) : undefined;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const summary = formatCompletion(stats, durationMs, labelFor(record), this.services.settings().showTps);
    await this.sendFileActivity(record, exec);
    await this.services.safeSend(owner.chatId, owner.threadId, this.services.withModel(summary, exec?.model ?? record.model));
  }

  async handleSessionIdle(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    // `session.idle` is a fallback completion signal only when the execution
    // lifecycle's succeeded event was missed; clearing the state prevents duplicates.
    if (!sessionID || !this.executions.has(sessionID)) return;
    await this.handleExecutionSucceeded(event);
  }

  async handleCompactionStarted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const started = asNumber(event.created) ?? this.services.now();
    if (this.compactionStartedAt.get(sessionID) === started) return;
    this.compactionStartedAt.set(sessionID, started);
    if (data.reason !== "auto") return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, t("compact.auto"));
  }

  async handleCompactionEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const startedAt = this.compactionStartedAt.get(sessionID);
    this.compactionStartedAt.delete(sessionID);
    const endedAt = asNumber(event.created) ?? this.services.now();
    const duration = startedAt !== undefined && endedAt >= startedAt ? ` · ${formatDuration(endedAt - startedAt)}` : "";
    const tokens = asRecord(data.tokens);
    const tokenCount = asNumber(tokens.output);
    const lines = [t("compact.done", duration)];
    if (tokenCount !== undefined && tokenCount > 0) lines.push(t("compact.output", tokenCount));
    const reasoning = asNumber(tokens.reasoning);
    if (reasoning !== undefined) lines.push(t("stats.reasoning", reasoning));
    const text = asString(data.text)?.trim();
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    if (text) {
      const summary = foldedText(`${lines.join("\n")}\n${t("compact.summary", "")}`, text);
      await this.services.safeSend(owner.chatId, owner.threadId, summary.text, { entities: summary.entities });
      return;
    }
    await this.services.safeSend(owner.chatId, owner.threadId, lines.join("\n"));
  }

  async handleCompactionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    this.compactionStartedAt.delete(sessionID);
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const message = asString(asRecord(data.error).message) ?? t("common.unknownError");
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, t("compact.failed", truncateText(message, 500)));
  }

  async handleExecutionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executions.get(sessionID);
    if (exec) await this.tools.flushExecutionTools(exec);
    const stats = exec?.stats ?? createExecutionStats();
    this.clearExecution(sessionID);

    const errorRaw = asRecord(data.error);
    const error = {
      type: asString(errorRaw.type),
      message: asString(errorRaw.message),
      status: asNumber(errorRaw.status),
    };
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const summary = formatFailure(stats, error, labelFor(record));
    await this.sendFileActivity(record, exec);
    await this.services.safeSend(owner.chatId, owner.threadId, this.services.withModel(summary, exec?.model ?? record.model));
    await this.services.sendRetryPoll(owner, sessionID, error);
  }

  async handleExecutionInterrupted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executions.get(sessionID);
    if (!exec) return;
    await this.tools.flushExecutionTools(exec);
    const stats = exec.stats;
    this.clearExecution(sessionID);
    if (!hasActivity(stats)) return;
    await this.sendFileActivity(record, exec);
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(
      owner.chatId,
      owner.threadId,
      this.services.withModel(formatInterrupted(stats, asString(data.reason), labelFor(record)), exec.model ?? record.model),
    );
  }
}
