import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BotStore,
  FORM_PREFIX,
  MemoryStorage,
  MODEL_POLL_PREFIX,
  OFFSET_KEY,
  POLL_PREFIX,
  RECENT_MODELS_KEY,
  RETRY_PREFIX,
  SESSION_PREFIX,
} from "../src/store.ts";
import type { FormPollRecord, ModelPollRecord, RetryPollRecord, SessionRecord } from "../src/types.ts";

function session(overrides: Partial<SessionRecord> & { sessionID: string }): SessionRecord {
  return {
    chatId: -100,
    threadId: 1,
    kind: "root",
    rootSessionID: overrides.sessionID,
    title: "Session",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function formPoll(overrides: Partial<FormPollRecord> & { pollId: string }): FormPollRecord {
  return {
    chatId: -100,
    threadId: 1,
    messageId: 10,
    formID: "form_1",
    sessionID: "ses_1",
    rootSessionID: "ses_1",
    fieldKey: "choice",
    mode: "single",
    valueType: "string",
    optionValues: ["a", "b"],
    optionLabels: ["A", "B"],
    createdAt: 1,
    ...overrides,
  };
}

function retryPoll(overrides: Partial<RetryPollRecord> & { pollId: string }): RetryPollRecord {
  return {
    chatId: -100,
    threadId: 1,
    messageId: 20,
    rootSessionID: "ses_1",
    targetSessionID: "ses_1",
    createdAt: 1,
    ...overrides,
  };
}

function modelPoll(overrides: Partial<ModelPollRecord> & { pollId: string }): ModelPollRecord {
  return {
    chatId: -100,
    threadId: 1,
    messageId: 30,
    rootSessionID: "ses_1",
    sessionID: "ses_1",
    models: [
      { id: "m1", providerID: "p1" },
      { id: "m2", providerID: "p2", variant: "high" },
    ],
    optionLabels: ["p1/m1", "p2/m2"],
    createdAt: 1,
    ...overrides,
  };
}

test("MemoryStorage paginates scans with after/limit", async () => {
  const storage = new MemoryStorage();
  for (let i = 0; i < 5; i++) await storage.set(`k/${i}`, { i });
  const first = await storage.scan({ prefix: "k/", limit: 2 });
  assert.deepEqual(first.entries.map((e) => e.key), ["k/0", "k/1"]);
  assert.equal(first.next, "k/1");
  const second = await storage.scan({ prefix: "k/", after: first.next, limit: 2 });
  assert.deepEqual(second.entries.map((e) => e.key), ["k/2", "k/3"]);
  const third = await storage.scan({ prefix: "k/", after: second.next, limit: 2 });
  assert.deepEqual(third.entries.map((e) => e.key), ["k/4"]);
  assert.equal(third.next, undefined);
  // Values are cloned, not shared.
  const value = (await storage.get("k/0")) as { i: number };
  value.i = 99;
  assert.equal(((await storage.get("k/0")) as { i: number }).i, 0);
});

test("BotStore persists and reloads sessions, polls, retry polls, progress and offset across pages", async () => {
  const storage = new MemoryStorage();
  // Force pagination with a small wrapper.
  const paged = Object.assign(Object.create(Object.getPrototypeOf(storage)), storage, {
    scan: async (options: { prefix: string; after?: string; limit?: number }) => storage.scan({ ...options, limit: 1 }),
  });
  const store = new BotStore(paged);
  await store.load();
  assert.equal(store.getOffset(), undefined);

  await store.setOffset(12345);
  await store.saveSession(session({ sessionID: "ses_root", title: "Root", agent: "build", directory: "E:/repo", topicName: "Root" }));
  await store.saveSession(session({ sessionID: "ses_child", kind: "child", threadId: 1, rootSessionID: "ses_root", agent: "explore" }));
  await store.saveSession(session({ sessionID: "ses_fork", kind: "fork", threadId: 2, rootSessionID: "ses_fork" }));
  await store.saveFormPoll(formPoll({ pollId: "p1" }));
  await store.saveRetryPoll(retryPoll({ pollId: "r1", errorType: "APIError", errorMessage: "boom" }));
  await store.saveFormProgress({ formID: "form_1", sessionID: "ses_1", answers: { a: "x", b: ["y"], c: true, d: 2 }, skipped: ["e"], updatedAt: 5 });

  const reloaded = new BotStore(paged);
  await reloaded.load();
  assert.equal(reloaded.getOffset(), 12345);
  assert.equal(reloaded.listSessions().length, 3);
  const root = reloaded.getSession("ses_root")!;
  assert.equal(root.title, "Root");
  assert.equal(root.agent, "build");
  assert.equal(root.directory, "E:/repo");
  assert.equal(root.topicName, "Root");
  assert.equal(reloaded.getSession("ses_child")?.kind, "child");
  assert.equal(reloaded.getSession("ses_child")?.rootSessionID, "ses_root");
  assert.equal(reloaded.getSession("ses_fork")?.kind, "fork");
  assert.equal(reloaded.getFormPoll("p1")?.optionValues[1], "b");
  assert.equal(reloaded.getRetryPoll("r1")?.errorType, "APIError");
  assert.deepEqual(reloaded.getFormProgress("form_1")?.answers, { a: "x", b: ["y"], c: true, d: 2 });
  assert.deepEqual(reloaded.getFormProgress("form_1")?.skipped, ["e"]);
});

test("invalid persisted entries are ignored", async () => {
  const storage = new MemoryStorage({
    [OFFSET_KEY]: -5,
    [`${SESSION_PREFIX}bad1`]: { sessionID: "x", chatId: "nope" },
    [`${SESSION_PREFIX}bad2`]: "garbage",
    [`${POLL_PREFIX}bad`]: { pollId: "bad", mode: "weird" },
    [`${RETRY_PREFIX}bad`]: { pollId: "bad" },
    [`${FORM_PREFIX}bad`]: { formID: "bad", sessionID: "s", answers: "no" },
    "other/key": { sessionID: "ignored" },
  });
  const store = new BotStore(storage);
  await store.load();
  assert.equal(store.getOffset(), undefined);
  assert.equal(store.listSessions().length, 0);
  assert.equal(store.listFormPolls().length, 0);
  assert.equal(store.listRetryPolls().length, 0);
  assert.equal(store.listFormProgress().length, 0);
});

test("thread ownership prefers root/fork owners over child records", async () => {
  const store = new BotStore(new MemoryStorage());
  await store.load();
  // Child saved before the root exists: child temporarily owns the thread.
  await store.saveSession(session({ sessionID: "ses_child", kind: "child", threadId: 10, rootSessionID: "ses_root", createdAt: 1 }));
  assert.equal(store.getByThread(-100, 10)?.sessionID, "ses_child");
  assert.equal(store.getTopicOwner("ses_child")?.sessionID, "ses_child");

  await store.saveSession(session({ sessionID: "ses_root", threadId: 10, createdAt: 5 }));
  assert.equal(store.getByThread(-100, 10)?.sessionID, "ses_root");
  assert.equal(store.getTopicOwner("ses_child")?.sessionID, "ses_root");
  assert.deepEqual(store.findChildren("ses_root").map((r) => r.sessionID), ["ses_child"]);

  // A fork gets its own thread.
  await store.saveSession(session({ sessionID: "ses_fork", kind: "fork", threadId: 11, createdAt: 6 }));
  assert.equal(store.getByThread(-100, 11)?.sessionID, "ses_fork");
  // Child of the fork belongs to the fork topic.
  await store.saveSession(session({ sessionID: "ses_fork_child", kind: "child", threadId: 11, rootSessionID: "ses_fork", createdAt: 7 }));
  assert.equal(store.getByThread(-100, 11)?.sessionID, "ses_fork");
  assert.equal(store.getTopicOwner("ses_fork_child")?.sessionID, "ses_fork");

  // Deleting the root hands ownership back to a remaining record.
  await store.deleteSession("ses_root");
  assert.equal(store.getByThread(-100, 10)?.sessionID, "ses_child");
  assert.equal(store.getSession("ses_root"), undefined);
});

test("form poll, retry poll and progress helpers", async () => {
  const store = new BotStore(new MemoryStorage());
  await store.load();
  await store.saveFormPoll(formPoll({ pollId: "p1", formID: "f1", fieldKey: "a" }));
  await store.saveFormPoll(formPoll({ pollId: "p2", formID: "f1", fieldKey: "b" }));
  await store.saveFormPoll(formPoll({ pollId: "p3", formID: "f2", sessionID: "ses_2" }));
  assert.deepEqual(store.listFormPollsByForm("f1").map((p) => p.pollId).sort(), ["p1", "p2"]);
  const p1 = store.getFormPoll("p1")!;
  p1.closed = true;
  await store.saveFormPoll(p1);
  assert.deepEqual(store.listFormPollsByForm("f1").map((p) => p.pollId), ["p2"]);
  assert.equal(store.listFormPollsBySession("ses_2").length, 1);
  await store.deleteFormPoll("p2");
  assert.equal(store.getFormPoll("p2"), undefined);

  await store.saveRetryPoll(retryPoll({ pollId: "r1", rootSessionID: "rootA", targetSessionID: "rootA" }));
  await store.saveRetryPoll(retryPoll({ pollId: "r2", rootSessionID: "rootA", targetSessionID: "childA" }));
  await store.saveRetryPoll(retryPoll({ pollId: "r3", rootSessionID: "rootB", targetSessionID: "rootB" }));
  assert.equal(store.listActiveRetryPolls("rootA").length, 2);
  const r1 = store.getRetryPoll("r1")!;
  r1.resolved = true;
  await store.saveRetryPoll(r1);
  assert.deepEqual(store.listActiveRetryPolls("rootA").map((p) => p.pollId), ["r2"]);
  assert.equal(store.listActiveRetryPolls().length, 2);
  await store.deleteRetryPoll("r2");
  assert.equal(store.getRetryPoll("r2"), undefined);

  await store.saveFormProgress({ formID: "f1", sessionID: "ses_1", answers: { a: "x" }, skipped: [], updatedAt: 1 });
  await store.deleteFormProgress("f1");
  assert.equal(store.getFormProgress("f1"), undefined);
  await store.deleteSession("missing-session");
  await store.deleteFormPoll("missing-poll");
  await store.deleteRetryPoll("missing-retry");
  await store.deleteFormProgress("missing-form");
});

test("BotStore works with a storage whose scan has no pagination", async () => {
  const storage = new MemoryStorage();
  await storage.set(`${SESSION_PREFIX}ses_1`, session({ sessionID: "ses_1" }));
  const store = new BotStore(storage);
  await store.load();
  assert.equal(store.getSession("ses_1")?.sessionID, "ses_1");
});

test("session records round-trip model and last user prompt fields", async () => {
  const storage = new MemoryStorage();
  const store = new BotStore(storage);
  await store.load();
  await store.saveSession(
    session({
      sessionID: "ses_meta",
      model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "max" },
      lastUserMessageID: "msg_tg_1_2",
      lastUserPrompt: "修复登录 bug",
    }),
  );
  const reloaded = new BotStore(storage);
  await reloaded.load();
  const record = reloaded.getSession("ses_meta")!;
  assert.deepEqual(record.model, { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "max" });
  assert.equal(record.lastUserMessageID, "msg_tg_1_2");
  assert.equal(record.lastUserPrompt, "修复登录 bug");
});

test("recent models dedupe by provider/id, move to front, cap at 10 and persist", async () => {
  const storage = new MemoryStorage();
  const store = new BotStore(storage);
  await store.load();
  await store.addRecentModel({ id: "m1", providerID: "p" }, "Model One", 100);
  await store.addRecentModel({ id: "m2", providerID: "p" }, "Model Two", 200);
  assert.deepEqual(store.getRecentModels().map((m) => m.id), ["m2", "m1"]);
  // Re-using m1 moves it to the front and updates its variant, keeping the name.
  await store.addRecentModel({ id: "m1", providerID: "p", variant: "high" }, undefined, 300);
  assert.deepEqual(store.getRecentModels().map((m) => m.id), ["m1", "m2"]);
  assert.equal(store.getRecentModels()[0]!.variant, "high");
  assert.equal(store.getRecentModels()[0]!.name, "Model One");
  assert.equal(store.getRecentModels()[0]!.usedAt, 300);
  for (let i = 0; i < 12; i++) await store.addRecentModel({ id: `x${i}`, providerID: "p" }, undefined, 400 + i);
  assert.equal(store.getRecentModels().length, 10);
  assert.equal(store.getRecentModels()[0]!.id, "x11");
  assert.equal(store.getRecentModels().some((m) => m.id === "m2"), false);

  const reloaded = new BotStore(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.getRecentModels().map((m) => m.id), store.getRecentModels().map((m) => m.id));
  const raw = (await storage.get(RECENT_MODELS_KEY)) as { models: unknown[] };
  assert.equal(raw.models.length, 10);
});

test("model polls persist, filter active polls and can be deleted", async () => {
  const storage = new MemoryStorage();
  const store = new BotStore(storage);
  await store.load();
  await store.saveModelPoll(modelPoll({ pollId: "mp1", rootSessionID: "rootA", sessionID: "rootA" }));
  await store.saveModelPoll(modelPoll({ pollId: "mp2", rootSessionID: "rootA", sessionID: "rootA" }));
  await store.saveModelPoll(modelPoll({ pollId: "mp3", rootSessionID: "rootB", sessionID: "rootB" }));
  assert.equal(store.getModelPoll("mp2")?.models[1]?.variant, "high");
  assert.deepEqual(store.listActiveModelPolls("rootA").map((p) => p.pollId).sort(), ["mp1", "mp2"]);
  assert.equal(store.listActiveModelPolls().length, 3);

  const reloaded = new BotStore(storage);
  await reloaded.load();
  assert.equal(reloaded.getModelPoll("mp3")?.optionLabels[0], "p1/m1");
  const mp1 = reloaded.getModelPoll("mp1")!;
  mp1.resolved = true;
  await reloaded.saveModelPoll(mp1);
  assert.deepEqual(reloaded.listActiveModelPolls("rootA").map((p) => p.pollId), ["mp2"]);
  await reloaded.deleteModelPoll("mp2");
  assert.equal(reloaded.getModelPoll("mp2"), undefined);
  assert.equal(reloaded.listActiveModelPolls("rootA").length, 0);

  // Invalid persisted model polls are ignored.
  const bad = new MemoryStorage({
    [`${MODEL_POLL_PREFIX}bad1`]: { pollId: "bad1", chatId: -100, threadId: 1, messageId: 2, rootSessionID: "s", sessionID: "s", models: "nope", optionLabels: [] },
    [`${MODEL_POLL_PREFIX}bad2`]: "garbage",
  });
  const badStore = new BotStore(bad);
  await badStore.load();
  assert.equal(badStore.listModelPolls().length, 0);
});
