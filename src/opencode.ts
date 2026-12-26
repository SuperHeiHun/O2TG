import { t } from "./i18n.ts";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseModelInfo, parseModelRef, toModelRef } from "./models.ts";
import type { Logger } from "./logger.ts";
import { describeError } from "./telegram.ts";
import type {
  FormAnswer,
  FormInfo,
  ModelInfo,
  ModelRef,
  OpenCodePort,
  PermissionRequest,
  PromptInput,
  RevertFileInfo,
  RevertInfo,
  SessionInfo,
  SessionMessage,
} from "./types.ts";

// ---------------------------------------------------------------------------
// HTTP client for the OpenCode V2 forms / active-session endpoints
// ---------------------------------------------------------------------------

export class OpenCodeHttpError extends Error {
  readonly method: string;
  readonly path: string;
  readonly status: number;

  constructor(method: string, path: string, status: number, message: string) {
    super(message);
    this.name = "OpenCodeHttpError";
    this.method = method;
    this.path = path;
    this.status = status;
  }
}

/** True when a form reply/cancel failed because the form is already gone. */
export function isAlreadySettledError(error: unknown): boolean {
  if (error instanceof OpenCodeHttpError) return error.status === 404 || error.status === 409;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; data?: unknown };
  for (const candidate of [record.status, record.statusCode, record.code]) {
    if (candidate === 404 || candidate === 409) return true;
  }
  if (record.data && typeof record.data === "object") {
    const status = (record.data as { status?: unknown }).status;
    if (status === 404 || status === 409) return true;
  }
  const message = typeof record.message === "string" ? record.message : "";
  return /already settled|form not found|no longer pending|form.*(gone|closed)|表单.*(结束|不存在)/i.test(message);
}

