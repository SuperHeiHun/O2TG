import {
  createExecutionStats,
  extractEditPaths,
  extractReadPaths,
  formatDuration,
  formatChildText,
  formatCompletion,
  formatFailure,
  formatInterrupted,
  formatShellEnded,
  formatShellStarted,
  formatToolBatch,
  formatUserMessage,
  hasActivity,
  recordEdit,
  recordRead,
  truncateText,
  type ExecutionStats,
  type ToolBatchEntry,
} from "./format.ts";
import { describeError } from "./telegram.ts";
import type { ModelRef, OpenCodeEvent, SessionRecord, ShellInfo } from "./types.ts";
import {
  asRecord,
  asString,
  asNumber,
  tryParseJsonObject,
  isEditToolName,
  isReadToolName,
  isNetworkToolName,
  toolOutputText,
  isAbortedToolError,
  toolKey,
  parseShellInfo,
  parseShellOutput,
} from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";
import type { RetryController } from "./retry-controller.ts";
import type { ModelController } from "./model-controller.ts";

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


interface Services extends GatewayServices {
  settings(): GlobalBotSettings;
  enqueue(task: () => Promise<void>): Promise<void>;
  safeSendRich(chatId: number, threadId: number, markdown: string): Promise<void>;
  safeSendShell(chatId: number, threadId: number, text: string, shell: ShellInfo): Promise<void>;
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

  constructor(services: Services) {
    this.services = services;
  }

  // -- shell notifications --------------------------------------------------

  async handleShellStarted(event: OpenCodeEvent): Promise<void> {
    if (!this.services.config.shellNotifications) return;
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const shell = parseShellInfo(data.shell);
    if (!sessionID || !shell) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const text = formatShellStarted(shell, this.labelFor(record));
    if (!text) return;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
  }

  async handleShellEnded(event: OpenCodeEvent): Promise<void> {
    if (!this.services.config.shellNotifications) return;
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const shell = parseShellInfo(data.shell);
    if (!sessionID || !shell) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const text = formatShellEnded(shell, parseShellOutput(data.output), this.labelFor(record));
    if (!text) return;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
  }

  // -- assistant text / inbox mirroring -------------------------------------

