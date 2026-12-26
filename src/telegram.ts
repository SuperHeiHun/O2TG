import { t } from "./i18n.ts";
import { chunkText, chunkTextByBytes } from "./format.ts";
import type { Logger } from "./logger.ts";
import type { SendPollParams, SendTextOptions, TelegramPort, TgInlineKeyboardMarkup, TgMessage, TgPoll, TgUpdate, TgUser } from "./types.ts";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type TelegramErrorKind = "aborted" | "network" | "timeout" | "api" | "parse";

export class TelegramApiError extends Error {
  readonly kind: TelegramErrorKind;
  readonly method: string;
  /** HTTP status code, or 0 for transport failures. */
  readonly status: number;
  /** Telegram `error_code` when the API returned a JSON error body. */
  readonly errorCode?: number;
  readonly description?: string;
  readonly retryAfter?: number;
  /** Network errors, timeouts, HTTP 429 and 5xx responses are worth retrying. */
  readonly transient: boolean;

  constructor(input: {
    kind: TelegramErrorKind;
    method: string;
    message: string;
    status?: number;
    errorCode?: number;
    description?: string;
    retryAfter?: number;
    transient?: boolean;
  }) {
    super(input.message);
    this.name = "TelegramApiError";
    this.kind = input.kind;
    this.method = input.method;
    this.status = input.status ?? 0;
    if (input.errorCode !== undefined) this.errorCode = input.errorCode;
    if (input.description !== undefined) this.description = input.description;
    if (input.retryAfter !== undefined) this.retryAfter = input.retryAfter;
    this.transient = input.transient ?? false;
  }
}

