import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import plugin from "../src/index.ts";
import { ConfigError } from "../src/config.ts";
import { CHAT_ID, USER_ID } from "./helpers.ts";

type HostCtx = Parameters<typeof plugin.setup>[0];

class EventFeed {
  private queue: unknown[] = [];
  private waiter: (() => void) | undefined;
  private closed = false;

  push(event: unknown): void {
    this.queue.push(event);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.();
  }

  async *subscribe(signal?: AbortSignal): AsyncGenerator<unknown> {
    while (!this.closed && !signal?.aborted) {
      if (this.queue.length > 0) {
        yield this.queue.shift();
        continue;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        if (signal) signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
}

function makeHostCtx(feed: EventFeed, directory = "E:\\proj-a"): HostCtx {
  const storage = new Map<string, unknown>();
  return {
    options: {
      enabled: true,
      chatId: CHAT_ID,
      botToken: "123456:INTEGRATION_TOKEN",
      allowedUserIds: [USER_ID],
      logLevel: "silent",
      syncActiveOnConnect: false,
      opencodeUrl: "http://127.0.0.1:1",
      opencodePassword: "test-password",
      pollTimeoutSec: 30,
      toolFlushDelayMs: 20,
    },
    location: { directory },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
      },
      remove: async (key: string) => {
        storage.delete(key);
      },
      scan: async (options: { prefix: string }) => ({
        entries: [...storage.entries()]
          .filter(([key]) => key.startsWith(options.prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    event: {
      subscribe: (options?: { signal?: AbortSignal }) => feed.subscribe(options?.signal),
    },
    session: {},
    permission: {},
  } as unknown as HostCtx;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor timed out");
}

test("plugin default export has the expected id and setup function", () => {
  assert.equal(plugin.id, "telegram-bot");
  assert.equal(typeof plugin.setup, "function");
});

test("plugin.setup returns undefined without touching anything when disabled", async () => {
  const result = await plugin.setup({ options: { enabled: false } } as unknown as HostCtx);
  assert.equal(result, undefined);
});

test("plugin.setup throws ConfigError for invalid configuration without leaking the token", async () => {
  const ctx = {
    options: {
      enabled: true,
      chatId: CHAT_ID,
      botToken: "123456:SUPER_SECRET_TOKEN",
      allowedUserIds: [],
      logLevel: "silent",
    },
  } as unknown as HostCtx;
  await assert.rejects(
    async () => {
      await plugin.setup(ctx);
    },
    (error: unknown) => {
      assert.ok(error instanceof ConfigError, `expected ConfigError, got ${String(error)}`);
      assert.ok(!(error as Error).message.includes("SUPER_SECRET_TOKEN"));
      return true;
    },
  );
});

test("plugin.setup shares one runtime across locations and stops it after the last cleanup", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let nextMessageId = 100;
  let getUpdatesCalls = 0;
  let getUpdatesAborted = 0;

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ method, body });
    const json = (result: unknown) =>
      new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });

    switch (method) {
      case "getMe":
        return json({ id: 999, is_bot: true, username: "IntegrationBot" });
      case "getUpdates": {
        getUpdatesCalls += 1;
        const signal = init?.signal;
        return await new Promise<Response>((_, reject) => {
          const abort = () => {
            getUpdatesAborted += 1;
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      }
      case "createForumTopic":
        return json({ message_thread_id: 55 });
      case "sendMessage":
        return json({
          message_id: ++nextMessageId,
          chat: { id: body.chat_id },
          message_thread_id: body.message_thread_id,
          text: body.text,
        });
      case "sendRichMessage":
        return json({
          message_id: ++nextMessageId,
          chat: { id: body.chat_id },
          message_thread_id: body.message_thread_id,
          rich_message: body.rich_message,
        });
      case "sendPoll":
        return json({
          message_id: ++nextMessageId,
          chat: { id: body.chat_id },
          message_thread_id: body.message_thread_id,
          poll: { id: `poll_${nextMessageId}`, question: body.question, options: [], is_closed: false },
        });
      default:
        return json(true);
    }
  };

  (globalThis as { fetch: typeof fetch }).fetch = fakeFetch as unknown as typeof fetch;

  const feed = new EventFeed();
  const sendsText = (call: { method: string; body: Record<string, unknown> }, text: string) =>
    (call.method === "sendMessage" && call.body.text === text) ||
    (call.method === "sendRichMessage" && (call.body.rich_message as { markdown?: string } | undefined)?.markdown === text);
  let cleanup1: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  let cleanup2: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  try {
    cleanup1 = await plugin.setup(makeHostCtx(feed, "E:\\proj-a"));
    if (typeof cleanup1 !== "function") throw new Error("expected setup to return a cleanup function");
    cleanup2 = await plugin.setup(makeHostCtx(feed, "E:\\proj-b"));
    if (typeof cleanup2 !== "function") throw new Error("expected setup to return a cleanup function");

    // Events from the single shared OpenCode stream are mirrored to Telegram.
    feed.push({ type: "session.created", data: { sessionID: "ses_int", title: "集成测试", agent: "build" } });
    feed.push({ type: "session.text.ended", data: { sessionID: "ses_int", assistantMessageID: "m1", ordinal: 1, text: "集成输出" } });

    await waitFor(() => calls.some((call) => sendsText(call, "集成输出")));
    const topicCalls = calls.filter((call) => call.method === "createForumTopic");
    assert.equal(topicCalls.length, 1, "only one runtime/topic is created across both locations");
    assert.equal(topicCalls[0]!.body.chat_id, CHAT_ID);
    assert.equal(topicCalls[0]!.body.name, "集成测试");
    const output = calls.find((call) => sendsText(call, "集成输出"));
    assert.ok(output);
    assert.equal(output.method, "sendRichMessage");
    assert.equal(output.body.message_thread_id, 55);
    await waitFor(() => calls.some((call) => call.method === "getMe"));
    assert.equal(getUpdatesCalls, 1, "one shared Telegram poller");

    // Releasing one location keeps the shared runtime alive.
    await cleanup1();
    await cleanup1(); // idempotent
    feed.push({ type: "session.text.ended", data: { sessionID: "ses_int", assistantMessageID: "m2", ordinal: 2, text: "第二个位置仍在运行" } });
    await waitFor(() => calls.some((call) => sendsText(call, "第二个位置仍在运行")));
    assert.equal(getUpdatesAborted, 0, "poller must stay running while another location is attached");

    // Releasing the last location stops the poller and the event loop.
    await cleanup2();
    await cleanup2(); // idempotent
    await waitFor(() => getUpdatesAborted === 1);

    feed.push({ type: "session.text.ended", data: { sessionID: "ses_int", assistantMessageID: "m3", ordinal: 3, text: "不应再发送" } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(!calls.some((call) => sendsText(call, "不应再发送")));
  } finally {
    if (typeof cleanup2 === "function") await cleanup2();
    if (typeof cleanup1 === "function") await cleanup1();
    feed.close();
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
  }
});

test("plugin.setup replaces a runtime from an older build after a hot reload", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let nextMessageId = 300;
  let getUpdatesCalls = 0;
  let getUpdatesAborted = 0;

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ method, body });
    const json = (result: unknown) =>
      new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });

    switch (method) {
      case "getMe":
        return json({ id: 999, is_bot: true, username: "ReloadBot" });
      case "getUpdates": {
        getUpdatesCalls += 1;
        const signal = init?.signal;
        return await new Promise<Response>((_, reject) => {
          const abort = () => {
            getUpdatesAborted += 1;
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      }
      case "createForumTopic":
        return json({ message_thread_id: 77 });
      case "sendMessage":
      case "sendRichMessage":
        return json({
          message_id: ++nextMessageId,
          chat: { id: body.chat_id },
          message_thread_id: body.message_thread_id,
          text: body.text,
        });
      default:
        return json(true);
    }
  };

  (globalThis as { fetch: typeof fetch }).fetch = fakeFetch as unknown as typeof fetch;

  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const tempDir = mkdtempSync(path.join(projectRoot, ".reload-"));
  const entryUrl = pathToFileURL(path.join(tempDir, "index.ts")).href;
  const srcDir = path.join(projectRoot, "src");
  for (const name of readdirSync(srcDir)) {
    cpSync(path.join(srcDir, name), path.join(tempDir, name), { recursive: true });
  }

  const oldFeed = new EventFeed();
  const newFeed = new EventFeed();
  let oldCleanupA: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  let oldCleanupB: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  let sameCleanupA: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  let newCleanupA: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  let newCleanupB: Awaited<ReturnType<typeof plugin.setup>> | undefined;
  try {
    // Build A: the initial plugin files.
    const buildA = (await import(entryUrl)).default as typeof plugin;
    oldCleanupA = await buildA.setup(makeHostCtx(oldFeed, "E:\\old-a"));
    oldCleanupB = await buildA.setup(makeHostCtx(oldFeed, "E:\\old-b"));
    if (typeof oldCleanupA !== "function" || typeof oldCleanupB !== "function") throw new Error("expected cleanup functions");
    await waitFor(() => getUpdatesCalls === 1);
    await waitFor(() => calls.filter((call) => call.method === "getMe").length === 1);

    // OpenCode re-imports the module graph per location. A fresh evaluation of
    // the same files must reuse the existing runtime instead of replacing it.
    const sameBuild = (await import(`${entryUrl}?reload=same`)).default as typeof plugin;
    assert.notEqual(sameBuild, buildA, "the query string forces a fresh module evaluation");
    await oldCleanupA();
    oldCleanupA = undefined;
    sameCleanupA = await sameBuild.setup(makeHostCtx(oldFeed, "E:\\old-a"));
    if (typeof sameCleanupA !== "function") throw new Error("expected cleanup function");
    assert.equal(getUpdatesCalls, 1, "a re-import of the same build reuses the runtime");
    assert.equal(calls.filter((call) => call.method === "getMe").length, 1, "no runtime is created for the same build");
    assert.equal(getUpdatesAborted, 0, "the shared poller keeps running");

    // Build B: change a plugin file on disk, then re-import like OpenCode does.
    appendFileSync(path.join(tempDir, "gateway.ts"), "\n// build B\n");
    const buildB = (await import(`${entryUrl}?reload=changed`)).default as typeof plugin;
    assert.notEqual(buildB, sameBuild);

    // Location A: old cleanup runs first, then the new build's setup.
    await sameCleanupA();
    sameCleanupA = undefined;
    newCleanupA = await buildB.setup(makeHostCtx(newFeed, "E:\\old-a"));
    if (typeof newCleanupA !== "function") throw new Error("expected cleanup function");

    await waitFor(() => getUpdatesAborted === 1);
    await waitFor(() => getUpdatesCalls === 2);
    await waitFor(() => calls.filter((call) => call.method === "getMe").length === 2);

    // Location B joins the new runtime while the old build still holds refs.
    newCleanupB = await buildB.setup(makeHostCtx(newFeed, "E:\\old-b"));
    if (typeof newCleanupB !== "function") throw new Error("expected cleanup function");
    assert.equal(getUpdatesCalls, 2, "the second location of the new build reuses the new runtime");
    assert.equal(calls.filter((call) => call.method === "getMe").length, 2, "no third runtime is created");

    // Remaining cleanup of the old build must not touch the new runtime.
    await oldCleanupB();
    oldCleanupB = undefined;
    assert.equal(getUpdatesAborted, 1, "the old poller stays stopped");
    assert.equal(getUpdatesCalls, 2, "the new poller is not restarted");

    // The old event loop is stopped; the new runtime handles events.
    oldFeed.push({ type: "session.created", data: { sessionID: "ses_stale", title: "旧运行时不应处理", agent: "build" } });
    newFeed.push({ type: "session.created", data: { sessionID: "ses_reload", title: "热重载", agent: "build" } });
    newFeed.push({ type: "session.shell.started", data: { sessionID: "ses_reload", shell: { id: "sh_reload", command: "echo hi" } } });
    await waitFor(() => calls.some((call) => call.method === "sendMessage" && String(call.body.text ?? "").startsWith("🐚 Shell 开始")));
    const shell = calls.find((call) => call.method === "sendMessage" && String(call.body.text ?? "").startsWith("🐚 Shell 开始"));
    assert.ok(shell);
    assert.equal(shell.body.disable_notification, true);
    assert.equal(shell.body.message_thread_id, 77);
    assert.ok(!calls.some((call) => call.method === "createForumTopic" && call.body.name === "旧运行时不应处理"));
    assert.equal(calls.filter((call) => call.method === "createForumTopic").length, 1, "only the new runtime creates the topic");

    // Releasing one new location keeps the new runtime alive; the last one stops it.
    await newCleanupA();
    newCleanupA = undefined;
    newFeed.push({ type: "session.text.ended", data: { sessionID: "ses_reload", assistantMessageID: "m1", ordinal: 1, text: "新运行时仍在运行" } });
    await waitFor(() =>
      calls.some(
        (call) =>
          call.method === "sendRichMessage" &&
          (call.body.rich_message as { markdown?: string } | undefined)?.markdown === "新运行时仍在运行",
      ),
    );
    assert.equal(getUpdatesAborted, 1);
    await newCleanupB();
    newCleanupB = undefined;
    await waitFor(() => getUpdatesAborted === 2);
  } finally {
    if (typeof newCleanupB === "function") await newCleanupB();
    if (typeof newCleanupA === "function") await newCleanupA();
    if (typeof sameCleanupA === "function") await sameCleanupA();
    if (typeof oldCleanupB === "function") await oldCleanupB();
    if (typeof oldCleanupA === "function") await oldCleanupA();
    oldFeed.close();
    newFeed.close();
    rmSync(tempDir, { recursive: true, force: true });
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
  }
});