  async handleTextEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const text = typeof data.text === "string" ? data.text : undefined;
    if (!sessionID || text === undefined || !text.trim()) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    this.executionFor(sessionID, event.created);
    await this.flushExecutionToolsFor(sessionID);
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const output = record.kind === "child" ? formatChildText(record.agent, text) : text;
    if (this.services.config.richMessages) {
      await this.services.safeSendRich(owner.chatId, owner.threadId, output);
    } else {
      await this.services.safeSend(owner.chatId, owner.threadId, output);
    }
  }

  async beginPrompt(sessionID: string, submittedAt: number): Promise<void> {
    await this.flushExecutionToolsFor(sessionID);
    this.clearExecution(sessionID);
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
    if (source === "telegram" || source === "telegram-retry") return;
    await this.beginPrompt(sessionID, event.created ?? this.services.now());
    await this.services.safeSend(owner.chatId, owner.threadId, formatUserMessage(text));
  }

  // -- tool activity --------------------------------------------------------

  executionFor(sessionID: string, startedAt?: number): ExecutionState {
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

  private scheduleToolFlush(exec: ExecutionState): void {
    if (exec.flushTimer !== undefined) return;
    const sessionID = exec.sessionID;
    const timer = setTimeout(() => {
      exec.flushTimer = undefined;
      void this.services.enqueue(async () => {
        const current = this.executions.get(sessionID);
        if (current !== exec) return;
        await this.flushExecutionTools(exec);
      });
    }, Math.max(0, this.services.config.toolFlushDelayMs));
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
    const record = this.services.store.getSession(exec.sessionID);
    if (!record) return;
    const owner = this.services.store.getTopicOwner(exec.sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, text, { silent: this.services.settings().silentToolNotifications });
  }

  private async flushExecutionToolsFor(sessionID: string): Promise<void> {
    const exec = this.executions.get(sessionID);
    if (exec) await this.flushExecutionTools(exec);
  }

  private labelFor(record: SessionRecord): string | undefined {
    return record.kind === "child" ? record.agent || "subagent" : undefined;
  }

  async handleToolInputStarted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    const name = asString(data.name);
    if (name) tool.name = name;
    exec.tools.set(key, tool);
  }

  async handleToolInputEnded(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    const parsed = tryParseJsonObject(asString(data.text));
    if (parsed && !tool.input) tool.parsedInput = parsed;
    exec.tools.set(key, tool);
  }

  async handleToolCalled(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key) ?? {};
    if (data.input && typeof data.input === "object" && !Array.isArray(data.input)) {
      tool.input = data.input as Record<string, unknown>;
    }
    exec.tools.set(key, tool);
    if (this.services.config.shellNotifications && tool.name && /^(?:shell|bash|powershell|cmd)$/i.test(tool.name)) {
      const input = tool.input ?? tool.parsedInput ?? {};
      const shell: ShellInfo = {
        id,
        command: asString(input.command) ?? asString(input.cmd) ?? "",
        cwd: asString(input.cwd) ?? asString(input.workdir),
        status: "running",
      };
      const text = formatShellStarted(shell, this.labelFor(record));
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
    } else if (tool.name && isNetworkToolName(tool.name)) {
      const input = tool.input ?? tool.parsedInput ?? {};
      const target = asString(input.url) ?? asString(input.href) ?? asString(input.query) ?? asString(input.q) ?? asString(input.prompt);
      const lines = [`🌐 网络工具开始 · ${tool.name}`];
      if (target) lines.push(truncateText(target, 1000));
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      await this.services.safeSend(owner.chatId, owner.threadId, lines.join("\n"), { silent: this.services.settings().silentToolNotifications });
    }
  }

  async handleToolSuccess(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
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

    if (this.services.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 0 };
      const content = Array.isArray(data.content) ? data.content.map((part) => asString(asRecord(part).text) ?? "").join("\n") : asString(data.content);
      const text = formatShellEnded(shell, content ? { output: content } : undefined, this.labelFor(record));
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const output = truncateText(toolOutputText(data.content), 1400);
      const lines = [`🌐 网络工具完成 · ${name}`];
      if (output) lines.push(`结果:\n${output}`);
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      await this.services.safeSend(owner.chatId, owner.threadId, lines.join("\n"), { silent: this.services.settings().silentToolNotifications });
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

  async handleToolFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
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
    if (this.services.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 1 };
      const text = formatShellEnded(shell, { output: message }, label);
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const message = asString(error.message) ?? "网络工具调用失败";
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      await this.services.safeSend(owner.chatId, owner.threadId, `⚠️ 网络工具失败 · ${name}\n${truncateText(message, 1000)}`, { silent: this.services.settings().silentToolNotifications });
      return;
    }
    if (!isReadToolName(name) && !isEditToolName(name)) return;
    exec.batch.push({ kind: "failure", tool: name, paths, message, ...(label ? { label } : {}) });
    this.scheduleToolFlush(exec);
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
    if (!round.fromPrompt && event.created !== undefined && event.created < round.startedAt) {
      round.stats.startedAt = round.startedAt = event.created;
    }
    this.services.logger.debug("execution.started", { sessionID });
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
    exec.stats.reasoningTokens += Math.max(0, asNumber(tokens.reasoning) ?? 0);
    exec.stats.outputTokens += Math.max(0, output);
  }

  private async sendEditedFiles(record: SessionRecord, stats: ExecutionStats): Promise<void> {
    if (!stats.editedFiles.size) return;
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    const label = this.labelFor(record);
    const header = `📝 本轮修改文件 · ${stats.editedFiles.size} 个${label ? ` · 子代理 ${label}` : ""}\n`;
    const files = [...stats.editedFiles].map(([path, count]) => count > 1 ? `${path} ×${count}` : path).join("\n");
    await this.services.safeSend(owner.chatId, owner.threadId, header + files, {
      silent: this.services.settings().silentToolNotifications,
      entities: [{ type: "expandable_blockquote", offset: header.length, length: files.length }],
    });
  }

  async handleExecutionSucceeded(event: OpenCodeEvent): Promise<void> {
    const sessionID = asString(asRecord(event.data).sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    await this.services.closeRetryPollsForExecution(sessionID);
    const exec = this.executions.get(sessionID);
    if (exec) await this.flushExecutionTools(exec);
    const stats = exec?.stats ?? createExecutionStats();
    this.clearExecution(sessionID);
    const endedAt = asNumber(event.created) ?? this.services.now();
    const durationMs = stats.startedAt !== undefined ? Math.max(0, endedAt - stats.startedAt) : undefined;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const summary = formatCompletion(stats, durationMs, this.labelFor(record), this.services.settings().showTps);
    await this.sendEditedFiles(record, stats);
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
    const sessionID = asString(asRecord(event.data).sessionID);
    if (sessionID) this.compactionStartedAt.set(sessionID, asNumber(event.created) ?? this.services.now());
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
    const lines = [`🗜️ 会话压缩完成${duration}`];
    if (tokenCount !== undefined && tokenCount > 0) lines.push(`压缩输出: ${tokenCount} tokens`);
    const text = asString(data.text)?.trim();
    if (text) lines.push(`摘要:\n${truncateText(text, 1800)}`);
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, lines.join("\n"));
  }

  async handleCompactionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    this.compactionStartedAt.delete(sessionID);
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const message = asString(asRecord(data.error).message) ?? "未知错误";
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(owner.chatId, owner.threadId, `⚠️ 会话压缩失败：${truncateText(message, 500)}`);
  }

  async handleExecutionFailed(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    if (!sessionID) return;
    const record = await this.services.recordForEvent(sessionID, event);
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
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    const summary = formatFailure(stats, error, this.labelFor(record));
    await this.sendEditedFiles(record, stats);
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
    await this.flushExecutionTools(exec);
    const stats = exec.stats;
    this.clearExecution(sessionID);
    if (!hasActivity(stats)) return;
    await this.sendEditedFiles(record, stats);
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSend(
      owner.chatId,
      owner.threadId,
      this.services.withModel(formatInterrupted(stats, asString(data.reason), this.labelFor(record)), exec.model ?? record.model),
    );
  }
}
