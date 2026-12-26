import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryLogger } from "../src/logger.ts";
import {
  TelegramApiError,
  TelegramClient,
  TelegramPoller,
  type GetUpdatesParams,
  type TelegramUpdatesSource,
} from "../src/telegram.ts";
import type { TgUpdate } from "../src/types.ts";

const TOKEN = "123456:SECRET_TOKEN_xyz";

test("image downloads use getFile, identify bytes and reject oversized or invalid responses", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1kAAAAASUVORK5CYII=";
  const responses = [new Response(Buffer.from(png, "base64")), new Response("html"), new Response("x", { headers: { "content-length": "11000000" } })];
  const client = new TelegramClient({ token: TOKEN, logger: createMemoryLogger("debug").logger,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/getFile")) {
        assert.deepEqual(JSON.parse(String(init?.body)), { file_id: "abc" });
        return jsonResponse({ ok: true, result: { file_path: "photos/test.png" } });
      }
      assert.equal(String(url), `https://api.telegram.org/file/bot${TOKEN}/photos/test.png`);
      return responses.shift()!;
    },
  });
  assert.deepEqual(await client.downloadImage("abc"), { uri: `data:image/png;base64,${png}`, name: "telegram.png" });
  await assert.rejects(client.downloadImage("abc"), /Unsupported/);
  await assert.rejects(client.downloadImage("abc"), /download failed/);
});

interface FetchCall {
  url: string;
  body: Record<string, unknown>;
}

type FetchStep = { status?: number; body?: unknown; throws?: Error; text?: string };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeClient(steps: FetchStep[], options: { sleeps?: number[]; maxRetries?: number } = {}) {
  const calls: FetchCall[] = [];
  const sleeps = options.sleeps ?? [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (!step) throw new Error("no scripted fetch step");
    if (step.throws) throw step.throws;
    if (step.text !== undefined) return new Response(step.text, { status: step.status ?? 200 });
    return jsonResponse(step.body ?? { ok: true, result: true }, step.status ?? 200);
  }) as typeof fetch;
  const { logger } = createMemoryLogger("debug");
  const client = new TelegramClient({
    token: TOKEN,
    apiBaseUrl: "https://tg.example/",
    fetchImpl,
    logger,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    maxRetries: options.maxRetries ?? 3,
  });
  return { client, calls, sleeps };
}

test("deleteMessages sends explicit IDs only and rejects oversized batches", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: true } }]);
  await client.deleteMessages(-100, [33, 15]);
  assert.equal(calls[0]!.url, `https://tg.example/bot${TOKEN}/deleteMessages`);
  assert.deepEqual(calls[0]!.body, { chat_id: -100, message_ids: [33, 15] });
  await assert.rejects(client.deleteMessages(-100, Array(101).fill(1)), RangeError);
  assert.equal(calls.length, 1);
});

test("sendText chunks long messages and sends topic thread ids", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: { message_id: 1 } } }]);
  const text = "a".repeat(5000);
  const sent = await client.sendText(-100, 77, text);
  assert.equal(sent.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.url, `https://tg.example/bot${TOKEN}/sendMessage`);
  assert.equal(calls[0]!.body.chat_id, -100);
  assert.equal(calls[0]!.body.message_thread_id, 77);
  assert.equal((calls[0]!.body.text as string).length, 4096);
  assert.equal((calls[0]!.body.text as string) + (calls[1]!.body.text as string), text);
  assert.deepEqual(calls[0]!.body.link_preview_options, { is_disabled: true });
});

test("long folded summaries keep their heading visible and fold every continuation", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: { message_id: 1 } } }]);
  const header = "🗜️ Summary:\n";
  const summary = "🗂️内容".repeat(1900);
  await client.sendText(-100, 77, header + summary, {
    entities: [{ type: "expandable_blockquote", offset: header.length, length: summary.length }],
  });
  assert.ok(calls.length > 1);
  assert.equal(calls.map(c => c.body.text).join(""), header + summary);
  calls.forEach(({ body }, i) => {
    const offset = i ? 0 : header.length;
    assert.deepEqual(body.entities, [{ type: "expandable_blockquote", offset, length: (body.text as string).length - offset }]);
  });
});

