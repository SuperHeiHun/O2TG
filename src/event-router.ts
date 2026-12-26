import type { FormController, FormRoute } from "./forms.ts";
import { describeError } from "./telegram.ts";
import type { FormAnswer, FormInfo, OpenCodeEvent, SessionRecord } from "./types.ts";
import { asRecord, asString, parseFormInfo, eventSessionID } from "./event-payload.ts";
import type { GatewayServices } from "./gateway-services.ts";
import type { SessionController } from "./session-controller.ts";
import type { ExecutionController } from "./execution-controller.ts";
import type { PermissionController } from "./permission-controller.ts";

interface Services extends GatewayServices {
  permissions: PermissionController;
  forms: FormController;
  sessions: SessionController;
  execution: ExecutionController;
}

export class EventRouter {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  // -- OpenCode events ------------------------------------------------------

  async processEvent(event: OpenCodeEvent): Promise<void> {
    const type = asString(event?.type);
    if (!type) return;
    this.services.logger.debug("event.received", { type, sessionID: eventSessionID(event) });
    const id = asString(asRecord(event.data).sessionID);
    const round = id ? this.services.execution.getExecution(id) : undefined;
    if (round && event.created !== undefined && event.created < round.startedAt &&
        /^session\.(execution\.|step\.|tool\.|text\.|reasoning\.|idle$)/.test(type) && round.fromPrompt) return;
    switch (type) {
      case "server.connected":
        await this.hydrate();
        return;
      case "session.created":
        await this.services.sessions.handleSessionCreated(event);
        return;
      case "session.forked":
        await this.services.sessions.handleSessionForked(event);
        return;
      case "session.deleted":
        if (id) await this.services.permissions.close(id);
        await this.services.sessions.handleSessionDeleted(event);
        return;
      case "session.renamed":
        await this.services.sessions.handleSessionRenamed(event);
        return;
      case "session.agent.selected":
        await this.services.sessions.handleAgentSelected(event);
        return;
      case "session.model.selected":
        await this.services.sessions.handleSessionModelSelected(event);
        return;
      case "session.shell.started":
        await this.services.execution.tools.handleShellStarted(event);
        return;
      case "session.shell.ended":
        await this.services.execution.tools.handleShellEnded(event);
        return;
      case "session.text.ended":
        await this.services.execution.handleDelta(id, event);
        await this.services.execution.handleTextEnded(event);
        return;
      case "session.reasoning.ended":
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.tool.input.delta":
        await this.services.execution.handleDelta(id, event);
        return;
      case "session.tool.input.started":
        await this.services.execution.tools.handleToolInputStarted(event);
        return;
      case "session.tool.input.ended":
        await this.services.execution.tools.handleToolInputEnded(event);
        return;
      case "session.tool.called":
        await this.services.execution.tools.handleToolCalled(event);
        return;
      case "session.tool.success":
        await this.services.execution.tools.handleToolSuccess(event);
        return;
      case "session.tool.failed":
        await this.services.execution.tools.handleToolFailed(event);
        return;
      case "session.execution.started":
        await this.services.execution.handleExecutionStarted(event);
        return;
      case "session.idle":
        await this.services.execution.handleSessionIdle(event);
        return;
      case "session.compaction.started":
        await this.services.execution.handleCompactionStarted(event);
        return;
      case "session.compaction.ended":
        await this.services.execution.handleCompactionEnded(event);
        return;
      case "session.compaction.failed":
        await this.services.execution.handleCompactionFailed(event);
        return;
      case "session.step.started":
        await this.services.execution.handleStepStarted(id, event);
        return;
      case "session.step.ended":
        await this.services.execution.handleStepEnded(event);
        return;
      case "session.execution.succeeded":
        await this.services.execution.handleExecutionSucceeded(event);
        return;
      case "session.execution.failed":
        await this.services.execution.handleExecutionFailed(event);
        return;
      case "session.execution.interrupted":
        await this.services.execution.handleExecutionInterrupted(event);
        return;
      case "session.inbox.enqueued":
        await this.services.execution.handleInboxEnqueued(event);
        return;
      case "permission.asked": {
        const data = asRecord(event.data);
        const requestID = asString(data.id);
        const action = asString(data.action);
        if (!id || !requestID || !action) return;
        const record = await this.services.sessions.recordForEvent(id, event);
        if (record) await this.services.permissions.ask(record, {
          id: requestID, action, message: asString(data.message),
          resources: Array.isArray(data.resources) ? data.resources.filter((r): r is string => typeof r === "string") : [],
        });
        return;
      }
      case "permission.replied": {
        const requestID = asString(asRecord(event.data).requestID);
        if (id && requestID) await this.services.permissions.close(id, requestID);
        return;
      }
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
        return;
    }
  }

