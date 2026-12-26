import { t } from "./i18n.ts";
import {
  extractEditPaths,
  extractReadPaths,
  formatShellEnded,
  formatShellStarted,
  formatToolBatch,
  recordEdit,
  recordRead,
  truncateText,
} from "./format.ts";
import type { OpenCodeEvent, SessionRecord, ShellInfo } from "./types.ts";
import {
  asRecord,
  asString,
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
import { labelFor, type ExecutionState } from "./execution-state.ts";

interface Services extends GatewayServices {
  settings(): GlobalBotSettings;
  enqueue(task: () => Promise<void>): Promise<void>;
  safeSendShell(chatId: number, threadId: number, text: string, shell: ShellInfo): Promise<void>;
  recordForEvent(id: string, event: OpenCodeEvent): Promise<SessionRecord | undefined>;
  getExecution(id: string): ExecutionState | undefined;
  executionFor(id: string): ExecutionState;
}

export class ToolController {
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
    const text = formatShellStarted(shell, labelFor(record));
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
    const text = formatShellEnded(shell, parseShellOutput(data.output), labelFor(record));
    if (!text) return;
    const owner = this.services.store.getTopicOwner(sessionID) ?? record;
    await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
  }

  // -- assistant text / inbox mirroring -------------------------------------
  // -- tool activity --------------------------------------------------------

  private scheduleToolFlush(exec: ExecutionState): void {
    if (exec.flushTimer !== undefined) return;
    const sessionID = exec.sessionID;
    const timer = setTimeout(() => {
      exec.flushTimer = undefined;
      void this.services.enqueue(async () => {
        const current = this.services.getExecution(sessionID);
        if (current !== exec) return;
        await this.flushExecutionTools(exec);
      });
    }, Math.max(0, this.services.config.toolFlushDelayMs));
    const maybeUnref = timer as unknown as { unref?: () => void };
    maybeUnref.unref?.();
    exec.flushTimer = timer;
  }

  async flushExecutionTools(exec: ExecutionState): Promise<void> {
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

  async flushExecutionToolsFor(sessionID: string): Promise<void> {
    const exec = this.services.getExecution(sessionID);
    if (exec) await this.flushExecutionTools(exec);
  }

  async handleToolInputStarted(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const sessionID = asString(data.sessionID);
    const assistantMessageID = asString(data.assistantMessageID);
    const id = asString(data.id);
    if (!sessionID || !assistantMessageID || !id) return;
    const record = await this.services.recordForEvent(sessionID, event);
    if (!record) return;
    const exec = this.services.executionFor(sessionID);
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
    const exec = this.services.executionFor(sessionID);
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
    const exec = this.services.executionFor(sessionID);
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
      const text = formatShellStarted(shell, labelFor(record));
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
    } else if (tool.name && isNetworkToolName(tool.name)) {
      const input = tool.input ?? tool.parsedInput ?? {};
      const target = asString(input.url) ?? asString(input.href) ?? asString(input.query) ?? asString(input.q) ?? asString(input.prompt);
      const lines = [t("web.start", tool.name)];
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
    const exec = this.services.executionFor(sessionID);
    const key = toolKey(assistantMessageID, id);
    const tool = exec.tools.get(key);
    exec.tools.delete(key);
    const name = tool?.name;
    if (!name) return;
    exec.stats.toolCalls += 1;
    const input = tool?.input ?? tool?.parsedInput;
    const label = labelFor(record);
    const metadata = asRecord(data.metadata);

    if (this.services.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 0 };
      const content = Array.isArray(data.content) ? data.content.map((part) => asString(asRecord(part).text) ?? "").join("\n") : asString(data.content);
      const text = formatShellEnded(shell, content ? { output: content } : undefined, labelFor(record));
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const output = truncateText(toolOutputText(data.content), 1400);
      const lines = [t("web.done", name)];
      if (output) lines.push(t("web.result", output));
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
    const exec = this.services.executionFor(sessionID);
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
    const label = labelFor(record);
    const message = asString(error.message) ?? t("common.unknownError");
    if (this.services.config.shellNotifications && /^(?:shell|bash|powershell|cmd)$/i.test(name)) {
      const shell: ShellInfo = { id, command: asString(input?.command) ?? asString(input?.cmd) ?? "", status: "exited", exit: 1 };
      const text = formatShellEnded(shell, { output: message }, label);
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      if (text) await this.services.safeSendShell(owner.chatId, owner.threadId, text, shell);
      return;
    }
    if (isNetworkToolName(name)) {
      const message = asString(error.message) ?? t("web.error");
      const owner = this.services.store.getTopicOwner(sessionID) ?? record;
      await this.services.safeSend(owner.chatId, owner.threadId, t("web.failed", name, truncateText(message, 1000)), { silent: this.services.settings().silentToolNotifications });
      return;
    }
    if (!isReadToolName(name) && !isEditToolName(name)) return;
    exec.batch.push({ kind: "failure", tool: name, paths, message, ...(label ? { label } : {}) });
    this.scheduleToolFlush(exec);
  }

}