test("sendText omits message_thread_id for the General forum topic", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: { message_id: 2 } } }]);
  await client.sendText(-100, 1, "settings");
  assert.equal(calls[0]!.body.chat_id, -100);
  assert.equal("message_thread_id" in calls[0]!.body, false);
});

test("bot token is redacted from API and network errors", async () => {
  const api = makeClient([{ status: 400, body: { ok: false, error_code: 400, description: `bad token ${TOKEN}` } }], { maxRetries: 0 });
  await assert.rejects(api.client.getMe(), (error: unknown) => {
    assert.ok(error instanceof TelegramApiError);
    assert.ok(!error.message.includes(TOKEN));
    assert.ok(!error.message.includes("SECRET_TOKEN_xyz"));
    assert.equal(error.errorCode, 400);
    assert.equal(error.transient, false);
    return true;
  });

  const net = makeClient([{ throws: new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getMe`) }], { maxRetries: 0 });
  await assert.rejects(net.client.getMe(), (error: unknown) => {
    assert.ok(error instanceof TelegramApiError);
    assert.equal(error.kind, "network");
    assert.equal(error.transient, true);
    assert.ok(!error.message.includes(TOKEN));
    assert.match(error.message, /bot<token>/);
    return true;
  });
});

test("429 responses wait retry_after and then succeed", async () => {
  const { client, calls, sleeps } = makeClient([
    { status: 429, body: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 2 } } },
    { body: { ok: true, result: { id: 5, username: "bot" } } },
  ]);
  const me = await client.getMe();
  assert.equal(me.username, "bot");
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [2000]);
});

test("5xx and network errors retry with exponential backoff; 400 is not retried", async () => {
  const server = makeClient([
    { status: 502, body: { ok: false, error_code: 502, description: "Bad Gateway" } },
    { throws: new Error("socket hang up") },
    { body: { ok: true, result: { message_id: 9 } } },
  ]);
  await server.client.editForumTopic(-100, 5, "new name");
  assert.equal(server.calls.length, 3);
  assert.deepEqual(server.sleeps, [500, 1000]);

  const bad = makeClient([{ status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message thread not found" } }]);
  await assert.rejects(bad.client.editForumTopic(-100, 5, "x"), TelegramApiError);
  assert.equal(bad.calls.length, 1);
  assert.deepEqual(bad.sleeps, []);
});

test("transient errors surface after retries are exhausted", async () => {
  const { client, calls, sleeps } = makeClient(
    [{ status: 503, body: { ok: false, error_code: 503, description: "unavailable" } }],
    { maxRetries: 2 },
  );
  await assert.rejects(client.stopPoll(-100, 1), (error: unknown) => error instanceof TelegramApiError && error.errorCode === 503 && error.transient);
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [500, 1000]);
});

test("getUpdates passes offset/timeout and does not retry internally", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: [{ update_id: 10 }] } }]);
  const updates = await client.getUpdates({ offset: 10, timeoutSec: 25 });
  assert.equal(updates.length, 1);
  assert.deepEqual(calls[0]!.body, { timeout: 25, allowed_updates: ["message", "poll_answer", "callback_query"], offset: 10 });

  const failing = makeClient([{ status: 502, body: { ok: false, error_code: 502, description: "down" } }]);
  await assert.rejects(failing.client.getUpdates({ timeoutSec: 1 }), TelegramApiError);
  assert.equal(failing.calls.length, 1);
  assert.equal("offset" in failing.calls[0]!.body, false);
});

test("topic, poll and stopPoll payloads match the Bot API", async () => {
  const { client, calls } = makeClient([
    { body: { ok: true, result: { message_thread_id: 55, name: "Topic" } } },
    { body: { ok: true, result: { message_id: 77, poll: { id: "p1" } } } },
    { body: { ok: true, result: { id: "p1", is_closed: true } } },
    { body: { ok: true, result: true } },
  ]);
  const topic = await client.createForumTopic(-100, "Topic");
  assert.equal(topic.message_thread_id, 55);
  assert.deepEqual(calls[0]!.body, { chat_id: -100, name: "Topic" });

  const poll = await client.sendPoll({
    chatId: -100,
    threadId: 55,
    question: "Q?",
    options: [{ text: "A" }, { text: "B" }],
    allowsMultipleAnswers: true,
    isAnonymous: false,
  });
  assert.equal(poll.poll?.id, "p1");
  assert.deepEqual(calls[1]!.body, {
    chat_id: -100,
    message_thread_id: 55,
    question: "Q?",
    options: [{ text: "A" }, { text: "B" }],
    is_anonymous: false,
    type: "regular",
    allows_multiple_answers: true,
  });

  await client.stopPoll(-100, 77);
  assert.deepEqual(calls[2]!.body, { chat_id: -100, message_id: 77 });
  await client.editForumTopic(-100, 55, "Renamed");
  assert.deepEqual(calls[3]!.body, { chat_id: -100, message_thread_id: 55, name: "Renamed" });
});

test("createForumTopic rejects results without message_thread_id", async () => {
  const { client } = makeClient([{ body: { ok: true, result: {} } }]);
  await assert.rejects(client.createForumTopic(-100, "x"), (error: unknown) => error instanceof TelegramApiError && /message_thread_id/.test(error.message));
});

test("aborted requests fail fast without retrying", async () => {
  const controller = new AbortController();
  controller.abort();
  const { client, calls } = makeClient([{ body: { ok: true, result: [] } }]);
  await assert.rejects(client.getUpdates({ timeoutSec: 1, signal: controller.signal }), (error: unknown) => error instanceof TelegramApiError && error.kind === "aborted");
  assert.equal(calls.length, 0);
});

test("sendText adds disable_notification only for silent messages", async () => {
  const silent = makeClient([{ body: { ok: true, result: { message_id: 1 } } }]);
  await silent.client.sendText(-100, 77, "quiet", { silent: true });
  assert.deepEqual(silent.calls[0]!.body, {
    chat_id: -100,
    message_thread_id: 77,
    text: "quiet",
    link_preview_options: { is_disabled: true },
    disable_notification: true,
  });

  const loud = makeClient([{ body: { ok: true, result: { message_id: 2 } } }]);
  await loud.client.sendText(-100, 77, "loud");
  assert.deepEqual(loud.calls[0]!.body, {
    chat_id: -100,
    message_thread_id: 77,
    text: "loud",
    link_preview_options: { is_disabled: true },
  });
});

test("sendRichMarkdown sends rich_message markdown payloads and supports silent", async () => {
  const { client, calls } = makeClient([
    { body: { ok: true, result: { message_id: 1 } } },
    { body: { ok: true, result: { message_id: 2 } } },
  ]);
  const sent = await client.sendRichMarkdown(-100, 77, "**bold**");
  assert.equal(sent.length, 1);
  assert.equal(calls[0]!.url, `https://tg.example/bot${TOKEN}/sendRichMessage`);
  assert.deepEqual(calls[0]!.body, { chat_id: -100, message_thread_id: 77, rich_message: { markdown: "**bold**" } });

  await client.sendRichMarkdown(-100, 77, "quiet", { silent: true });
  assert.deepEqual(calls[1]!.body, {
    chat_id: -100,
    message_thread_id: 77,
    rich_message: { markdown: "quiet" },
    disable_notification: true,
  });
});

test("sendRichMarkdown splits oversized markdown by UTF-8 bytes", async () => {
  const { client, calls } = makeClient([{ body: { ok: true, result: { message_id: 1 } } }]);
  const text = "中".repeat(11000); // 33000 UTF-8 bytes
  const sent = await client.sendRichMarkdown(-100, 77, text);
  assert.equal(sent.length, 2);
  assert.equal(calls.length, 2);
  const chunks = calls.map((call) => (call.body.rich_message as { markdown: string }).markdown);
  assert.equal(chunks.join(""), text);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(chunk, "utf8") <= 32768);
  for (const call of calls) assert.ok(call.url.endsWith("/sendRichMessage"));
});

test("sendRichMarkdown falls back to plain text for only the unsent chunks", async () => {
  const a = "a".repeat(32768);
  const b = "b".repeat(32768);
  const c = "c".repeat(5);
  const text = a + b + c;
  // 3 rich chunks: [a][b][c]. The first succeeds, the second is rejected with 400;
  // the remaining text (b + c) is then sent with plain sendMessage chunks.
  const plainChunks = 9; // 32773 chars -> 8 * 4096 + 5
  const steps: FetchStep[] = [
    { body: { ok: true, result: { message_id: 1 } } },
    { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: can't parse rich message" } },
    ...Array.from({ length: plainChunks }, (_, index) => ({ body: { ok: true, result: { message_id: 10 + index } } })),
  ];
  const { client, calls } = makeClient(steps);
  const sent = await client.sendRichMarkdown(-100, 77, text);
  assert.equal(sent.length, 1 + plainChunks);
  const richCalls = calls.filter((call) => call.url.endsWith("/sendRichMessage"));
  const plainCalls = calls.filter((call) => call.url.endsWith("/sendMessage"));
  assert.equal(richCalls.length, 2);
  assert.equal(plainCalls.length, plainChunks);
  assert.equal(plainCalls.map((call) => call.body.text as string).join(""), b + c);
  assert.equal(plainCalls[0]!.body.text, "b".repeat(4096));
  assert.equal(client.isRichSupported, true);

  // An error on the very first rich call falls back to the whole text.
  const firstFailure = makeClient([
    { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: rich message rejected" } },
    { body: { ok: true, result: { message_id: 1 } } },
  ]);
  const fallbackSent = await firstFailure.client.sendRichMarkdown(-100, 77, "hello **world**");
  assert.equal(fallbackSent.length, 1);
  assert.equal(firstFailure.calls.length, 2);
  assert.ok(firstFailure.calls[1]!.url.endsWith("/sendMessage"));
  assert.equal(firstFailure.calls[1]!.body.text, "hello **world**");
  assert.equal("disable_notification" in firstFailure.calls[1]!.body, false);
});

test("sendRichMarkdown disables rich messages after a 404/unknown-method error", async () => {
  const { client, calls } = makeClient([
    { status: 404, body: { ok: false, error_code: 404, description: "Not Found" } },
    { body: { ok: true, result: { message_id: 1 } } },
    { body: { ok: true, result: { message_id: 2 } } },
  ]);
  const first = await client.sendRichMarkdown(-100, 77, "hello", { silent: true });
  assert.equal(first.length, 1);
  assert.equal(client.isRichSupported, false);
  assert.ok(calls[0]!.url.endsWith("/sendRichMessage"));
  assert.ok(calls[1]!.url.endsWith("/sendMessage"));
  assert.equal(calls[1]!.body.text, "hello");
  assert.equal(calls[1]!.body.disable_notification, true);

  const second = await client.sendRichMarkdown(-100, 77, "again");
  assert.equal(second.length, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[2]!.url.endsWith("/sendMessage"));
  assert.equal(calls[2]!.body.text, "again");
});

test("sendRichMarkdown surfaces transient errors without a plain fallback", async () => {
  const { client, calls } = makeClient(
    [{ status: 503, body: { ok: false, error_code: 503, description: "unavailable" } }],
    { maxRetries: 0 },
  );
  await assert.rejects(client.sendRichMarkdown(-100, 77, "hello"), TelegramApiError);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.url.endsWith("/sendRichMessage"));
});

// ---------------------------------------------------------------------------
// TelegramPoller
// ---------------------------------------------------------------------------

class ScriptedUpdatesSource implements TelegramUpdatesSource {
  readonly calls: GetUpdatesParams[] = [];

  private readonly script: Array<{ result?: TgUpdate[]; error?: unknown }>;

  constructor(script: Array<{ result?: TgUpdate[]; error?: unknown }>) {
    this.script = script;
  }

  async getUpdates(params: GetUpdatesParams): Promise<TgUpdate[]> {
    this.calls.push(params);
    const step = this.script[this.calls.length - 1];
    if (!step) {
      return new Promise<TgUpdate[]>((_, reject) => {
        if (params.signal?.aborted) {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        params.signal?.addEventListener(
          "abort",
          () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true },
        );
      });
    }
    if (step.error) throw step.error;
    return step.result ?? [];
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("waitFor timed out");
}

function makePoller(
  client: TelegramUpdatesSource,
  options: { initialOffset?: number; pollTimeoutSec?: number; onUpdate?: (update: TgUpdate) => Promise<void> | void } = {},
) {
  let stored = options.initialOffset;
  const offsets: Array<number | undefined> = [];
  const sleeps: number[] = [];
  const { logger } = createMemoryLogger("debug");
  const poller = new TelegramPoller({
    client,
    offset: {
      get: async () => stored,
      set: async (value) => {
        stored = value;
        offsets.push(value);
      },
    },
    onUpdate: options.onUpdate ?? (() => undefined),
    logger,
    pollTimeoutSec: options.pollTimeoutSec ?? 25,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { poller, offsets, sleeps, getOffset: () => stored };
}

test("poller skips backlog on first offsetless run and persists the next offset", async () => {
  const updates: TgUpdate[] = [
    { update_id: 100, message: { message_id: 1, text: "old" } },
    { update_id: 101, message: { message_id: 2, text: "old2" } },
  ];
  const handled: number[] = [];
  const source = new ScriptedUpdatesSource([{ result: updates }, { result: [] }]);
  const { poller, offsets } = makePoller(source, { onUpdate: (u) => void handled.push(u.update_id) });
  poller.start();
  await waitFor(() => source.calls.length >= 2);
  await poller.stop();
  assert.deepEqual(handled, []);
  assert.deepEqual(offsets, [102]);
  assert.equal("offset" in source.calls[0]!, false);
  assert.equal(source.calls[1]!.offset, 102);
});

test("poller delivers updates sequentially, isolates handler errors and persists offsets", async () => {
  const order: string[] = [];
  const updates: TgUpdate[] = [
    { update_id: 7, message: { message_id: 1, text: "a" } },
    { update_id: 8, message: { message_id: 2, text: "b" } },
    { update_id: 9, message: { message_id: 3, text: "c" } },
  ];
  const source = new ScriptedUpdatesSource([{ result: updates }]);
  const { poller, offsets } = makePoller(source, {
    initialOffset: 7,
    onUpdate: async (update) => {
      order.push(`start:${update.update_id}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (update.update_id === 8) throw new Error("handler boom");
      order.push(`end:${update.update_id}`);
    },
  });
  poller.start();
  await waitFor(() => offsets.length === 3);
  await poller.stop();
  assert.deepEqual(order, ["start:7", "end:7", "start:8", "start:9", "end:9"]);
  assert.deepEqual(offsets, [8, 9, 10]);
  assert.equal(source.calls[0]!.offset, 7);
});

test("poller backs off on 409 conflicts and 401 auth failures", async () => {
  const conflict = new TelegramApiError({ kind: "api", method: "getUpdates", message: "terminated by other getUpdates", errorCode: 409, status: 409 });
  const source = new ScriptedUpdatesSource([{ error: conflict }, { error: conflict }, { result: [] }]);
  const { poller, sleeps } = makePoller(source);
  poller.start();
  await waitFor(() => source.calls.length >= 3);
  await poller.stop();
  assert.deepEqual(sleeps.slice(0, 2), [5000, 5000]);

  const unauthorized = new TelegramApiError({ kind: "api", method: "getUpdates", message: "Unauthorized", errorCode: 401, status: 401 });
  const authSource = new ScriptedUpdatesSource([{ error: unauthorized }, { result: [] }]);
  const auth = makePoller(authSource);
  auth.poller.start();
  await waitFor(() => authSource.calls.length >= 2);
  await auth.poller.stop();
  assert.deepEqual(auth.sleeps, [30_000]);
});

test("poller honours retry_after for 429 and exponential backoff for other errors", async () => {
  const limited = new TelegramApiError({ kind: "api", method: "getUpdates", message: "Too Many Requests", errorCode: 429, status: 429, retryAfter: 3 });
  const source = new ScriptedUpdatesSource([{ error: limited }, { result: [] }]);
  const { poller, sleeps } = makePoller(source);
  poller.start();
  await waitFor(() => source.calls.length >= 2);
  await poller.stop();
  assert.deepEqual(sleeps, [3000]);

  const broken = new ScriptedUpdatesSource([{ error: new Error("boom 1") }, { error: new Error("boom 2") }, { result: [] }]);
  const second = makePoller(broken);
  second.poller.start();
  await waitFor(() => broken.calls.length >= 3);
  await second.poller.stop();
  assert.deepEqual(second.sleeps, [1000, 2000]);
});

test("poller yields between empty timeout=0 polls and stops cleanly", async () => {
  const source = new ScriptedUpdatesSource([{ result: [] }, { result: [] }]);
  const { poller, sleeps } = makePoller(source, { pollTimeoutSec: 0 });
  poller.start();
  await waitFor(() => source.calls.length >= 2);
  await poller.stop();
  assert.equal(poller.isRunning, false);
  assert.deepEqual(sleeps.slice(0, 2), [200, 200]);
});