/** True when an OpenCode call failed because the session is still running (HTTP 409 / SessionBusyError). */
export function isSessionBusyError(error: unknown): boolean {
  if (error instanceof OpenCodeHttpError) return error.status === 409;
  if (!error || typeof error !== "object") return false;
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    data?: unknown;
    _tag?: unknown;
    name?: unknown;
  };
  for (const candidate of [record.status, record.statusCode, record.code]) {
    if (candidate === 409) return true;
  }
  if (record.data && typeof record.data === "object") {
    const status = (record.data as { status?: unknown }).status;
    if (status === 409) return true;
  }
  const tag = typeof record._tag === "string" ? record._tag : typeof record.name === "string" ? record.name : "";
  if (/SessionBusy/i.test(tag)) return true;
  const message = typeof record.message === "string" ? record.message : "";
  return /session.*busy|busy.*session|session.*running|正在运行/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseRevertInfo(value: unknown): RevertInfo | undefined {
  if (!isRecord(value)) return undefined;
  const messageID = typeof value.messageID === "string" && value.messageID ? value.messageID : undefined;
  if (!messageID) return undefined;
  const files: RevertFileInfo[] = [];
  if (Array.isArray(value.files)) {
    for (const item of value.files) {
      if (typeof item === "string") {
        if (item) files.push({ file: item });
      } else if (isRecord(item)) {
        const file = typeof item.file === "string" ? item.file : typeof item.path === "string" ? item.path : undefined;
        files.push({ ...(file ? { file } : {}), ...(typeof item.status === "string" ? { status: item.status } : {}) });
      }
    }
  }
  return {
    messageID,
    ...(typeof value.partID === "string" ? { partID: value.partID } : {}),
    ...(typeof value.snapshot === "string" ? { snapshot: value.snapshot } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}

function parseSessionMessage(value: unknown): SessionMessage | undefined {
  if (!isRecord(value)) return undefined;
  const type = typeof value.type === "string" && value.type ? value.type : undefined;
  if (!type) return undefined;
  const time = isRecord(value.time) && typeof value.time.created === "number" ? { created: value.time.created } : undefined;
  const model = parseModelRef(value.model);
  return {
    ...(model ? { model } : {}),
    ...(isRecord(value.tokens) ? { tokens: value.tokens } : {}),
    ...(typeof value.id === "string" && value.id ? { id: value.id } : {}),
    type,
    ...(typeof value.text === "string" ? { text: value.text } : {}),
    ...(time ? { time } : {}),
    ...(isRecord(value.metadata) ? { metadata: value.metadata } : {}),
  };
}

function unwrapData(value: unknown): unknown {
  if (isRecord(value) && "data" in value) return value.data;
  return value;
}

export function defaultServiceFile(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && xdg.trim()) return path.join(xdg.trim(), "opencode", "service.json");
  return path.join(os.homedir(), ".local", "state", "opencode", "service.json");
}

export interface OpenCodeFormsClientOptions {
  url?: string;
  password?: string;
  serviceFile?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  requestTimeoutMs?: number;
}

interface ServiceFileData {
  url?: string;
  password?: string;
}

interface ResolvedConnection {
  url: string;
  password: string;
  /** Credentials (at least partially) come from the service file and may rotate. */
  fromFile: boolean;
}

interface RequestOptions {
  query?: Record<string, string | undefined>;
  body?: unknown;
}

/**
 * Raw HTTP access to OpenCode V2 endpoints that are not exposed on the plugin
 * `ctx` in 2.2.1: `/api/session/active`, `/api/session/{id}/form*`.
 *
 * Uses HTTP Basic auth (`opencode:<password>`) with the password discovered
 * from the local service file (or explicit config / env).
 */
export class OpenCodeFormsClient {
  private readonly options: OpenCodeFormsClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly serviceFile: string;
  private readonly requestTimeoutMs: number;
  private cached?: ResolvedConnection;

  constructor(options: OpenCodeFormsClientOptions = {}) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.serviceFile = options.serviceFile ?? defaultServiceFile();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  private readServiceFile(): ServiceFileData {
    try {
      const raw = JSON.parse(readFileSync(this.serviceFile, "utf8")) as unknown;
      if (!raw || typeof raw !== "object") return {};
      const record = raw as Record<string, unknown>;
      return {
        ...(typeof record.url === "string" && record.url ? { url: record.url } : {}),
        ...(typeof record.password === "string" && record.password ? { password: record.password } : {}),
      };
    } catch {
      return {};
    }
  }

  private resolveConnection(forceRefresh = false): ResolvedConnection {
    const explicitUrl = this.options.url;
    const explicitPassword = this.options.password;
    if (explicitUrl && explicitPassword) {
      return { url: explicitUrl.replace(/\/+$/, ""), password: explicitPassword, fromFile: false };
    }
    if (this.cached && !forceRefresh) return this.cached;

    const file = this.readServiceFile();
    const url = (explicitUrl ?? file.url ?? "").replace(/\/+$/, "");
    const password = explicitPassword ?? file.password ?? "";
    if (!url || !password) {
      throw new OpenCodeHttpError(
        "CONNECT",
        "/",
        0,
        t("api.service", this.serviceFile),
      );
    }
    if (!/^https?:\/\//i.test(url)) {
      throw new OpenCodeHttpError("CONNECT", "/", 0, t("api.url", url));
    }
    const connection: ResolvedConnection = { url, password, fromFile: !(explicitUrl && explicitPassword) };
    this.cached = connection;
    this.options.logger?.debug("opencode.connection.resolved", { url, source: connection.fromFile ? "service-file" : "config" });
    return connection;
  }

  private async request<T>(method: string, pathname: string, options: RequestOptions = {}): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt < 2; attempt++) {
      let connection: ResolvedConnection;
      try {
        connection = this.resolveConnection(attempt > 0);
      } catch (error) {
        lastError = error;
        break;
      }

      let url = `${connection.url}${pathname}`;
      if (options.query) {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(options.query)) {
          if (value !== undefined) params.set(key, value);
        }
        const qs = params.toString();
        if (qs) url += `?${qs}`;
      }

      const headers: Record<string, string> = {
        authorization: `Basic ${Buffer.from(`opencode:${connection.password}`, "utf8").toString("base64")}`,
        accept: "application/json",
      };
      if (options.body !== undefined) headers["content-type"] = "application/json";

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (error) {
        lastError = new OpenCodeHttpError(
          method,
          pathname,
          0,
          t("api.connection", connection.url, describeError(error)),
        );
        if (attempt === 0 && connection.fromFile) {
          this.cached = undefined;
          continue;
        }
        break;
      }

      if ((response.status === 401 || response.status === 403) && attempt === 0 && connection.fromFile) {
        // The service may have restarted with a new password; re-read service.json once.
        this.cached = undefined;
        lastError = new OpenCodeHttpError(method, pathname, response.status, t("api.auth", response.status));
        continue;
      }

      let text = "";
      try {
        text = await response.text();
      } catch (error) {
        lastError = new OpenCodeHttpError(method, pathname, 0, t("api.read", describeError(error)));
        break;
      }

      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }

      if (!response.ok) {
        let detail = text.slice(0, 300);
        if (parsed && typeof parsed === "object") {
          const record = parsed as Record<string, unknown>;
          const nested = record.error;
          if (typeof record.message === "string") detail = record.message;
          else if (typeof nested === "string") detail = nested;
          else if (nested && typeof nested === "object" && typeof (nested as { message?: unknown }).message === "string") {
            detail = (nested as { message: string }).message;
          }
        }
        lastError = new OpenCodeHttpError(
          method,
          pathname,
          response.status,
          t("api.failure", method, pathname, response.status, detail || t("common.unknownError")),
        );
        break;
      }

      return parsed as T;
    }

    if (lastError instanceof Error) throw lastError;
    throw new OpenCodeHttpError(method, pathname, 0, t("api.request", method, pathname));
  }

  async listActiveSessionIDs(): Promise<string[]> {
    const body = await this.request<{ data?: Record<string, { type?: string } | undefined> }>("GET", "/api/session/active");
    const data = body?.data;
    if (!data || typeof data !== "object") return [];
    return Object.entries(data)
      .filter(([, value]) => !value || value.type === undefined || value.type === "running")
      .map(([sessionID]) => sessionID)
      .sort();
  }

  async listForms(sessionID: string): Promise<FormInfo[]> {
    const body = await this.request<{ data?: FormInfo[] }>("GET", `/api/session/${encodeURIComponent(sessionID)}/form`);
    return Array.isArray(body?.data) ? body.data : [];
  }

  async replyForm(sessionID: string, formID: string, answer: FormAnswer): Promise<void> {
    await this.request<unknown>(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`,
      { body: { answer } },
    );
  }

  async cancelForm(sessionID: string, formID: string, message?: string): Promise<void> {
    await this.request<unknown>(
      "DELETE",
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
      { query: { message: message && message.trim() ? message.trim() : undefined } },
    );
  }

  async listModels(): Promise<ModelInfo[]> {
    const body = await this.request<unknown>("GET", "/api/model");
    const data = unwrapData(body);
    if (!Array.isArray(data)) return [];
    const models: ModelInfo[] = [];
    for (const item of data) {
      const info = parseModelInfo(item);
      if (info) models.push(info);
    }
    return models;
  }

  async context(sessionID: string): Promise<SessionMessage[]> {
    const body = await this.request<unknown>("GET", `/api/session/${encodeURIComponent(sessionID)}/context`);
    return parseSessionMessages(unwrapData(body));
  }

  async listAgents(directory?: string): Promise<{ id: string; name: string }[]> {
    const data = unwrapData(await this.request<unknown>("GET", "/api/agent", { query: { "location[directory]": directory } }));
    if (!Array.isArray(data)) throw new Error("Invalid agent list");
    return data.flatMap(item => {
      if (!isRecord(item) || item.hidden || (item.mode !== "primary" && item.mode !== "all") || typeof item.id !== "string" || !item.id) return [];
      return [{ id: item.id, name: typeof item.name === "string" && item.name ? item.name : item.id }];
    });
  }

  async switchAgent(sessionID: string, agent: string): Promise<void> {
    await this.request<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/agent`, { body: { agent } });
  }

  async switchModel(sessionID: string, model: ModelRef): Promise<void> {
    await this.request<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/model`, {
      body: { model: toModelRef(model) },
    });
  }

  async compact(sessionID: string): Promise<void> {
    await this.request<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, {
      body: { delivery: "steer" },
    });
  }

  async stageRevert(sessionID: string, messageID: string, options: { files?: boolean } = {}): Promise<RevertInfo> {
    const body = await this.request<unknown>("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, {
      body: { messageID, ...(options.files !== undefined ? { files: options.files } : {}) },
    });
    return parseRevertInfo(unwrapData(body)) ?? { messageID };
  }
}

function parseSessionMessages(data: unknown): SessionMessage[] {
  if (!Array.isArray(data)) return [];
  const messages: SessionMessage[] = [];
  for (const item of data) {
    const message = parseSessionMessage(item);
    if (message) messages.push(message);
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Structural subset of the V2 plugin context used by the production port
// ---------------------------------------------------------------------------

export interface CtxPromptMetadata {
  readonly [key: string]: string | number | boolean | null;
}

export interface CtxPromptCall {
  files?: PromptInput["files"];
  sessionID: string;
  id?: string | null;
  text: string;
  delivery?: "steer" | "queue" | null;
  metadata?: CtxPromptMetadata;
  resume?: boolean | null;
}

export interface CtxSessionInfoLike {
  id: string;
  parentID?: string | null;
  fork?: unknown;
  title?: string | null;
  slug?: string | null;
  agent?: string | null;
  model?: unknown;
  location?: { directory?: string | null } | null;
  metadata?: unknown;
}

export interface PluginCtxLike {
  location?: { directory?: string } | null;
  session: {
    create?(input: { location: { directory: string } }): Promise<CtxSessionInfoLike>;
    get(input: { sessionID: string }): Promise<CtxSessionInfoLike>;
    prompt(input: CtxPromptCall): Promise<unknown>;
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>;
    compact?(input: { sessionID: string; delivery?: "steer" | "queue" }): Promise<unknown>;
    switchAgent?(input: { sessionID: string; agent: string }): Promise<unknown>;
    switchModel?(input: { sessionID: string; model: ModelRef }): Promise<unknown>;
    context?(input: { sessionID: string }): Promise<unknown>;
  };
  permission: {
    list(input: { sessionID: string }): Promise<
      ReadonlyArray<{
        id: string;
        sessionID?: string | null;
        action?: string | null;
        resources?: ReadonlyArray<string>;
        message?: string;
      }>
    >;
    reply(input: { sessionID: string; requestID: string; decision: "once" | "always" | "reject"; message?: string }): Promise<unknown>;
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown; _tag?: unknown };
  for (const candidate of [record.status, record.statusCode, record.code]) {
    if (candidate === 404) return true;
  }
  if (typeof record._tag === "string" && /NotFound/i.test(record._tag)) return true;
  const message = typeof record.message === "string" ? record.message : "";
  return /not found|no such session|session.*does not exist|未找到/i.test(message);
}

/**
 * Production `OpenCodePort`: plugin `ctx.session` / `ctx.permission` for
 * prompting, interrupting and permissions, plus `OpenCodeFormsClient` for the
 * raw HTTP endpoints missing from the 2.2.1 `ctx`.
 */
export class CtxOpenCodePort implements OpenCodePort {
  private readonly ctx: PluginCtxLike;
  private readonly formsClient: OpenCodeFormsClient;
  private readonly logger?: Logger;

  constructor(ctx: PluginCtxLike, formsClient: OpenCodeFormsClient, logger?: Logger) {
    this.ctx = ctx;
    this.formsClient = formsClient;
    this.logger = logger;
  }

  async createSession(directory: string): Promise<{ id: string; title?: string }> {
    if (!this.ctx.session.create) throw new Error("session.create unavailable");
    const session = await this.ctx.session.create({ location: { directory } });
    if (!session.id) throw new Error("Missing created session ID");
    return { id: session.id, title: session.title ?? undefined };
  }

  async getSession(sessionID: string): Promise<SessionInfo | undefined> {
    try {
      const info = await this.ctx.session.get({ sessionID });
      if (!info || typeof info.id !== "string") return undefined;
      const directory = info.location && typeof info.location.directory === "string" ? info.location.directory : undefined;
      const metadata =
        info.metadata && typeof info.metadata === "object" && !Array.isArray(info.metadata)
          ? (info.metadata as Record<string, unknown>)
          : undefined;
      const model = parseModelRef(info.model);
      return {
        id: info.id,
        ...(typeof info.parentID === "string" && info.parentID ? { parentID: info.parentID } : {}),
        ...(info.fork ? { fork: info.fork } : {}),
        ...(typeof info.title === "string" ? { title: info.title } : {}),
        ...(typeof info.slug === "string" ? { slug: info.slug } : {}),
        ...(typeof info.agent === "string" ? { agent: info.agent } : {}),
        ...(model ? { model } : {}),
        ...(directory ? { location: { directory } } : {}),
        ...(metadata ? { metadata } : {}),
      };
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  async listActiveSessionIDs(): Promise<string[]> {
    return this.formsClient.listActiveSessionIDs();
  }

  async listForms(sessionID: string): Promise<FormInfo[]> {
    try {
      return await this.formsClient.listForms(sessionID);
    } catch (error) {
      if (error instanceof OpenCodeHttpError && error.status === 404) return [];
      throw error;
    }
  }

  async replyForm(sessionID: string, formID: string, answer: FormAnswer): Promise<void> {
    await this.formsClient.replyForm(sessionID, formID, answer);
  }

  async cancelForm(sessionID: string, formID: string, message?: string): Promise<void> {
    await this.formsClient.cancelForm(sessionID, formID, message);
  }

  async listPermissions(sessionID: string): Promise<PermissionRequest[]> {
    const list = await this.ctx.permission.list({ sessionID });
    if (!Array.isArray(list)) return [];
    const result: PermissionRequest[] = [];
    for (const item of list) {
      if (!item || typeof item.id !== "string") continue;
      result.push({
        id: item.id,
        ...(typeof item.sessionID === "string" ? { sessionID: item.sessionID } : {}),
        ...(typeof item.action === "string" ? { action: item.action } : {}),
        ...(typeof item.message === "string" ? { message: item.message } : {}),
        ...(Array.isArray(item.resources) ? { resources: [...item.resources] } : {}),
      });
    }
    return result;
  }

  async replyPermission(sessionID: string, requestID: string, decision: "once" | "reject"): Promise<void> {
    await this.ctx.permission.reply({ sessionID, requestID, decision });
  }

  async interrupt(sessionID: string): Promise<void> {
    await this.ctx.session.interrupt({ sessionID, resume: false });
  }

  async prompt(input: PromptInput): Promise<void> {
    const metadata: CtxPromptMetadata | undefined = input.metadata
      ? (Object.fromEntries(
          Object.entries(input.metadata).filter(
            (entry): entry is [string, string | number | boolean | null] =>
              entry[1] === null ||
              typeof entry[1] === "string" ||
              typeof entry[1] === "number" ||
              typeof entry[1] === "boolean",
          ),
        ) as CtxPromptMetadata)
      : undefined;
    const call: CtxPromptCall = {
      sessionID: input.sessionID,
      ...(input.id ? { id: input.id } : {}),
      text: input.text,
      ...(input.files?.length ? { files: input.files } : {}),
      delivery: input.delivery ?? "steer",
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    };
    this.logger?.debug("opencode.prompt", { sessionID: input.sessionID, delivery: call.delivery, id: input.id });
    await this.ctx.session.prompt(call);
  }

  listAgents(directory?: string) {
    return this.formsClient.listAgents(directory);
  }

  async switchAgent(sessionID: string, agent: string): Promise<void> {
    if (this.ctx.session.switchAgent) await this.ctx.session.switchAgent({ sessionID, agent });
    else await this.formsClient.switchAgent(sessionID, agent);
  }

  async switchModel(sessionID: string, model: ModelRef): Promise<void> {
    if (typeof this.ctx.session.switchModel === "function") {
      await this.ctx.session.switchModel({ sessionID, model: toModelRef(model) });
      return;
    }
    await this.formsClient.switchModel(sessionID, model);
  }

  async compact(sessionID: string): Promise<void> {
    if (typeof this.ctx.session.compact === "function") {
      await this.ctx.session.compact({ sessionID, delivery: "steer" });
      return;
    }
    await this.formsClient.compact(sessionID);
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.formsClient.listModels();
  }

  async context(sessionID: string): Promise<SessionMessage[]> {
    if (typeof this.ctx.session.context === "function") {
      try {
        const result = await this.ctx.session.context({ sessionID });
        return parseSessionMessages(unwrapData(result));
      } catch (error) {
        if (isNotFoundError(error)) return [];
        this.logger?.debug("opencode.context.fallback", { sessionID, error: describeError(error) });
      }
    }
    try {
      return await this.formsClient.context(sessionID);
    } catch (error) {
      if (error instanceof OpenCodeHttpError && error.status === 404) return [];
      throw error;
    }
  }

  async stageRevert(sessionID: string, messageID: string, options: { files?: boolean } = {}): Promise<RevertInfo> {
    return this.formsClient.stageRevert(sessionID, messageID, options);
  }
}