  // -- forms ----------------------------------------------------------------

  private async handleFormCreated(event: OpenCodeEvent): Promise<void> {
    const form = parseFormInfo(asRecord(event.data).form);
    if (!form) return;
    const record = await this.services.sessions.recordForEvent(form.sessionID, event);
    if (!record) return;
    await this.services.forms.activate(form, this.routeFor(record));
  }

  private async handleFormReplied(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const id = asString(data.id);
    const sessionID = asString(data.sessionID);
    if (!id || !sessionID) return;
    const answer = data.answer && typeof data.answer === "object" && !Array.isArray(data.answer)
      ? (data.answer as FormAnswer)
      : undefined;
    await this.services.forms.handleFormReplied(sessionID, id, answer);
  }

  private async handleFormCancelled(event: OpenCodeEvent): Promise<void> {
    const data = asRecord(event.data);
    const id = asString(data.id);
    const sessionID = asString(data.sessionID);
    if (!id || !sessionID) return;
    await this.services.forms.handleFormCancelled(sessionID, id);
  }

  private routeFor(record: SessionRecord): FormRoute {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    return {
      chatId: record.chatId,
      threadId: record.threadId,
      rootSessionID: owner.sessionID,
      ...(record.kind === "child" ? { originLabel: record.agent || "subagent" } : {}),
    };
  }

  // -- hydration (on server.connected) --------------------------------------

  private async hydrate(): Promise<void> {
    if (!this.services.config.syncActiveOnConnect) return;
    let activeIDs: string[] | undefined;
    try {
      activeIDs = await this.services.opencode.listActiveSessionIDs();
    } catch (error) {
      this.services.logger.warn("hydrate.active_failed", { error: describeError(error) });
      activeIDs = undefined;
    }

    if (activeIDs) {
      for (const sessionID of activeIDs) {
        try {
          await this.services.sessions.ensureSessionRecord(sessionID);
        } catch (error) {
          this.services.logger.warn("hydrate.session_failed", { sessionID, error: describeError(error) });
        }
      }
    }

    for (const sessionID of this.services.sessions.bufferedSessionIDs()) {
      if (this.services.store.getSession(sessionID)) {
        await this.services.sessions.flushBuffered(sessionID);
        continue;
      }
      try {
        await this.services.sessions.ensureSessionRecord(sessionID);
      } catch (error) {
        this.services.logger.warn("hydrate.buffered_session_failed", { sessionID, error: describeError(error) });
      }
    }

    const candidates = new Set<string>();
    if (activeIDs) for (const sessionID of activeIDs) candidates.add(sessionID);
    for (const poll of this.services.store.listFormPolls()) candidates.add(poll.sessionID);
    for (const progress of this.services.store.listFormProgress()) candidates.add(progress.sessionID);

    for (const sessionID of candidates) {
      let record = this.services.store.getSession(sessionID);
      if (!record) {
        try {
          record = await this.services.sessions.ensureSessionRecord(sessionID);
        } catch {
          record = undefined;
        }
      }
      if (!record) continue;
      await this.services.permissions.sync(record);
      let forms: FormInfo[];
      try {
        forms = await this.services.opencode.listForms(sessionID);
      } catch (error) {
        this.services.logger.debug("hydrate.list_forms_failed", { sessionID, error: describeError(error) });
        continue;
      }
      try {
        await this.services.forms.hydrateSession(sessionID, forms, this.routeFor(record));
      } catch (error) {
        this.services.logger.warn("hydrate.forms_failed", { sessionID, error: describeError(error) });
      }
    }

    if (activeIDs) {
      try {
        await this.services.forms.settleFormsOutsideSessions(new Set(activeIDs));
      } catch (error) {
        this.services.logger.warn("hydrate.settle_failed", { error: describeError(error) });
      }
    }
    this.services.logger.info("hydrate.done", { active: activeIDs ? activeIDs.length : null, candidates: candidates.size });
  }
}