export function isMissingTopicError(error: unknown): boolean {
  return error instanceof TelegramApiError && error.kind === "api" && (error.errorCode ?? error.status) === 400 &&
    /(?:^|:\s*)(?:message thread not found|message_thread_not_found|topic_deleted|topic_id_invalid|topic not found)$/i.test((error.description ?? error.message).trim());
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function abortError(message = t("telegram.aborted")): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return signal?.aborted ? Promise.reject(abortError()) : Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

// ---------------------------------------------------------------------------
// Telegram Bot API client
// ---------------------------------------------------------------------------

export interface TelegramClientOptions {
  token: string;
  apiBaseUrl?: string;
  logger?: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  requestTimeoutMs?: number;
  /** Retries for ordinary API calls (429 / 5xx / network). */
  maxRetries?: number;
}

export interface GetUpdatesParams {
  offset?: number;
  timeoutSec: number;
  allowedUpdates?: ReadonlyArray<string>;
  signal?: AbortSignal;
}

interface RawApiResponse {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export class TelegramClient implements TelegramPort {
  private readonly token: string;
  private readonly apiBaseUrl: string;
  private readonly logger?: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  /** Set to false after Telegram reports `sendRichMessage` as unsupported. */
  private richSupported = true;

  constructor(options: TelegramClientOptions) {
    this.token = options.token;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 3;
  }

  /** Redact the bot token from anything that could be logged or thrown. */
  private sanitize(text: string): string {
    let out = text.split(this.token).join("<token>");
    out = out.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<token>");
    return out;
  }

  private async call<T>(
    method: string,
    params: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number; retries?: number } = {},
  ): Promise<T> {
    const retries = options.retries ?? this.maxRetries;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const url = `${this.apiBaseUrl}/bot${this.token}/${method}`;
    let lastError: TelegramApiError | undefined;

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (options.signal?.aborted) {
        throw new TelegramApiError({ kind: "aborted", method, message: t("telegram.cancelled", method) });
      }

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw new TelegramApiError({ kind: "aborted", method, message: t("telegram.cancelled", method) });
        }
        const timedOut = timeoutSignal.aborted || isAbortError(error);
        lastError = new TelegramApiError({
          kind: timedOut ? "timeout" : "network",
          method,
          message: this.sanitize(t("telegram.failed", method, describeError(error))),
          transient: true,
        });
        if (attempt < retries) {
          const delay = Math.min(8_000, 500 * 2 ** attempt);
          this.logger?.debug("telegram.retry", { method, attempt: attempt + 1, delayMs: delay, reason: lastError.kind });
          try {
            await this.sleep(delay, options.signal);
          } catch {
            throw new TelegramApiError({ kind: "aborted", method, message: t("telegram.cancelled", method) });
          }
          continue;
        }
        throw lastError;
      }

      let bodyText = "";
      try {
        bodyText = await response.text();
      } catch (error) {
        lastError = new TelegramApiError({
          kind: "network",
          method,
          message: this.sanitize(t("telegram.read", method, describeError(error))),
          status: response.status,
          transient: true,
        });
        if (attempt < retries) {
          try {
            await this.sleep(Math.min(8_000, 500 * 2 ** attempt), options.signal);
          } catch {
            throw new TelegramApiError({ kind: "aborted", method, message: t("telegram.cancelled", method) });
          }
          continue;
        }
        throw lastError;
      }

      let data: RawApiResponse | undefined;
      try {
        data = JSON.parse(bodyText) as RawApiResponse;
      } catch {
        data = undefined;
      }

      if (response.ok && data?.ok === true) {
        return data.result as T;
      }

      const errorCode = typeof data?.error_code === "number" ? data.error_code : response.status;
      const retryAfter = typeof data?.parameters?.retry_after === "number" ? data.parameters.retry_after : undefined;
      const descriptionRaw = typeof data?.description === "string" ? data.description : bodyText.slice(0, 300);
      const description = this.sanitize(descriptionRaw);
      const transient = errorCode === 429 || errorCode >= 500;
      lastError = new TelegramApiError({
        kind: "api",
        method,
        status: response.status,
        errorCode,
        description,
        ...(retryAfter !== undefined ? { retryAfter } : {}),
        transient,
        message: this.sanitize(t("telegram.response", method, errorCode, description || t("common.unknownError"))),
      });

      if (transient && attempt < retries) {
        const delay = errorCode === 429 ? Math.min(60_000, Math.max(0, retryAfter ?? 1) * 1000) : Math.min(8_000, 500 * 2 ** attempt);
        this.logger?.debug("telegram.retry", { method, attempt: attempt + 1, delayMs: delay, code: errorCode });
        try {
          await this.sleep(delay, options.signal);
        } catch {
          throw new TelegramApiError({ kind: "aborted", method, message: t("telegram.cancelled", method) });
        }
        continue;
      }
      throw lastError;
    }

    throw (
      lastError ??
      new TelegramApiError({ kind: "network", method, message: t("telegram.request", method), transient: true })
    );
  }

  async getMe(): Promise<TgUser> {
    return this.call<TgUser>("getMe", {});
  }

  async downloadImage(fileId: string): Promise<{ uri: string; name: string }> {
    const limit = 10 * 1024 * 1024;
    const file = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    const path = file.file_path;
    if (!path || !path.split("/").every(part => /^[\w.-]+$/.test(part) && part !== "." && part !== "..") || (file.file_size ?? 0) > limit) {
      throw new Error("Invalid or oversized Telegram image");
    }
    // Never expose the authenticated file URL to OpenCode or error logs.
    const bytes: Uint8Array[] = [];
    let size = 0;
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/file/bot${this.token}/${path}`, {
        redirect: "error", signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body.getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error();
        }
        bytes.push(chunk.value);
      }
    } catch {
      throw new Error("Telegram image download failed");
    }
    const data = Buffer.concat(bytes, size);
    const header = data.subarray(0, 12).toString("hex");
    let type: string;
    if (header.startsWith("ffd8ff")) type = "jpeg";
    else if (header.startsWith("89504e470d0a1a0a")) type = "png";
    else if (/^47494638(37|39)61/.test(header)) type = "gif";
    else if (/^52494646.{8}57454250/.test(header)) type = "webp";
    else throw new Error("Unsupported image format");
    return { uri: `data:image/${type};base64,${data.toString("base64")}`, name: `telegram.${type}` };
  }

  async editMessageText(chatId: number, messageId: number, text: string, markup: TgInlineKeyboardMarkup): Promise<void> {
    await this.call("editMessageText", { chat_id: chatId, message_id: messageId, text, reply_markup: markup });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call<unknown>("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
  }

  async setMyCommands(commands: ReadonlyArray<{ command: string; description: string }>): Promise<void> {
    await this.call<unknown>("setMyCommands", { commands });
  }

  /** Single long-poll request. Retries/backoff are handled by `TelegramPoller`. */
  async getUpdates(params: GetUpdatesParams): Promise<TgUpdate[]> {
    const timeoutSec = Math.max(0, Math.floor(params.timeoutSec));
    const body: Record<string, unknown> = {
      timeout: timeoutSec,
      allowed_updates: [...(params.allowedUpdates ?? ["message", "poll_answer", "callback_query"])],
    };
    if (params.offset !== undefined) body.offset = params.offset;
    const result = await this.call<TgUpdate[]>("getUpdates", body, {
      ...(params.signal ? { signal: params.signal } : {}),
      timeoutMs: timeoutSec * 1000 + 15_000,
      retries: 0,
    });
    return Array.isArray(result) ? result : [];
  }

  async sendText(chatId: number, threadId: number, text: string, options: SendTextOptions = {}): Promise<TgMessage[]> {
    const chunks = chunkText(text);
    const sent: TgMessage[] = [];
    let sourceOffset = 0;
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!;
      const entities = (options.entities ?? []).flatMap((entity) => {
        const start = Math.max(entity.offset, sourceOffset);
        const end = Math.min(entity.offset + entity.length, sourceOffset + chunk.length);
        return end > start ? [{ ...entity, offset: start - sourceOffset, length: end - start }] : [];
      });
      const message = await this.call<TgMessage>("sendMessage", {
        chat_id: chatId,
        ...(threadId !== 1 ? { message_thread_id: threadId } : {}),
        text: chunk,
        link_preview_options: { is_disabled: true },
        ...(options.replyMarkup && index === chunks.length - 1 ? { reply_markup: options.replyMarkup } : {}),
        ...(entities.length > 0 ? { entities } : {}),
        ...(options.silent ? { disable_notification: true } : {}),
      });
      sent.push(message);
      sourceOffset += chunk.length;
    }
    return sent;
  }

  /** True while `sendRichMessage` has not been rejected as unsupported by Telegram. */
  get isRichSupported(): boolean {
    return this.richSupported;
  }

  /**
   * Render Markdown through Telegram's Rich Messages API (`sendRichMessage`).
   *
   * Chunks are split on UTF-8 byte boundaries (32 KiB limit). If Telegram
   * rejects a call with a non-transient API error, the remaining chunks are
   * sent as plain text instead; a 404 / unknown-method response permanently
   * disables rich messages for this client.
   */
  async sendRichMarkdown(chatId: number, threadId: number, markdown: string, options: SendTextOptions = {}): Promise<TgMessage[]> {
    const chunks = chunkTextByBytes(markdown);
    const sent: TgMessage[] = [];
    if (!this.richSupported) {
      return this.sendText(chatId, threadId, markdown, options);
    }
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index];
      try {
        const message = await this.call<TgMessage>("sendRichMessage", {
          chat_id: chatId,
          ...(threadId !== 1 ? { message_thread_id: threadId } : {}),
          rich_message: { markdown: chunk },
          ...(options.silent ? { disable_notification: true } : {}),
        });
        sent.push(message);
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.transient || error.kind !== "api" || isMissingTopicError(error)) throw error;
        const code = error.errorCode ?? error.status;
        const description = error.description ?? "";
        const unsupported = code === 404 || /method.*not\s*found|unknown method|not supported|unsupported/i.test(description);
        if (unsupported) this.richSupported = false;
        this.logger?.warn("telegram.rich_message.fallback", {
          code,
          unsupported,
          remainingChunks: chunks.length - index,
          message: error.message,
        });
        const remaining = chunks.slice(index).join("");
        const fallback = await this.sendText(chatId, threadId, remaining, options);
        sent.push(...fallback);
        break;
      }
    }
    return sent;
  }

  async createForumTopic(chatId: number, name: string, options?: { retries?: number }): Promise<{ message_thread_id: number }> {
    const result = await this.call<{ message_thread_id?: unknown }>("createForumTopic", {
      chat_id: chatId,
      name,
    }, options);
    if (!result || typeof result.message_thread_id !== "number") {
      throw new TelegramApiError({
        kind: "api",
        method: "createForumTopic",
        message: t("telegram.noTopic"),
      });
    }
    return { message_thread_id: result.message_thread_id };
  }

  async editForumTopic(chatId: number, threadId: number, name: string): Promise<void> {
    await this.call<unknown>("editForumTopic", {
      chat_id: chatId,
      message_thread_id: threadId,
      name,
    });
  }

  async sendPoll(params: SendPollParams): Promise<TgMessage> {
    return this.call<TgMessage>("sendPoll", {
      chat_id: params.chatId,
      ...(params.threadId !== 1 ? { message_thread_id: params.threadId } : {}),
      question: params.question,
      options: params.options.map((option) => ({ text: option.text })),
      is_anonymous: params.isAnonymous ?? false,
      type: "regular",
      allows_multiple_answers: params.allowsMultipleAnswers,
    });
  }

  async deleteMessages(chatId: number, messageIds: readonly number[]): Promise<void> {
    if (!messageIds.length || messageIds.length > 100 || messageIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      throw new RangeError("Expected 1–100 Telegram message IDs");
    }
    await this.call("deleteMessages", { chat_id: chatId, message_ids: messageIds });
  }

  async stopPoll(chatId: number, messageId: number): Promise<void> {
    await this.call<TgPoll>("stopPoll", { chat_id: chatId, message_id: messageId });
  }
}

// ---------------------------------------------------------------------------
// Long-polling loop
// ---------------------------------------------------------------------------

export interface TelegramUpdatesSource {
  getUpdates(params: GetUpdatesParams): Promise<TgUpdate[]>;
}

export interface PollerOffsetStore {
  get(): Promise<number | undefined>;
  set(offset: number): Promise<void>;
}

export interface TelegramPollerOptions {
  client: TelegramUpdatesSource;
  offset: PollerOffsetStore;
  onUpdate: (update: TgUpdate) => Promise<void> | void;
  logger: Logger;
  pollTimeoutSec: number;
  allowedUpdates?: ReadonlyArray<string>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  conflictBackoffMs?: number;
  fatalBackoffMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export class TelegramPoller {
  private readonly options: TelegramPollerOptions;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private abort?: AbortController;
  private loopPromise?: Promise<void>;
  private running = false;

  constructor(options: TelegramPollerOptions) {
    this.options = options;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.loopPromise = this.loop(this.abort.signal).finally(() => {
      this.running = false;
    });
    // The loop handles its own errors; this avoids unhandled rejections on shutdown races.
    void this.loopPromise.catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (!this.abort) return;
    this.abort.abort();
    try {
      await this.loopPromise;
    } catch {
      // Ignore errors during shutdown.
    }
    this.abort = undefined;
    this.loopPromise = undefined;
    this.running = false;
  }

  private async safeSleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    try {
      await this.sleep(ms, signal);
      return !signal.aborted;
    } catch {
      return false;
    }
  }

  private async loop(signal: AbortSignal): Promise<void> {
    const { client, offset: offsetStore, logger } = this.options;
    const conflictBackoffMs = this.options.conflictBackoffMs ?? 5_000;
    const fatalBackoffMs = this.options.fatalBackoffMs ?? 30_000;
    const baseBackoffMs = this.options.baseBackoffMs ?? 1_000;
    const maxBackoffMs = this.options.maxBackoffMs ?? 30_000;

    let offset: number | undefined;
    try {
      offset = await offsetStore.get();
    } catch (error) {
      logger.warn("telegram.offset.load_failed", { error: describeError(error) });
      offset = undefined;
    }

    let skipBacklog = offset === undefined;
    let backoff = baseBackoffMs;
    let conflictActive = false;
    let authActive = false;

    while (!signal.aborted) {
      try {
        const updates = await client.getUpdates({
          ...(offset !== undefined ? { offset } : {}),
          timeoutSec: this.options.pollTimeoutSec,
          ...(this.options.allowedUpdates ? { allowedUpdates: this.options.allowedUpdates } : {}),
          signal,
        });
        if (signal.aborted) break;

        backoff = baseBackoffMs;
        if (conflictActive) {
          conflictActive = false;
          logger.info("telegram.poll.conflict_resolved");
        }
        if (authActive) {
          authActive = false;
          logger.info("telegram.poll.auth_resolved");
        }

        const list = Array.isArray(updates) ? updates : [];
        if (skipBacklog) {
          skipBacklog = false;
          if (list.length > 0) {
            const next = Math.max(...list.map((update) => update.update_id)) + 1;
            offset = next;
            try {
              await offsetStore.set(next);
            } catch (error) {
              logger.warn("telegram.offset.persist_failed", { error: describeError(error) });
            }
            logger.info("telegram.poll.skip_backlog", { count: list.length, nextOffset: next });
            continue;
          }
        }

        // `timeout=0` returns immediately; yield briefly so an empty poll does not spin.
        if (list.length === 0 && this.options.pollTimeoutSec <= 0) {
          if (!(await this.safeSleep(200, signal))) break;
          continue;
        }

        for (const update of list) {
          if (signal.aborted) break;
          try {
            await this.options.onUpdate(update);
          } catch (error) {
            logger.error("telegram.update.failed", { updateId: update.update_id, error: describeError(error) });
          }
          offset = update.update_id + 1;
          try {
            await offsetStore.set(offset);
          } catch (error) {
            logger.warn("telegram.offset.persist_failed", { error: describeError(error) });
          }
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error)) break;

        if (error instanceof TelegramApiError) {
          const code = error.errorCode ?? error.status;
          if (error.kind === "api" && code === 409) {
            if (!conflictActive) {
              conflictActive = true;
              logger.warn("telegram.poll.conflict", { message: error.message });
            }
            if (!(await this.safeSleep(conflictBackoffMs, signal))) break;
            continue;
          }
          if (error.kind === "api" && (code === 401 || code === 404)) {
            if (!authActive) {
              authActive = true;
              logger.error("telegram.poll.auth_failed", { code, message: error.message });
            }
            if (!(await this.safeSleep(fatalBackoffMs, signal))) break;
            continue;
          }
          if (error.kind === "api" && code === 429) {
            const delay = Math.min(60_000, Math.max(0, error.retryAfter ?? 1) * 1000);
            logger.warn("telegram.poll.rate_limited", { delayMs: delay });
            if (!(await this.safeSleep(delay, signal))) break;
            continue;
          }
        }

        logger.warn("telegram.poll.error", { error: describeError(error), backoffMs: backoff });
        if (!(await this.safeSleep(backoff, signal))) break;
        backoff = Math.min(maxBackoffMs, backoff * 2);
      }
    }
  }
}
