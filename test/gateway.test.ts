import test from "node:test";
import assert from "node:assert/strict";
import { Gateway } from "../src/gateway.ts";
import { MemoryStorage } from "../src/store.ts";
import { TelegramApiError } from "../src/telegram.ts";
import type { BotConfig, OpenCodeEvent } from "../src/types.ts";
import {
  CHAT_ID,
  FakeOpenCode,
  FakeTelegram,
  THREAD_ID,
  USER_ID,
  makeConfig,
  makeLogger,
  messageUpdate,
  pollAnswerUpdate,
  type FakeOpenCodeOptions,
  type FakeTelegramOptions,
} from "./helpers.ts";

function ev(type: string, data: Record<string, unknown> = {}, extra: Partial<OpenCodeEvent> = {}): OpenCodeEvent {
  return { type, data, ...extra };
}

async function setup(
  options: {
    config?: Partial<BotConfig>;
    storage?: MemoryStorage;
    opencode?: FakeOpenCodeOptions;
    telegram?: FakeTelegramOptions;
    log?: string[];
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
) {
  const log = options.log ?? [];
  const telegram = new FakeTelegram({ ...(options.telegram ?? {}), log });
  const opencode = new FakeOpenCode({ ...(options.opencode ?? {}), log });
  const config = makeConfig(options.config ?? {});
  const { logger, lines } = makeLogger();
  const sleeps: number[] = [];
  const sleep = options.sleep ?? (async (ms: number) => {
    sleeps.push(ms);
  });
  const gateway = new Gateway({
    config,
    telegram,
    opencode,
    storage: options.storage ?? new MemoryStorage(),
    logger,
    botUsername: "testbot",
    sleep,
    now: options.now,
  });
  await gateway.init();
  return { gateway, telegram, opencode, config, logger, lines, log, sleeps };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

test("Chinese and English gateways isolate menus, status, polls and shell entities", async () => {
  const [en, zh] = await Promise.all([setup({ config: { language: "en-US" } }), setup()]);
  assert.equal(en.telegram.commandSets[0]!.find(c => c.command === "new")?.description, "Create a session in a workspace");
  const sessionID = "ses_i18n";
  const title = "测试 {1} $&";
  await Promise.all([en, zh].map(async ctx => {
    const { threadId } = await createRoot(ctx, sessionID, { title });
    await ctx.gateway.handleUpdate(messageUpdate(1, "/status", { threadId }));
  }));
  assert.match(zh.telegram.lastText()!.text, /会话状态/);
  assert.ok(en.telegram.lastText()!.text.includes(`Session: ${title} · ${sessionID}`));
  assert.match(en.telegram.lastText()!.text, /Context: Not reported yet/);
  await en.gateway.handleUpdate(messageUpdate(2, "/settings", { threadId: 1 }));
  assert.deepEqual(en.telegram.lastText()!.replyMarkup?.inline_keyboard[0]?.[0], {
    text: "📨 Tool messages", callback_data: "settings:send:0",
  });
  await en.gateway.handleEvent(ev("permission.asked", { sessionID, id: "p1", action: "read", resources: ["中文.txt"] }));
  assert.deepEqual(en.telegram.polls[0]?.options, ["Allow once", "Reject"]);
  assert.match(en.telegram.polls[0]!.question, /中文\.txt/);
  await en.gateway.handleEvent(ev("session.shell.ended", {
    sessionID, shell: { id: "sh", command: "echo 中文", status: "exited", exit: 0 }, output: { output: "中文 🔧 {0}" },
  }));
  const sent = en.telegram.lastText()!;
  assert.match(sent.text, /Shell finished/);
  assert.deepEqual(sent.entities?.map(e => sent.text.slice(e.offset, e.offset + e.length)), ["echo 中文", "中文 🔧 {0}"]);
});

test("/new prompts in General, validates the directory and maps the created session only once", async () => {
  const ctx = await setup();
  const dirs: string[] = [];
  Object.assign(ctx.opencode, { createSession: async (directory: string) => {
    dirs.push(directory);
    return { id: "ses_new", title: "workspace" };
  } });
  const general = { threadId: 1 };
  await ctx.gateway.handleUpdate(messageUpdate(1, "/new@testbot", general));
  assert.match(ctx.telegram.lastText()!.text, /工作区绝对路径/);
  await ctx.gateway.handleUpdate(messageUpdate(2, process.cwd(), { ...general, userId: USER_ID + 999 }));
  await ctx.gateway.handleUpdate(messageUpdate(3, "relative/path", general));
  assert.equal(dirs.length, 0);
  await ctx.gateway.handleUpdate(messageUpdate(4, `"${process.cwd()}"`, general));
  await ctx.gateway.handleEvent(ev("session.created", { sessionID: "ses_new", title: "workspace" }));
  assert.deepEqual(dirs, [process.cwd()]);
  assert.equal(ctx.telegram.topics.length, 1);
  await ctx.gateway.handleUpdate(messageUpdate(5, "hello", { threadId: ctx.telegram.topics[0]!.threadId }));
  assert.equal(ctx.opencode.prompts[0]?.sessionID, "ses_new");
});

test("/new can be cancelled or given a path directly without steering the current topic", async () => {
  const ctx = await setup();
  const { threadId } = await createRoot(ctx, "ses_current");
  const dirs: string[] = [];
  Object.assign(ctx.opencode, { createSession: async (directory: string) => {
    dirs.push(directory);
    return { id: "ses_other" };
  } });
  await ctx.gateway.handleUpdate(messageUpdate(1, "/new", { threadId }));
  await ctx.gateway.handleUpdate(messageUpdate(2, "/cancel", { threadId }));
  assert.match(ctx.telegram.lastText()!.text, /已取消新建/);
  await ctx.gateway.handleUpdate(messageUpdate(3, `/new@otherbot ${process.cwd()}`, { threadId }));
  await ctx.gateway.handleUpdate(messageUpdate(4, `/new ${process.cwd()}`, { threadId }));
  assert.deepEqual(dirs, [process.cwd()]);
  assert.equal(ctx.telegram.topics.length, 2);
  assert.deepEqual(ctx.opencode.interrupts, []);
  assert.deepEqual(ctx.opencode.prompts, []);
});

test("permission approval is scoped to the child, authorized, single-use and deduplicated", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_perm");
  await createChild(ctx, "ses_perm", "ses_sub", { agent: "explore" });
  const request = { id: "p1", sessionID: "ses_sub", action: "read", resources: ["a.txt"] };
  ctx.opencode.permissions.set(request.sessionID, [request]);
  await ctx.gateway.handleEvent(ev("permission.asked", request));
  await ctx.gateway.handleEvent(ev("permission.asked", request));
  assert.equal(ctx.telegram.polls.length, 1);
  const poll = ctx.telegram.polls[0]!;
  assert.equal(poll.threadId, root.threadId);
  assert.match(poll.question, /explore.*read.*a\.txt/s);
  assert.equal(poll.isAnonymous, false);
  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [0], USER_ID + 999));
  await ctx.gateway.handleUpdate(pollAnswerUpdate(2, poll.pollId, []));
  assert.equal(ctx.opencode.permissionReplies.length, 0);
  await ctx.gateway.handleUpdate(pollAnswerUpdate(3, poll.pollId, [0]));
  await ctx.gateway.handleUpdate(pollAnswerUpdate(4, poll.pollId, [1]));
  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID: "ses_sub", requestID: "p1", decision: "once" }]);
  assert.equal(ctx.telegram.stoppedPolls.length, 1);
});

test("permission polls reject explicitly and ignore already settled requests", async () => {
  const ctx = await setup();
  const sessionID = "ses_perms";
  await createRoot(ctx, sessionID);
  const requests = ["a", "b", "c"].map(id => ({ id, sessionID, action: "edit", resources: [id] }));
  ctx.opencode.permissions.set(sessionID, [requests[0]!]);
  for (const request of requests) await ctx.gateway.handleEvent(ev("permission.asked", request));
  await ctx.gateway.handleEvent(ev("permission.replied", { sessionID, requestID: "b", reply: "once" }));
  for (const [i, poll] of ctx.telegram.polls.entries()) await ctx.gateway.handleUpdate(pollAnswerUpdate(i + 1, poll.pollId, [i === 0 ? 1 : 0]));
  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID, requestID: "a", decision: "reject" }]);
  assert.equal(ctx.telegram.stoppedPolls.length, 3);
});

test("status uses only the last context step including cached tokens and resets after compaction", async () => {
  const ctx = await setup();
  const model = { providerID: "p", id: "model" };
  const { threadId } = await createRoot(ctx, "ses_usage", { model });
  ctx.opencode.models = [{ ...model, contextLimit: 10000 }];
  ctx.opencode.contexts.set("ses_usage", [
    { type: "assistant", tokens: { input: 8000 } },
    { type: "assistant", tokens: { input: 900, output: 50, reasoning: 50, cache: { read: 700, write: 300 } } },
  ]);
  await ctx.gateway.handleUpdate(messageUpdate(1, "/status", { threadId }));
  assert.match(ctx.telegram.lastText()!.text, /上下文: 2,000 \/ 10,000 tokens（20\.0%）/);
  ctx.opencode.contexts.get("ses_usage")!.push({ type: "compaction" });
  await ctx.gateway.handleUpdate(messageUpdate(2, "/status", { threadId }));
  assert.match(ctx.telegram.lastText()!.text, /压缩后待更新/);
});

async function createRoot(
  ctx: Ctx,
  sessionID: string,
  options: { title?: string; agent?: string; directory?: string; model?: { id: string; providerID: string; variant?: string } } = {},
) {
  await ctx.gateway.handleEvent(
    ev("session.created", {
      sessionID,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(options.directory !== undefined ? { location: { directory: options.directory } } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
    }),
  );
  const topic = ctx.telegram.topics[ctx.telegram.topics.length - 1];
  assert.ok(topic, "expected a topic to be created");
  return topic;
}

async function createChild(
  ctx: Ctx,
  parentID: string,
  sessionID: string,
  options: { title?: string; agent?: string } = {},
) {
  await ctx.gateway.handleEvent(
    ev("session.created", {
      sessionID,
      parentID,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
    }),
  );
}

function readTool(sessionID: string, messageID: string, id: string, path: string, inputKey = "path") {
  return [
    ev("session.tool.input.started", { sessionID, assistantMessageID: messageID, id, name: "read" }),
    ev("session.tool.called", { sessionID, assistantMessageID: messageID, id, input: { [inputKey]: path } }),
    ev("session.tool.success", { sessionID, assistantMessageID: messageID, id, content: "ok", executed: true, native: true }),
  ];
}

// ---------------------------------------------------------------------------
// Topics and session records
// ---------------------------------------------------------------------------

function missingTopic(method = "sendMessage", description = "Bad Request: message thread not found") {
  return new TelegramApiError({ kind: "api", method, status: 400, errorCode: 400, description, message: description });
}

test("one missing topic moves the running child and root, retries Markdown and survives restart", async () => {
  const storage = new MemoryStorage();
  const ctx = await setup({ storage, opencode: { active: ["child"] } });
  const old = await createRoot(ctx, "root", { title: "Keep title", directory: "D:/repo", agent: "plan" });
  await createChild(ctx, "root", "child", { agent: "explore" });
  const rich = ctx.telegram.sendRichMarkdown.bind(ctx.telegram);
  ctx.telegram.sendRichMarkdown = async (chat, thread, ...args) => {
    if (thread === old.threadId) throw missingTopic("sendRichMessage");
    return rich(chat, thread, ...args);
  };
  await Promise.all(["child", "root"].map(sessionID => ctx.gateway.handleEvent(ev("session.text.ended", { sessionID, text: sessionID }))));
  assert.equal(ctx.telegram.topics.length, 2);
  const next = ctx.telegram.topics[1]!;
  assert.equal(next.name, old.name);
  assert.deepEqual(ctx.telegram.richTexts.map(x => x.threadId), [next.threadId, next.threadId]);
  assert.match(ctx.telegram.richTexts[0]!.markdown, /child/);
  await ctx.gateway.shutdown();
  const restored = await setup({ storage });
  await restored.gateway.handleEvent(ev("session.text.ended", { sessionID: "child", text: "after restart" }));
  assert.equal(restored.telegram.lastText()!.threadId, next.threadId);
  await restored.gateway.handleUpdate(messageUpdate(1, "old", { threadId: old.threadId }));
  await restored.gateway.handleUpdate(messageUpdate(2, "continue", { threadId: next.threadId }));
  assert.deepEqual(restored.opencode.prompts.map(p => p.sessionID), ["root"]);
  assert.equal(restored.telegram.topics.length, 0);
});

test("deleted topic recovery retries permission polls in the new topic and validates replies", async () => {
  const ctx = await setup({ opencode: { active: ["root"] } });
  const old = await createRoot(ctx, "root");
  const poll = ctx.telegram.sendPoll.bind(ctx.telegram);
  ctx.telegram.sendPoll = async params => {
    if (params.threadId === old.threadId) throw missingTopic("sendPoll");
    return poll(params);
  };
  const request = { sessionID: "root", id: "p1", action: "read" };
  ctx.opencode.permissions.set("root", [request]);
  await ctx.gateway.handleEvent(ev("permission.asked", request));
  assert.equal(ctx.telegram.polls[0]!.threadId, ctx.telegram.topics[1]!.threadId);
  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, ctx.telegram.polls[0]!.pollId, [0]));
  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID: "root", requestID: "p1", decision: "once" }]);
});

test("recovery requires a missing thread and active owner, and throttles repeated failures", async () => {
  let now = 1000;
  const ctx = await setup({ now: () => now, config: { richMessages: false } });
  await createRoot(ctx, "root");
  let failure: Error = missingTopic();
  ctx.telegram.sendText = async () => { throw failure; };
  const send = () => ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "root", text: "test" }));
  ctx.opencode.active = ["unrelated"];
  await send();
  ctx.opencode.active = ["root"];
  for (failure of [new Error("timeout"), missingTopic("sendMessage", "Bad Request: TOPIC_CLOSED"), missingTopic("sendMessage", "not enough rights")]) await send();
  assert.equal(ctx.telegram.topics.length, 1);
  failure = missingTopic();
  await send();
  await send();
  assert.equal(ctx.telegram.topics.length, 2);
  now += 61000;
  await send();
  assert.equal(ctx.telegram.topics.length, 3);
});

test("session.created creates a topic with intro text and ignores duplicates", async () => {
  const ctx = await setup();
  await ctx.gateway.handleEvent(
    ev("session.created", {
      sessionID: "ses_root_1",
      title: "修复登录\nbug",
      agent: "build",
      location: { directory: "E:\\proj" },
    }),
  );
  assert.equal(ctx.telegram.topics.length, 1);
  assert.deepEqual(ctx.telegram.topics[0], { chatId: CHAT_ID, name: "修复登录 bug", threadId: 101 });
  assert.equal(ctx.telegram.texts.length, 1);
  assert.deepEqual(ctx.telegram.texts[0], {
    chatId: CHAT_ID,
    threadId: 101,
    text: "🆕 已为 OpenCode 会话创建话题\n修复登录\nbug\n目录: E:\\proj\n代理: build",
  });

  // A duplicate created event only enriches the record and never opens a second topic.
  await ctx.gateway.handleEvent(
    ev("session.created", { sessionID: "ses_root_1", title: "另一个标题", agent: "plan" }),
  );
  assert.equal(ctx.telegram.topics.length, 1);
  assert.equal(ctx.telegram.texts.length, 1);

  // Events without a title use a short-id fallback for the topic and intro.
  await ctx.gateway.handleEvent(ev("session.created", { sessionID: "ses_abc123" }));
  assert.equal(ctx.telegram.topics.length, 2);
  assert.equal(ctx.telegram.topics[1]!.name, "OpenCode 会话 abc123");
  assert.equal(
    ctx.telegram.lastText()!.text,
    "🆕 已为 OpenCode 会话创建话题\n会话 abc123",
  );
});

test("topic creation retries with a fallback name after a Telegram 400", async () => {
  const ctx = await setup({
    telegram: {
      failCreateTopic: (_name, attempt) =>
        attempt === 1
          ? new TelegramApiError({
              kind: "api",
              method: "createForumTopic",
              message: "Bad Request: invalid topic name",
              errorCode: 400,
              status: 400,
            })
          : undefined,
    },
  });
  await ctx.gateway.handleEvent(ev("session.created", { sessionID: "ses_retry_name", title: "复杂标题" }));
  assert.equal(ctx.telegram.topics.length, 1);
  assert.equal(ctx.telegram.topics[0]!.name, "OpenCode 会话 y_name");
  assert.equal(ctx.telegram.textContents()[0], "🆕 已为 OpenCode 会话创建话题\n复杂标题");
});

test("session.renamed edits the topic name, and session.deleted removes routing", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_rename", { title: "旧标题" });
  await ctx.gateway.handleUpdate(messageUpdate(1, "继续", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, 1);

  await ctx.gateway.handleEvent(ev("session.renamed", { sessionID: "ses_rename", title: "新标题" }));
  assert.deepEqual(ctx.telegram.topicEdits, [{ chatId: CHAT_ID, threadId: root.threadId, name: "新标题" }]);
  // Renaming to the same effective topic name does not call editForumTopic again.
  await ctx.gateway.handleEvent(ev("session.renamed", { sessionID: "ses_rename", title: "新标题" }));
  assert.equal(ctx.telegram.topicEdits.length, 1);

  await ctx.gateway.handleEvent(ev("session.deleted", { sessionID: "ses_rename" }));
  const promptsBefore = ctx.opencode.prompts.length;
  await ctx.gateway.handleUpdate(messageUpdate(2, "删除后的消息", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, promptsBefore, "deleted sessions no longer accept steering");
  assert.equal(ctx.opencode.interrupts.length, 1);
});

test("child sessions share the parent topic with subagent prefixes and ignore inbox prompts", async () => {
  const ctx = await setup({ config: { toolFlushDelayMs: 15 } });
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  ctx.opencode.addSession({ id: "ses_child", parentID: "ses_root", title: "探索任务", agent: "explore" });
  await createChild(ctx, "ses_root", "ses_child", { title: "探索任务", agent: "explore" });
  assert.equal(ctx.telegram.topics.length, 1, "children must not create topics");

  // Assistant text from the child is prefixed with the subagent label.
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_child", assistantMessageID: "m1", ordinal: 1, text: "子代理输出" }));
  assert.deepEqual(ctx.telegram.lastText(), {
    chatId: CHAT_ID,
    threadId: root.threadId,
    text: "🤖 子代理（explore）\n子代理输出",
  });

  // Child inbox prompts are not mirrored as user messages.
  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_child",
      inboxID: "in_child",
      item: { type: "user", payload: { text: "内部提示" }, delivery: "steer" },
    }),
  );
  assert.ok(!ctx.telegram.textContents().includes("👤 用户\n内部提示"));

  // Tool batches and completion summaries carry the subagent label.
  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_child" }, { created: 1000 }));
  for (const event of readTool("ses_child", "m2", "t1", "src/child.ts")) await ctx.gateway.handleEvent(event);
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_child" }, { created: 1500 }));
  const contents = ctx.telegram.textContents();
  assert.ok(contents.includes("🔧 工具活动\n📖 读取: [explore] src/child.ts"));
  assert.ok(contents.includes("📝 本轮文件活动 · 子代理 explore\n\n📖 读取 1 次 · 1 个文件\nsrc/child.ts"));
  assert.ok(contents.includes("✅ 完成 · 500ms · 子代理 explore\n📖 读取 1 次 · 1 个文件"));
});

test("session.created with fork metadata opens a new topic and notes the fork in the parent", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  await ctx.gateway.handleEvent(
    ev("session.created", {
      sessionID: "ses_fork",
      parentID: "ses_root",
      title: "分叉会话",
      metadata: { fork: { sessionID: "ses_root", boundary: 1 } },
    }),
  );
  assert.equal(ctx.telegram.topics.length, 2);
  const forkTopic = ctx.telegram.topics[1]!;
  assert.equal(forkTopic.name, "分叉会话");
  assert.ok(forkTopic.threadId !== root.threadId);
  const forkIntro = ctx.telegram.texts.find((item) => item.threadId === forkTopic.threadId);
  assert.ok(forkIntro);
  assert.equal(forkIntro.text, "🍴 已为分叉会话创建话题\n分叉会话");
  assert.ok(
    ctx.telegram.texts.some((item) => item.threadId === root.threadId && item.text === "🍴 会话已分叉到新话题：分叉会话"),
  );

  // Output for the fork goes to the new topic, not the parent topic.
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_fork", text: "分叉输出" }));
  const forkOutput = ctx.telegram.texts.find((item) => item.text === "分叉输出");
  assert.ok(forkOutput);
  assert.equal(forkOutput.threadId, forkTopic.threadId);
});

test("session.forked converts an existing child into a fork topic", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  await createChild(ctx, "ses_root", "ses_kid", { title: "子任务", agent: "explore" });
  ctx.opencode.addSession({
    id: "ses_kid",
    parentID: "ses_root",
    title: "升级为分叉",
    agent: "explore",
    location: { directory: "E:\\fork" },
  });
  await ctx.gateway.handleEvent(ev("session.forked", { sessionID: "ses_kid", parentID: "ses_root" }));
  assert.equal(ctx.telegram.topics.length, 2);
  const forkTopic = ctx.telegram.topics[1]!;
  assert.equal(forkTopic.name, "升级为分叉");
  const intro = ctx.telegram.texts.find((item) => item.threadId === forkTopic.threadId);
  assert.ok(intro);
  assert.equal(intro.text, "🍴 已为分叉会话创建话题\n升级为分叉\n目录: E:\\fork\n代理: explore");
  assert.ok(
    ctx.telegram.texts.some((item) => item.threadId === root.threadId && item.text === "🍴 会话已分叉到新话题：升级为分叉"),
  );

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_kid", text: "现在属于分叉" }));
  const output = ctx.telegram.texts.find((item) => item.text === "现在属于分叉");
  assert.ok(output);
  assert.equal(output.threadId, forkTopic.threadId);

  // A second session.forked for the same session is a no-op.
  await ctx.gateway.handleEvent(ev("session.forked", { sessionID: "ses_kid", parentID: "ses_root" }));
  assert.equal(ctx.telegram.topics.length, 2);
});

test("session.agent.selected updates the agent shown in status", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_agent", { title: "代理测试", agent: "build" });
  await ctx.gateway.handleUpdate(messageUpdate(1, "/status", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("代理: build"));

  await ctx.gateway.handleEvent(ev("session.agent.selected", { sessionID: "ses_agent", agent: "plan" }));
  await ctx.gateway.handleUpdate(messageUpdate(2, "/status", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("代理: plan"));

  // Unknown sessions are resolved via getSession before being updated.
  ctx.opencode.addSession({ id: "ses_agent2", title: "第二", agent: "build" });
  await ctx.gateway.handleEvent(ev("session.agent.selected", { sessionID: "ses_agent2", agent: "review" }));
  assert.equal(ctx.telegram.topics.length, 2);
  await ctx.gateway.handleUpdate(messageUpdate(3, "/status", { threadId: ctx.telegram.topics[1]!.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("代理: review"));
});

test("unknown sessions resolve through the parent chain, forks and missing parents", async () => {
  const ctx = await setup();
  ctx.opencode.addSession({ id: "ses_top", title: "顶层会话", agent: "build" });
  ctx.opencode.addSession({ id: "ses_mid", parentID: "ses_top", title: "中间代理", agent: "explore" });
  ctx.opencode.addSession({ id: "ses_leaf", parentID: "ses_mid", title: "叶子代理", agent: "worker" });

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_leaf", text: "深层输出" }));
  assert.equal(ctx.telegram.topics.length, 1);
  assert.equal(ctx.telegram.topics[0]!.name, "顶层会话");
  const leafText = ctx.telegram.texts.find((item) => item.text === "🤖 子代理（worker）\n深层输出");
  assert.ok(leafText);
  assert.equal(leafText.threadId, ctx.telegram.topics[0]!.threadId);

  // Fork discovered from session metadata on an unknown session.
  ctx.opencode.addSession({
    id: "ses_fork_auto",
    parentID: "ses_top",
    title: "自动分叉",
    fork: { sessionID: "ses_top", boundary: 1 },
  });
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_fork_auto", text: "分叉输出" }));
  assert.equal(ctx.telegram.topics.length, 2);
  assert.equal(ctx.telegram.topics[1]!.name, "自动分叉");
  assert.ok(ctx.telegram.textContents().some((text) => text.startsWith("🍴 已为分叉会话创建话题\n自动分叉")));
  assert.ok(ctx.telegram.textContents().includes("🍴 会话已分叉到新话题：自动分叉"));
  const forkText = ctx.telegram.texts.find((item) => item.text === "分叉输出");
  assert.ok(forkText);
  assert.equal(forkText.threadId, ctx.telegram.topics[1]!.threadId);

  // Missing parent: the session gets its own root topic instead of being dropped.
  ctx.opencode.addSession({ id: "ses_orphan", parentID: "ses_missing", title: "孤儿会话" });
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_orphan", text: "孤儿输出" }));
  assert.equal(ctx.telegram.topics.length, 3);
  assert.equal(ctx.telegram.topics[2]!.name, "孤儿会话");
  const orphanText = ctx.telegram.texts.find((item) => item.text === "孤儿输出");
  assert.ok(orphanText);
  assert.equal(orphanText.threadId, ctx.telegram.topics[2]!.threadId);
});

test("unknown session events are buffered and replayed once session.created arrives", async () => {
  const ctx = await setup();
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_late", text: "早到的消息" }));
  assert.equal(ctx.telegram.topics.length, 0);
  assert.equal(ctx.telegram.texts.length, 0);

  await ctx.gateway.handleEvent(ev("session.created", { sessionID: "ses_late", title: "迟到" }));
  assert.equal(ctx.telegram.topics.length, 1);
  assert.deepEqual(
    ctx.telegram.texts.map((item) => item.text),
    ["🆕 已为 OpenCode 会话创建话题\n迟到", "早到的消息"],
  );
  assert.ok(ctx.telegram.texts.every((item) => item.threadId === ctx.telegram.topics[0]!.threadId));
});

// ---------------------------------------------------------------------------
// Mirrored assistant text / user prompts
// ---------------------------------------------------------------------------

test("assistant text is mirrored while reasoning, deltas and empty text are ignored", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_text", { title: "文本" });
  const textsBefore = ctx.telegram.texts.length;

  await ctx.gateway.handleEvent(ev("session.reasoning.started", { sessionID: "ses_text" }));
  await ctx.gateway.handleEvent(ev("session.reasoning.delta", { sessionID: "ses_text", delta: "secret thinking" }));
  await ctx.gateway.handleEvent(ev("session.reasoning.ended", { sessionID: "ses_text", text: "secret thinking" }));
  await ctx.gateway.handleEvent(ev("session.text.delta", { sessionID: "ses_text", delta: "partial" }));
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_text", text: "   " }));
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_text" }));
  assert.equal(ctx.telegram.texts.length, textsBefore, "reasoning and empty events must not be rendered");

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_text", text: "最终回答" }));
  assert.deepEqual(ctx.telegram.lastText(), { chatId: CHAT_ID, threadId: root.threadId, text: "最终回答" });
  assert.ok(!ctx.telegram.textContents().some((text) => text.includes("secret thinking")));
});

test("session.inbox.enqueued mirrors external user prompts but skips Telegram and synthetic items", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_inbox", { title: "收件箱" });
  const textsBefore = ctx.telegram.texts.length;

  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_inbox",
      inboxID: "in_1",
      item: { type: "user", payload: { text: "请修复登录" }, delivery: "steer" },
    }),
  );
  assert.deepEqual(ctx.telegram.lastText(), {
    chatId: CHAT_ID,
    threadId: root.threadId,
    text: "👤 用户\n请修复登录",
  });

  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_inbox",
      inboxID: "in_2",
      item: { type: "user", payload: { text: "桌面端补充", metadata: { source: "desktop" } }, delivery: "queue" },
    }),
  );
  assert.deepEqual(ctx.telegram.lastText()!.text, "👤 用户\n桌面端补充");

  const countAfterMirrored = ctx.telegram.texts.length;
  const skipped: Array<Record<string, unknown>> = [
    { type: "user", payload: { text: "来自 Telegram", metadata: { source: "telegram" } } },
    { type: "user", payload: { text: "来自重试", metadata: { source: "telegram-retry" } } },
    { type: "synthetic", payload: { text: "合成内容" } },
    { type: "compaction", payload: { text: "压缩" } },
    { type: "move", payload: { text: "移动" } },
    { type: "user", payload: { text: "   " } },
  ];
  for (let i = 0; i < skipped.length; i++) {
    await ctx.gateway.handleEvent(ev("session.inbox.enqueued", { sessionID: "ses_inbox", inboxID: `skip_${i}`, item: skipped[i] }));
  }
  assert.equal(ctx.telegram.texts.length, countAfterMirrored);
  assert.ok(ctx.telegram.texts.length > textsBefore);
});

// ---------------------------------------------------------------------------
// Tool activity and execution summaries
// ---------------------------------------------------------------------------

test("tool activity batches reads, edits and failures, flushes on timer/text, and reports completion stats", async () => {
  const ctx = await setup({ config: { toolFlushDelayMs: 15 } });
  const root = await createRoot(ctx, "ses_tools", { title: "工具" });
  const textsBefore = ctx.telegram.texts.length;
  const msg = "assistant_1";

  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_tools" }, { created: 1000 }));

  // Two reads of the same file and one read via the filePath alias.
  for (const event of readTool("ses_tools", msg, "t1", "src/a.ts")) await ctx.gateway.handleEvent(event);
  for (const event of readTool("ses_tools", msg, "t1b", "src/a.ts")) await ctx.gateway.handleEvent(event);
  for (const event of readTool("ses_tools", msg, "t1c", "src/b.ts", "filePath")) await ctx.gateway.handleEvent(event);

  // Edit whose input only arrives as raw JSON on input.ended.
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t2", name: "edit" }));
  await ctx.gateway.handleEvent(
    ev("session.tool.input.ended", { sessionID: "ses_tools", assistantMessageID: msg, id: "t2", text: JSON.stringify({ path: "src/a.ts" }) }),
  );
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t2" }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_tools", assistantMessageID: msg, id: "t2", content: "", executed: true, native: true }));

  // Failed edit is reported as a failure entry.
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t3", name: "write" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t3", input: { filePath: "src/c.ts" } }));
  await ctx.gateway.handleEvent(
    ev("session.tool.failed", {
      sessionID: "ses_tools",
      assistantMessageID: msg,
      id: "t3",
      error: { type: "ToolError", message: "disk full" },
      content: "",
      executed: true,
      native: true,
    }),
  );

  // Aborted read failure and non-file tools are ignored.
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t4", name: "read" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t4", input: { path: "src/aborted.ts" } }));
  await ctx.gateway.handleEvent(
    ev("session.tool.failed", {
      sessionID: "ses_tools",
      assistantMessageID: msg,
      id: "t4",
      error: { type: "AbortError", message: "aborted" },
      content: "",
      executed: true,
      native: true,
    }),
  );
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t5", name: "bash" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t5", input: { command: "ls" } }));
  await ctx.gateway.handleEvent(
    ev("session.tool.failed", {
      sessionID: "ses_tools",
      assistantMessageID: msg,
      id: "t5",
      error: { message: "exit 1" },
      content: "",
      executed: true,
      native: true,
    }),
  );
  // Success for an unknown tool call is ignored.
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_tools", assistantMessageID: msg, id: "unknown", content: "", executed: true, native: true }));

  await ctx.gateway.waitForIdle();
  const batch1 = "🔧 工具活动\n📖 读取: src/a.ts ×2\n📖 读取: src/b.ts\n✏️ 编辑 1 次 · 1 个文件\n✏️ 编辑: src/a.ts (edit)\n⚠️ 工具失败: write src/c.ts — disk full";
  assert.equal(ctx.telegram.texts.some((item) => item.text === "🐚 Shell 开始 · t5\n命令: ls"), true);
  assert.equal(ctx.telegram.texts.some((item) => item.text.startsWith("🐚 Shell 结束 · 已退出")), true);
  assert.equal(ctx.telegram.texts.some((item) => item.text === batch1), true);

  // Pending tools are flushed before assistant text arrives.
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t6", name: "edit" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t6", input: { path: "lib/d.ts" } }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_tools", assistantMessageID: msg, id: "t6", content: "", executed: true, native: true }));
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tools", assistantMessageID: msg, id: "t7", name: "apply_patch" }));
  await ctx.gateway.handleEvent(
    ev("session.tool.input.ended", {
      sessionID: "ses_tools",
      assistantMessageID: msg,
      id: "t7",
      text: JSON.stringify({ patchText: "*** Begin Patch\n*** Update File: src/e.ts\n@@\n-old\n+new\n*** End Patch" }),
    }),
  );
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tools", assistantMessageID: msg, id: "t7" }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_tools", assistantMessageID: msg, id: "t7", content: "", executed: true, native: true }));

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_tools", text: "完成修改" }));
  const textsAfterText = ctx.telegram.texts.slice(textsBefore).map((item) => item.text);
  assert.deepEqual(textsAfterText, [
    "🐚 Shell 开始 · t5\n命令: ls",
    "🐚 Shell 结束 · 已退出 · 退出码 1\n命令: ls\n输出:\nexit 1",
    batch1,
    "🔧 工具活动\n✏️ 编辑 2 次 · 2 个文件\n✏️ 编辑: lib/d.ts (edit)\n✏️ 编辑: src/e.ts (apply_patch)",
    "完成修改",
  ]);

  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_tools" }, { created: 2500 }));
  const files = ctx.telegram.texts.at(-2)!;
  assert.deepEqual(files.entities?.map(({ type, offset, length }) => {
    assert.equal(type, "expandable_blockquote");
    return files.text.slice(offset, offset + length);
  }), ["src/a.ts\nlib/d.ts\nsrc/e.ts", "lib\nsrc", "src/a.ts ×2\nsrc/b.ts"]);
  assert.equal(
    ctx.telegram.lastText()!.text,
    "✅ 完成 · 1.5s\n✏️ 编辑 3 次 · 3 个文件\n📖 读取 3 次 · 2 个文件",
  );
  assert.ok(ctx.telegram.texts.every((item) => item.threadId === root.threadId));
});

test("every successful execution is summarized; interruption flushes tools and reports a notice", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_exec", { title: "执行" });
  const textsBefore = ctx.telegram.texts.length;

  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_exec" }, { created: 1000 }));
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_exec" }, { created: 2000 }));
  assert.equal(ctx.telegram.texts.length, textsBefore + 1);
  assert.equal(ctx.telegram.lastText()!.text, "✅ 完成 · 1.0s");

  // Interrupted without a tracked execution is ignored.
  await ctx.gateway.handleEvent(ev("session.execution.interrupted", { sessionID: "ses_exec", reason: "x" }));
  assert.equal(ctx.telegram.texts.length, textsBefore + 1);

  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_exec" }, { created: 1000 }));
  for (const event of readTool("ses_exec", "m1", "r1", "src/a.ts")) await ctx.gateway.handleEvent(event);
  await ctx.gateway.handleEvent(ev("session.execution.interrupted", { sessionID: "ses_exec", reason: "用户停止" }, { created: 2000 }));
  assert.deepEqual(
    ctx.telegram.texts.slice(textsBefore).map((item) => item.text),
    [
      "✅ 完成 · 1.0s",
      "🔧 工具活动\n📖 读取: src/a.ts",
      "📝 本轮文件活动\n\n📖 读取 1 次 · 1 个文件\nsrc/a.ts",
      "⏹ 已停止（用户停止）\n📖 读取 1 次 · 1 个文件",
    ],
  );
  assert.ok(ctx.telegram.texts.every((item) => item.threadId === root.threadId));
});

test("session.idle is a fallback summary signal when the succeeded event was missed", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_idle");
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_idle", text: "这一轮完成" }, { created: 1000 }));
  await ctx.gateway.handleEvent(ev("session.idle", { sessionID: "ses_idle" }, { created: 2000 }));
  const texts = ctx.telegram.texts.filter((item) => item.threadId === root.threadId).map((item) => item.text);
  assert.equal(texts.at(-1), "✅ 完成 · 1.0s");
});

test("automatic compaction announces once and folds the full summary in the original topic", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_rich_compaction");
  const text = `## 目标\n\n${"内容".repeat(900)}\n\n\`\`\`ts\nconst n = 42;\n\`\`\``;
  const before = ctx.telegram.texts.length;
  const start = ev("session.compaction.started", { sessionID: "ses_rich_compaction", reason: "auto" }, { created: 1000 });
  await ctx.gateway.handleEvent(start);
  await ctx.gateway.handleEvent(start);
  assert.match(ctx.telegram.lastText()!.text, /正在自动压缩/);
  await ctx.gateway.handleEvent(ev("session.compaction.ended", {
    sessionID: "ses_rich_compaction", reason: "auto", text, tokens: { output: 42 },
  }, { created: 2500 }));
  const sent = ctx.telegram.lastText()!;
  const header = "🗜️ 会话压缩完成 · 1.5s\n压缩输出: 42 tokens\n摘要:\n";
  assert.equal(sent.threadId, root.threadId);
  assert.equal(sent.text, header + text);
  assert.deepEqual(sent.entities, [{ type: "expandable_blockquote", offset: header.length, length: text.length }]);
  assert.equal(ctx.telegram.texts.length, before + 2);
});

test("manual compaction completion keeps plain text when rich messages are disabled", async () => {
  const ctx = await setup({ config: { richMessages: false } });
  const root = await createRoot(ctx, "ses_compaction_events");
  await ctx.gateway.handleEvent(ev("session.compaction.started", { sessionID: "ses_compaction_events" }, { created: 1000 }));
  await ctx.gateway.handleEvent(ev("session.compaction.ended", {
    sessionID: "ses_compaction_events", reason: "manual", text: "保留用户目标和已完成实现。", tokens: { output: 42 },
  }, { created: 2500 }));
  assert.equal(ctx.telegram.richTexts.length, 0);
  assert.equal(ctx.telegram.lastText()!.threadId, root.threadId);
  assert.equal(ctx.telegram.lastText()!.text, "🗜️ 会话压缩完成 · 1.5s\n压缩输出: 42 tokens\n摘要:\n保留用户目标和已完成实现。");
  assert.equal(ctx.telegram.lastText()!.entities?.[0]?.type, "expandable_blockquote");
});

test("execution completion sends a summary for successful non-file tool calls", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_non_file_tool");
  const before = ctx.telegram.texts.length;
  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_non_file_tool" }, { created: 1000 }));
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_non_file_tool", assistantMessageID: "m", id: "t", name: "webfetch" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_non_file_tool", assistantMessageID: "m", id: "t", input: { url: "https://example.com" } }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_non_file_tool", assistantMessageID: "m", id: "t" }));
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_non_file_tool" }, { created: 2000 }));
  assert.equal(ctx.telegram.texts.length, before + 3);
  assert.equal(ctx.telegram.lastText()!.threadId, root.threadId);
  assert.equal(ctx.telegram.lastText()!.text, "✅ 完成 · 1.0s\n🔧 工具调用 1 次");
});

test("execution failure sends a failure notice followed by a single-choice retry poll", async () => {
  const ctx = await setup({ config: { toolFlushDelayMs: 15 } });
  const root = await createRoot(ctx, "ses_fail", { title: "失败" });
  const logStart = ctx.log.length;

  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_fail" }, { created: 1000 }));
  for (const event of readTool("ses_fail", "m1", "r1", "src/a.ts")) await ctx.gateway.handleEvent(event);
  await ctx.gateway.handleEvent(
    ev(
      "session.execution.failed",
      { sessionID: "ses_fail", error: { type: "ProviderError", message: "rate limited", status: 429 } },
      { created: 2500 },
    ),
  );

  const failure = ctx.telegram.texts[ctx.telegram.texts.length - 1]!;
  assert.equal(failure.threadId, root.threadId);
  assert.equal(
    failure.text,
    "❌ 执行失败\n类型: ProviderError\nHTTP 429\nrate limited\n📖 读取 1 次 · 1 个文件",
  );
  assert.equal(ctx.telegram.polls.length, 1);
  const poll = ctx.telegram.polls[0]!;
  assert.equal(poll.threadId, root.threadId);
  assert.equal(poll.question, "❌ 执行失败，是否重试？\nProviderError: rate limited");
  assert.deepEqual(poll.options, ["重试", "不重试"]);
  assert.equal(poll.allowsMultipleAnswers, false);
  assert.equal(poll.isAnonymous, false);

  const log = ctx.log.slice(logStart);
  const toolIndex = log.indexOf("tg.sendText:101:🔧 工具活动");
  const failureIndex = log.indexOf("tg.sendText:101:❌ 执行失败");
  const pollIndex = log.indexOf("tg.sendPoll:poll_1:❌ 执行失败，是否重试？");
  assert.ok(toolIndex >= 0 && failureIndex > toolIndex && pollIndex > failureIndex, `unexpected order: ${JSON.stringify(log)}`);

  // A second failure closes the previous retry poll and opens a new one.
  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_fail", error: { message: "again" } }));
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.equal(ctx.telegram.polls.length, 2);
  assert.equal(ctx.telegram.polls[1]!.question, "❌ 执行失败，是否重试？\nagain");
});

// ---------------------------------------------------------------------------
// Retry polls
// ---------------------------------------------------------------------------

test("retry poll 重试 cancels pending forms and permissions, interrupts and prompts the target", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  await createChild(ctx, "ses_root", "ses_child", { title: "子任务", agent: "explore" });

  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_root", error: { type: "ProviderError", message: "boom" } }));
  const retryPoll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;
  assert.deepEqual(retryPoll.options, ["重试", "不重试"]);

  // Pending work: active forms for the root and child, a server-only form, and permissions.
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_root",
        sessionID: "ses_root",
        title: "根表单",
        fields: [{ key: "a", type: "string", title: "A", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }],
      },
    }),
  );
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_child",
        sessionID: "ses_child",
        title: "子表单",
        fields: [{ key: "b", type: "string", title: "B", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }],
      },
    }),
  );
  ctx.opencode.addForm({ id: "form_server_only", sessionID: "ses_root", title: "服务端表单", fields: [{ key: "c", type: "string", title: "C" }] });
  ctx.opencode.permissions.set("ses_root", [{ id: "perm_root", sessionID: "ses_root", action: "bash" }]);
  ctx.opencode.permissions.set("ses_child", [{ id: "perm_child", sessionID: "ses_child", action: "edit" }]);
  const rootFormPoll = ctx.telegram.polls[1]!;
  assert.equal(rootFormPoll.question, "A");
  assert.equal(ctx.telegram.polls.length, 2, "only the first form in the topic is displayed");

  const logStart = ctx.log.length;
  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, retryPoll.pollId, [0], USER_ID));

  assert.deepEqual(ctx.log.slice(logStart), [
    `tg.stopPoll:${retryPoll.messageId}`,
    "opencode.cancelForm:form_root",
    `tg.stopPoll:${rootFormPoll.messageId}`,
    "tg.sendText:101:🚫 已取消表单：根表单",
    "opencode.cancelForm:form_child",
    "tg.sendText:101:🚫 已取消表单：子表单",
    "opencode.cancelForm:form_server_only",
    "opencode.replyPermission:perm_root:reject",
    "opencode.replyPermission:perm_child:reject",
    "opencode.interrupt:ses_root",
    "tg.sendText:101:🔁 正在重试…",
    "opencode.prompt:ses_root:继续",
  ]);

  assert.deepEqual(ctx.opencode.formCancels, [
    { sessionID: "ses_root", formID: "form_root", message: "用户选择重试，已取消表单" },
    { sessionID: "ses_child", formID: "form_child", message: "用户选择重试，已取消表单" },
    { sessionID: "ses_root", formID: "form_server_only", message: "用户选择重试，已取消表单" },
  ]);
  assert.deepEqual(ctx.opencode.permissionReplies, [
    { sessionID: "ses_root", requestID: "perm_root", decision: "reject" },
    { sessionID: "ses_child", requestID: "perm_child", decision: "reject" },
  ]);
  assert.deepEqual(ctx.opencode.interrupts, ["ses_root"]);
  assert.deepEqual(ctx.opencode.prompts, [
    {
      sessionID: "ses_root",
      id: `msg_tg_retry_${retryPoll.pollId}`,
      text: "继续",
      delivery: "steer",
      metadata: {
        source: "telegram-retry",
        pollId: retryPoll.pollId,
        chatId: CHAT_ID,
        threadId: root.threadId,
        userId: USER_ID,
        pollMessageId: retryPoll.messageId,
      },
    },
  ]);

  // Resolved polls ignore later votes.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(2, retryPoll.pollId, [1], USER_ID));
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.ok(!ctx.telegram.textContents().includes("👌 已选择不重试。"));
});

test("retry poll 不重试 closes the poll and acknowledges without prompting", async () => {
  const ctx = await setup();
  await createRoot(ctx, "ses_decline", { title: "拒绝重试" });
  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_decline", error: { message: "boom" } }));
  const poll = ctx.telegram.polls[0]!;

  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [1], USER_ID));
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.equal(ctx.telegram.lastText()!.text, "👌 已选择不重试。");
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.equal(ctx.opencode.interrupts.length, 0);

  // A later 重试 vote on the resolved poll is ignored.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(2, poll.pollId, [0], USER_ID));
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.equal(ctx.telegram.stoppedPolls.length, 1);
});

test("retry poll ignores unauthorized users and chats; the first valid vote wins", async () => {
  const ctx = await setup();
  await createRoot(ctx, "ses_acl", { title: "权限" });
  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_acl", error: { message: "boom" } }));
  const poll = ctx.telegram.polls[0]!;

  // Unauthorized user: ignored completely.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [0], 999));
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.equal(ctx.telegram.stoppedPolls.length, 0);

  // Two votes arrive together: only the first valid one is applied.
  await Promise.all([
    ctx.gateway.handleUpdate(pollAnswerUpdate(2, poll.pollId, [0], USER_ID)),
    ctx.gateway.handleUpdate(pollAnswerUpdate(3, poll.pollId, [1], USER_ID)),
  ]);
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.equal(ctx.telegram.stoppedPolls.length, 1);
  assert.ok(ctx.telegram.textContents().includes("🔁 正在重试…"));
  assert.ok(!ctx.telegram.textContents().includes("👌 已选择不重试。"));

  // Chat not in allowedChatIds: even an allowed user is ignored.
  const other = await setup({ config: { allowedChatIds: new Set([-1009999999]) } });
  await createRoot(other, "ses_acl_chat", { title: "其他群" });
  await other.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_acl_chat", error: { message: "boom" } }));
  const otherPoll = other.telegram.polls[0]!;
  await other.gateway.handleUpdate(pollAnswerUpdate(1, otherPoll.pollId, [0], USER_ID));
  assert.equal(other.opencode.prompts.length, 0);
  assert.equal(other.telegram.stoppedPolls.length, 0);
});

test("retry polls are closed by execution lifecycle events, steering and session deletion", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_close", { title: "关闭重试" });
  const messageIds: number[] = [];

  const fail = async () => {
    await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_close", error: { message: "boom" } }));
    messageIds.push(ctx.telegram.polls[ctx.telegram.polls.length - 1]!.messageId);
  };

  await fail();
  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_close" }));
  await fail();
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_close" }));
  await fail();
  await ctx.gateway.handleUpdate(messageUpdate(1, "新消息", { threadId: root.threadId }));
  await fail();
  await ctx.gateway.handleEvent(ev("session.deleted", { sessionID: "ses_close" }));

  assert.equal(ctx.telegram.polls.length, 4);
  assert.deepEqual(
    ctx.telegram.stoppedPolls.map((item) => item.messageId),
    messageIds,
  );
  assert.equal(ctx.opencode.prompts.length, 1);
});

test("retry targeting a child session only cleans up the child and prompts the child", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  await createChild(ctx, "ses_root", "ses_kid", { title: "子任务", agent: "explore" });
  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_kid", error: { type: "ToolError", message: "child boom" } }));
  const poll = ctx.telegram.polls[0]!;
  assert.equal(poll.threadId, root.threadId);
  const failure = ctx.telegram.texts.find((item) => item.text.startsWith("❌ 执行失败"));
  assert.ok(failure);
  assert.equal(failure.text, "❌ 执行失败 · 子代理 explore\n类型: ToolError\nchild boom");

  ctx.opencode.permissions.set("ses_root", [{ id: "perm_root", sessionID: "ses_root" }]);
  ctx.opencode.permissions.set("ses_kid", [{ id: "perm_kid", sessionID: "ses_kid" }]);
  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [0], USER_ID));

  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID: "ses_kid", requestID: "perm_kid", decision: "reject" }]);
  assert.deepEqual(ctx.opencode.interrupts, ["ses_kid"]);
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.equal(ctx.opencode.prompts[0]!.sessionID, "ses_kid");
  assert.equal(ctx.opencode.prompts[0]!.id, `msg_tg_retry_${poll.pollId}`);
});

// ---------------------------------------------------------------------------
// Steering from Telegram
// ---------------------------------------------------------------------------

test("incoming text steers the root: closes retry polls, cancels forms, rejects permissions, interrupts, then prompts", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_root", { title: "主会话" });
  await createChild(ctx, "ses_root", "ses_child", { title: "子任务", agent: "explore" });

  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_root", error: { message: "boom" } }));
  const retryPoll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;

  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_root",
        sessionID: "ses_root",
        title: "根表单",
        fields: [{ key: "a", type: "string", title: "A", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }],
      },
    }),
  );
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_child",
        sessionID: "ses_child",
        title: "子表单",
        fields: [{ key: "b", type: "string", title: "B", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }],
      },
    }),
  );
  ctx.opencode.addForm({ id: "form_server_only", sessionID: "ses_root", title: "服务端表单", fields: [{ key: "c", type: "string", title: "C" }] });
  ctx.opencode.permissions.set("ses_root", [{ id: "perm_root", sessionID: "ses_root", action: "bash" }]);
  ctx.opencode.permissions.set("ses_child", [{ id: "perm_child", sessionID: "ses_child", action: "edit" }]);
  const rootFormPoll = ctx.telegram.polls[1]!;

  const logStart = ctx.log.length;
  await ctx.gateway.handleUpdate(messageUpdate(5, "请继续", { threadId: root.threadId, messageId: 777 }));

  assert.deepEqual(ctx.log.slice(logStart), [
    `tg.stopPoll:${retryPoll.messageId}`,
    "opencode.cancelForm:form_root",
    `tg.stopPoll:${rootFormPoll.messageId}`,
    "tg.sendText:101:🚫 已取消表单：根表单",
    "opencode.cancelForm:form_child",
    "tg.sendText:101:🚫 已取消表单：子表单",
    "opencode.cancelForm:form_server_only",
    "opencode.replyPermission:perm_root:reject",
    "opencode.replyPermission:perm_child:reject",
    "opencode.interrupt:ses_root",
    "opencode.prompt:ses_root:请继续",
  ]);
  assert.deepEqual(ctx.opencode.prompts, [
    {
      sessionID: "ses_root",
      id: `msg_tg_${Math.abs(CHAT_ID)}_777`,
      text: "请继续",
      delivery: "steer",
      metadata: { source: "telegram", chatId: CHAT_ID, threadId: root.threadId, userId: USER_ID, messageId: 777 },
    },
  ]);
  assert.ok(ctx.opencode.formCancels.every((item) => item.message === "用户发送了新消息，已取消表单"));
});

test("steering tolerates interrupt and lookup failures and reports prompt failures", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_steer", { title: "容错" });

  ctx.opencode.failInterrupt = new Error("not running");
  await ctx.gateway.handleUpdate(messageUpdate(1, "继续", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.ok(!ctx.telegram.textContents().some((text) => text.startsWith("⚠️ 发送失败")));

  ctx.opencode.failListForms = new Error("forms down");
  ctx.opencode.failListPermissions = new Error("permissions down");
  await ctx.gateway.handleUpdate(messageUpdate(2, "再来", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, 2);
  assert.equal(ctx.opencode.prompts[1]!.text, "再来");

  ctx.opencode.failPrompt = new Error("session busy");
  await ctx.gateway.handleUpdate(messageUpdate(3, "第三次", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, "⚠️ 发送失败：Error: session busy");
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

test("commands: /help, /start, /status, /stop, form commands, mentions and unknown slash commands", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_cmd", { title: "命令测试", agent: "build", directory: "E:\\proj" });

  await ctx.gateway.handleUpdate(messageUpdate(1, "/help", { threadId: root.threadId }));
  const help = ctx.telegram.lastText()!.text;
  assert.ok(help.startsWith("🤖 OpenCode Telegram Bot"));
  for (const fragment of ["/status", "/stop", "/skip", "/done", "/cancel", "/help", "/M", "/edit"]) assert.ok(help.includes(fragment), fragment);
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.equal(ctx.opencode.interrupts.length, 0);

  await ctx.gateway.handleUpdate(messageUpdate(2, "/start", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, help);

  await ctx.gateway.handleUpdate(messageUpdate(3, "/status@testbot", { threadId: root.threadId }));
  assert.equal(
    ctx.telegram.lastText()!.text,
    [
      "📊 会话状态",
      "会话: 命令测试 · ses_cmd",
      "话题: 命令测试",
      "代理: build",
      "上下文: 尚未上报",
      "目录: E:\\proj",
      "执行: 空闲",
      "待回答表单: 无",
      "待处理重试: 无",
    ].join("\n"),
  );

  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_cmd" }));
  for (const event of readTool("ses_cmd", "m1", "r1", "src/a.ts")) await ctx.gateway.handleEvent(event);
  await ctx.gateway.handleUpdate(messageUpdate(4, "/status", { threadId: root.threadId }));
  const busyStatus = ctx.telegram.lastText()!.text;
  assert.ok(busyStatus.includes("执行: 进行中"));
  assert.ok(busyStatus.includes("📖 读取 1 次 · 1 个文件: src/a.ts"));

  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_cmd" }, { created: Date.now() }));
  await ctx.gateway.handleUpdate(messageUpdate(5, "/status", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("执行: 空闲"));

  // /stop interrupts the topic owner and acknowledges.
  await ctx.gateway.handleUpdate(messageUpdate(6, "/stop", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.interrupts, ["ses_cmd"]);
  assert.equal(ctx.telegram.lastText()!.text, "⏹ 已请求停止当前执行。");

  ctx.opencode.failInterrupt = new Error("boom");
  await ctx.gateway.handleUpdate(messageUpdate(7, "/stop", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, "⚠️ 停止失败：Error: boom");

  // Form commands without an active form.
  for (const command of ["/skip", "/done", "/cancel"]) {
    await ctx.gateway.handleUpdate(messageUpdate(8, command, { threadId: root.threadId }));
    assert.equal(ctx.telegram.lastText()!.text, "ℹ️ 当前没有等待回答的表单。");
  }

  // Commands addressed to another bot are ignored entirely.
  const textsBefore = ctx.telegram.texts.length;
  await ctx.gateway.handleUpdate(messageUpdate(9, "/help@otherbot", { threadId: root.threadId }));
  assert.equal(ctx.telegram.texts.length, textsBefore);
  assert.equal(ctx.opencode.prompts.length, 0);

  // Unknown slash commands fall through to steering.
  await ctx.gateway.handleUpdate(messageUpdate(10, "/unknown arg", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.equal(ctx.opencode.prompts[0]!.text, "/unknown arg");

  // /skip and /cancel are routed to the form controller when a form is active.
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_skip",
        sessionID: "ses_cmd",
        title: "可选表单",
        fields: [{ key: "note", type: "string", title: "备注", required: false }],
      },
    }),
  );
  await ctx.gateway.handleUpdate(messageUpdate(11, "/skip", { threadId: root.threadId }));
  assert.equal(ctx.opencode.formReplies.length, 1);
  assert.deepEqual(ctx.opencode.formReplies[0]!.answer, {});
  assert.ok(ctx.telegram.lastText()!.text.startsWith("✅ 已提交回答：可选表单"));

  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_cancel_cmd",
        sessionID: "ses_cmd",
        title: "取消表单",
        fields: [{ key: "title", type: "string", title: "标题" }],
      },
    }),
  );
  await ctx.gateway.handleUpdate(messageUpdate(12, "/cancel", { threadId: root.threadId }));
  assert.equal(ctx.opencode.formCancels.length, 1);
  assert.equal(ctx.opencode.formCancels[0]!.formID, "form_cancel_cmd");
  assert.ok(ctx.telegram.lastText()!.text.includes("🚫 已取消表单：取消表单"));
});

test("/agentmode pages in place, guards selections and shares /am state with /status", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_agent");
  const switches: string[] = [];
  const agents = Array.from({ length: 11 }, (_, i) => ({ id: `a${i}`, name: `Agent ${i}` }));
  Object.assign(ctx.opencode, {
    listAgents: async () => agents,
    switchAgent: async (session: string, agent: string) => switches.push(`${session}:${agent}`),
  });
  let seq = 30;
  const send = (text: string) => ctx.gateway.handleUpdate(messageUpdate(++seq, text, { threadId: root.threadId }));
  const click = (data: string, user = USER_ID) => ctx.gateway.handleUpdate({
    update_id: ++seq, callback_query: { id: String(seq), data, from: { id: user, is_bot: false },
      message: { message_id: 77, chat: { id: CHAT_ID }, message_thread_id: root.threadId } },
  });
  await send("/agentmode");
  await click(ctx.telegram.lastText()!.replyMarkup!.inline_keyboard.at(-1)![0]!.callback_data!);
  const pick = ctx.telegram.edits.at(-1)!.markup.inline_keyboard[0]![0]!.callback_data!;
  await click(pick, USER_ID + 999);
  await click("am:pick:expired");
  assert.equal(switches.length, 0);
  await click(pick);
  assert.equal(ctx.telegram.edits.at(-1)!.messageId, 77);
  await send("/am unknown");
  await send("/am a2");
  assert.deepEqual(switches, ["ses_agent:a10", "ses_agent:a2"]);
  await send("/status");
  assert.match(ctx.telegram.lastText()!.text, /a2/);
});

test("/compact summarizes and /modellist switches models in the original provider menu", async () => {
  const ctx = await setup({ opencode: { models: [
    { id: "gpt-5", providerID: "openai", name: "GPT 5", enabled: true },
    { id: "disabled", providerID: "test", enabled: false },
  ] } });
  const root = await createRoot(ctx, "ses_commands", { title: "命令" });
  assert.ok(ctx.telegram.commandSets[0]?.some((item) => item.command === "compact"));
  await ctx.gateway.handleUpdate(messageUpdate(900, "/compact", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.compactions, ["ses_commands"]);
  assert.match(ctx.telegram.lastText()!.text, /已请求压缩/);
  await ctx.gateway.handleUpdate(messageUpdate(901, "/modellist", { threadId: root.threadId }));
  const listing = ctx.telegram.lastText()!;
  const count = ctx.telegram.texts.length;
  const providers = listing.replyMarkup!.inline_keyboard;
  assert.deepEqual(providers.flat().map(b => b.text), ["openai (1)"]);
  let seq = 901;
  const click = (data: string, user = USER_ID) => ctx.gateway.handleUpdate({
    update_id: ++seq, callback_query: { id: String(seq), data, from: { id: user, is_bot: false },
      message: { message_id: 77, chat: { id: CHAT_ID }, message_thread_id: root.threadId } },
  });
  await click(providers[0]![0]!.callback_data!);
  const models = ctx.telegram.edits.at(-1)!.markup.inline_keyboard;
  assert.equal(models[0]![0]!.text, "GPT 5");
  const pick = models[0]![0]!.callback_data!;
  await click(pick, USER_ID + 999);
  assert.equal(ctx.opencode.modelSwitches.length, 0);
  await click(pick);
  assert.deepEqual(ctx.opencode.modelSwitches, [{ sessionID: "ses_commands", model: { providerID: "openai", id: "gpt-5" } }]);
  assert.match(ctx.telegram.edits.at(-1)!.text, /已切换模型/);
  await click(models.at(-1)![0]!.callback_data!);
  assert.match(ctx.telegram.edits.at(-1)!.text, /请选择提供商/);
  assert.deepEqual(ctx.telegram.edits.map(e => e.messageId), [77, 77, 77]);
  assert.equal(ctx.telegram.texts.length, count);
});

test("execution completion reports output TPS from step token usage", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_tps");
  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_tps" }, { created: 1000 }));
  await ctx.gateway.handleEvent(ev("session.step.ended", { sessionID: "ses_tps", tokens: { output: 100 } }));
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_tps", assistantMessageID: "m", id: "e", name: "edit" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_tps", assistantMessageID: "m", id: "e", input: { path: "a.ts" } }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_tps", assistantMessageID: "m", id: "e" }));
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID: "ses_tps" }, { created: 3000 }));
  assert.match(ctx.telegram.lastText()!.text, /平均 TPS：50\.0\n📤 总输出：100 tokens/);
  assert.doesNotMatch(ctx.telegram.lastText()!.text, /API TPS/);
});

test("a resumed prompt keeps first-token timing and sums unique steps over the full round", async () => {
  const ctx = await setup({ now: () => 1000 });
  const sessionID = "ses_round";
  const root = await createRoot(ctx, sessionID);
  await createChild(ctx, sessionID, "ses_other");
  await ctx.gateway.handleUpdate(messageUpdate(990, "执行", { threadId: root.threadId }));
  for (const event of [
    ev("session.execution.interrupted", { sessionID }, { created: 999 }),
    ev("session.execution.started", { sessionID }, { created: 1100 }),
    ev("session.text.delta", { sessionID: "ses_other", delta: "hello" }, { created: 1200 }),
    ev("session.text.delta", { sessionID, delta: "" }, { created: 1300 }),
    ev("session.reasoning.delta", { sessionID, delta: "x" }, { created: 1400 }),
    ev("session.step.started", { sessionID, started: 1100 }, { created: 1500 }),
    ev("session.step.ended", { sessionID, tokens: { output: 90, reasoning: 20 } }, { id: "step1", created: 2000 }),
    ev("session.execution.started", { sessionID }, { created: 3000 }),
    ev("session.step.started", { sessionID, started: 3800 }, { created: 3900 }),
    ev("session.step.ended", { sessionID, tokens: { output: 90 } }, { id: "step1", created: 2000 }),
    ev("session.text.delta", { sessionID, delta: "hi" }, { created: 4000 }),
    ev("session.step.ended", { sessionID, tokens: { output: 10 } }, { id: "step2", created: 4900 }),
    ev("session.execution.succeeded", { sessionID }, { created: 5000 }),
  ]) await ctx.gateway.handleEvent(event);
  assert.deepEqual(ctx.telegram.textContents().filter(t => t.startsWith("⚡ 首字")), ["⚡ 首字响应：400ms"]);
  assert.equal(ctx.telegram.lastText()!.text, "✅ 完成 · 4.0s\n⚡ 首字响应：400ms\n🚀 API TPS：50.0\n📊 平均 TPS：25.0\n📤 总输出：100 tokens\n💭 推理：20 tokens\n⏱ 模型请求：2.0s\n🔧 工具及其他耗时：2.0s\n🔄 API 调用：2 次");
});

test("execution without inbox reports first output once and distinguishes zero reasoning from missing usage", async () => {
  const ctx = await setup();
  const sessionID = "ses_no_inbox";
  await createRoot(ctx, sessionID);
  for (const event of [
    ev("session.execution.started", { sessionID }, { created: 1000 }),
    ev("session.reasoning.ended", { sessionID, text: "private" }, { created: 1500 }),
    ev("session.step.started", { sessionID }, { created: 1600 }),
    ev("session.text.delta", { sessionID, delta: "x" }, { created: 1700 }),
    ev("session.step.ended", { sessionID, tokens: { output: 5, reasoning: 0 } }, { created: 1800 }),
    ev("session.execution.succeeded", { sessionID }, { created: 1900 }),
  ]) await ctx.gateway.handleEvent(event);
  assert.deepEqual(ctx.telegram.textContents().filter(t => t.startsWith("⚡ 首字")), ["⚡ 首字响应：≤ 500ms"]);
  assert.doesNotMatch(ctx.telegram.textContents().join(""), /private/);
  assert.match(ctx.telegram.lastText()!.text, /推理：0 tokens/);
  await ctx.gateway.handleEvent(ev("session.step.started", { sessionID }, { created: 2000 }));
  await ctx.gateway.handleEvent(ev("session.text.delta", { sessionID, delta: "x" }, { created: 2200 }));
  await ctx.gateway.handleEvent(ev("session.step.ended", { sessionID, tokens: { output: 5 } }, { created: 2300 }));
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID }, { created: 2400 }));
  assert.match(ctx.telegram.lastText()!.text, /首字响应：200ms/);
  assert.match(ctx.telegram.lastText()!.text, /推理：未上报/);
});

test("images require an authorized topic, select the largest photo and download before steering", async () => {
  const ctx = await setup();
  const { threadId } = await createRoot(ctx, "ses_image");
  const downloads: string[] = [];
  const image = { uri: "data:image/jpeg;base64,/9j/", name: "telegram.jpeg" };
  Object.assign(ctx.telegram, { downloadImage: async (id: string) => {
    downloads.push(id);
    if (id === "broken") throw new Error("download failed");
    return image;
  } });
  const photo = [{ file_id: "large", width: 900, height: 600 }, { file_id: "small", width: 90, height: 60 }];
  const base = messageUpdate(81, "", { threadId }).message;
  await ctx.gateway.handleUpdate({ update_id: 81, message: { ...base, photo, from: { id: USER_ID + 999 } } });
  await ctx.gateway.handleUpdate({ update_id: 82, message: { ...base, photo, message_thread_id: 99999 } });
  assert.deepEqual(downloads, []);
  const document = { file_id: "broken", mime_type: "image/jpeg" };
  await ctx.gateway.handleUpdate({ update_id: 83, message: { ...base, document } });
  assert.deepEqual(ctx.opencode.interrupts, []);
  assert.match(ctx.telegram.lastText()!.text, /无法读取图片/);
  await ctx.gateway.handleUpdate({ update_id: 84, message: { ...base, photo, caption: "解释报错" } });
  await ctx.gateway.handleUpdate({ update_id: 85, message: { ...base, message_id: 85, document: { ...document, file_id: "original" } } });
  assert.deepEqual(downloads, ["broken", "large", "original"]);
  assert.deepEqual(ctx.opencode.prompts.map(p => [p.sessionID, p.text, p.files]), [
    ["ses_image", "解释报错", [image]], ["ses_image", "请分析这张图片。", [image]],
  ]);
});

test("first-token latency is reported once from Telegram message to first text delta", async () => {
  let now = 5000;
  const ctx = await setup({ now: () => now });
  const root = await createRoot(ctx, "ses_first_token");
  await ctx.gateway.handleUpdate(messageUpdate(975, "你好", { threadId: root.threadId }));
  now = 5725;
  await ctx.gateway.handleEvent(ev("session.text.delta", { sessionID: "ses_first_token", assistantMessageID: "assistant_1", ordinal: 0, delta: "你" }, { created: now }));
  await ctx.gateway.handleEvent(ev("session.text.delta", { sessionID: "ses_first_token", assistantMessageID: "assistant_1", ordinal: 0, delta: "好" }, { created: now + 20 }));
  assert.equal(ctx.telegram.texts.filter((item) => item.text.startsWith("⚡ 首字响应：")).length, 1);
  assert.ok(ctx.telegram.texts.some((item) => item.threadId === root.threadId && item.text === "⚡ 首字响应：725ms"));
});

test("question forms in one topic are queued one at a time", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_questions");
  const fields = [{ key: "answer", type: "string", title: "问题", options: [{ value: "yes", label: "是" }, { value: "no", label: "否" }] }];
  await ctx.gateway.handleEvent(ev("form.created", { form: { id: "question_1", sessionID: "ses_questions", title: "问题一", fields } }));
  await ctx.gateway.handleEvent(ev("form.created", { form: { id: "question_2", sessionID: "ses_questions", title: "问题二", fields } }));
  assert.equal(ctx.telegram.polls.length, 1);
  assert.equal(ctx.telegram.polls[0]!.question, "问题");
  await ctx.gateway.handleUpdate(pollAnswerUpdate(980, ctx.telegram.polls[0]!.pollId, [0]));
  assert.deepEqual(ctx.opencode.formReplies.map((reply) => reply.formID), ["question_1"]);
  assert.equal(ctx.telegram.polls.length, 2);
  assert.equal(ctx.telegram.polls[1]!.question, "问题");
  assert.ok(ctx.telegram.texts.some((item) => item.text === "❓ OpenCode 需要你的回答：问题二"));
  await ctx.gateway.handleUpdate(pollAnswerUpdate(981, ctx.telegram.polls[1]!.pollId, [1]));
  assert.deepEqual(ctx.opencode.formReplies.map((reply) => reply.formID), ["question_1", "question_2"]);
  assert.ok(ctx.telegram.texts.some((item) => item.threadId === root.threadId && item.text.startsWith("✅ 已提交回答：问题二")));
});

test("multiple questions in one question form are presented sequentially", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_multi_questions");
  const options = [{ value: "yes", label: "是" }, { value: "no", label: "否" }];
  await ctx.gateway.handleEvent(ev("form.created", { form: { id: "question_pair", sessionID: "ses_multi_questions", title: "连续问题", fields: [
    { key: "first", type: "string", title: "第一个问题", options },
    { key: "second", type: "string", title: "第二个问题", options },
  ] } }));
  assert.equal(ctx.telegram.polls.length, 1);
  assert.equal(ctx.telegram.polls[0]!.question, "第一个问题");
  await ctx.gateway.handleUpdate(pollAnswerUpdate(982, ctx.telegram.polls[0]!.pollId, [0]));
  assert.equal(ctx.telegram.polls.length, 2);
  assert.equal(ctx.telegram.polls[1]!.question, "第二个问题");
  await ctx.gateway.handleUpdate(pollAnswerUpdate(983, ctx.telegram.polls[1]!.pollId, [1]));
  assert.equal(ctx.opencode.formReplies.length, 1);
  assert.deepEqual(ctx.opencode.formReplies[0]!.answer, { first: "yes", second: "no" });
});

test("network tools send start, completion and failure notices", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_network");
  const msg = "assistant_network";
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_network", assistantMessageID: msg, id: "search", name: "websearch" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_network", assistantMessageID: msg, id: "search", input: { query: "OpenCode API" } }));
  await ctx.gateway.handleEvent(ev("session.tool.success", { sessionID: "ses_network", assistantMessageID: msg, id: "search", content: [{ type: "text", text: "Found docs" }] }));
  await ctx.gateway.handleEvent(ev("session.tool.input.started", { sessionID: "ses_network", assistantMessageID: msg, id: "fetch", name: "webfetch" }));
  await ctx.gateway.handleEvent(ev("session.tool.called", { sessionID: "ses_network", assistantMessageID: msg, id: "fetch", input: { url: "https://example.com" } }));
  await ctx.gateway.handleEvent(ev("session.tool.failed", { sessionID: "ses_network", assistantMessageID: msg, id: "fetch", error: { message: "network down" } }));
  const notices = ctx.telegram.texts.filter((item) => item.threadId === root.threadId).map((item) => item.text);
  assert.ok(notices.includes("🌐 网络工具开始 · websearch\nOpenCode API"));
  assert.ok(notices.includes("🌐 网络工具完成 · websearch\n结果:\nFound docs"));
  const result = ctx.telegram.texts.find(x => x.text.endsWith("Found docs"))!;
  assert.deepEqual(result.entities, [{ type: "expandable_blockquote", offset: result.text.indexOf("Found docs"), length: 10 }]);
  assert.ok(notices.includes("🌐 网络工具开始 · webfetch\nhttps://example.com"));
  assert.ok(notices.includes("⚠️ 网络工具失败 · webfetch\nnetwork down"));
});

test("general topic settings toggle global tool silence and TPS display", async () => {
  const ctx = await setup();
  const generalCommand = {
    update_id: 950,
    message: {
      message_id: 950,
      chat: { id: CHAT_ID, type: "supergroup", is_forum: true },
      from: { id: USER_ID, is_bot: false },
      text: "/settings",
    },
  };
  await ctx.gateway.handleUpdate(generalCommand);
  assert.match(ctx.telegram.lastText()!.text, /静默通知 · 4\//);
  assert.equal(ctx.telegram.lastText()!.replyMarkup?.inline_keyboard.length, 4);
  const sent = ctx.telegram.texts.length;

  await ctx.gateway.handleUpdate({
    update_id: 951,
    callback_query: {
      id: "cb_silent",
      from: { id: USER_ID },
      data: "settings:silentToolNotifications",
      message: { message_id: 901, chat: { id: CHAT_ID, type: "supergroup", is_forum: true } },
    },
  });
  assert.deepEqual(ctx.telegram.answeredCallbacks, ["cb_silent"]);
  assert.equal(ctx.telegram.texts.length, sent);
  assert.equal(ctx.telegram.edits[0]?.messageId, 901);
  assert.match(ctx.telegram.edits[0]!.text, /静默通知 · 20\/20/);
  assert.match(ctx.telegram.edits[0]!.text, /执行总结显示 TPS：开/);
});

test("tool switches persist across restarts, bulk controls affect only their own setting", async () => {
  const storage = new MemoryStorage({ "tg/global-settings": { silentToolNotifications: true, silentShellNotifications: false } });
  let ctx = await setup({ storage });
  const sessionID = "ses_rules";
  await createRoot(ctx, sessionID);
  let seq = 400;
  const click = async (data: string, user = USER_ID) => {
    await ctx.gateway.handleUpdate({ update_id: ++seq, callback_query: {
      id: String(seq), from: { id: user }, data,
      message: { message_id: 45, chat: { id: CHAT_ID, is_forum: true } },
    } });
  };
  const button = (name: string) => ctx.telegram.edits.at(-1)!.markup.inline_keyboard.flat().find(b => b.text.endsWith(` ${name}`))!;
  const call = async (name: string, fail = false) => {
    const info = { sessionID, assistantMessageID: "m", id: String(++seq) };
    await ctx.gateway.handleEvent(ev("session.tool.input.started", { ...info, name }));
    await ctx.gateway.handleEvent(ev("session.tool.called", { ...info, input: { query: "test", command: "echo test" } }));
    await ctx.gateway.handleEvent(ev(fail ? "session.tool.failed" : "session.tool.success", { ...info, content: "result", error: { message: "broken" } }));
  };
  await click("settings:silent:0");
  assert.match(button("webfetch").text, /^✅/);
  assert.match(button("bash").text, /^⬜/);
  await click("settings:send:0:off", USER_ID + 1);
  assert.equal(ctx.telegram.edits.length, 1);
  await click("settings:send:0:off");
  await click(button("websearch").callback_data!);
  await click("settings:silent:0:on");
  await click(button("webfetch").callback_data!);
  await ctx.gateway.shutdown();
  ctx = await setup({ storage });
  await call("webfetch", true);
  await call("bash");
  await call("websearch");
  assert.deepEqual(ctx.telegram.texts.map(x => x.silent), [true, true]);
  await click("settings:send:0:on");
  await call("webfetch", true);
  assert.equal(ctx.telegram.lastText()!.silent, undefined);
  await call("bash");
  assert.equal(ctx.telegram.lastText()!.silent, true);
  await click("settings:silent:0:off");
  await call("bash");
  assert.equal(ctx.telegram.lastText()!.silent, undefined);
  const custom = "mcp_websearch_" + "x".repeat(70);
  await call(custom);
  await click("settings:send:2");
  const pick = ctx.telegram.edits.at(-1)!.markup.inline_keyboard[1]![0]!.callback_data!;
  assert.ok(Buffer.byteLength(pick) <= 64);
  await click(pick);
  const count = ctx.telegram.texts.length;
  await call(custom);
  await click("settings:home");
  assert.equal(ctx.telegram.texts.length, count);
  assert.ok(ctx.telegram.edits.every(e => e.messageId === 45));
});

test("file notices filter disabled paths, split mixed silence and keep one folded report", async () => {
  const storage = new MemoryStorage({ "tg/global-settings": { tools: { read: { silent: true }, write: { send: false } } } });
  const ctx = await setup({ storage, config: { toolFlushDelayMs: 60000 } });
  const sessionID = "ses_file_rules";
  await createRoot(ctx, sessionID);
  const before = ctx.telegram.texts.length;
  for (const name of ["read", "edit", "write"]) {
    const info = { sessionID, assistantMessageID: "m", id: name };
    await ctx.gateway.handleEvent(ev("session.tool.input.started", { ...info, name }));
    await ctx.gateway.handleEvent(ev("session.tool.called", { ...info, input: { path: `${name}.ts` } }));
    await ctx.gateway.handleEvent(ev("session.tool.success", info));
  }
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID }));
  const sent = ctx.telegram.texts.slice(before);
  assert.equal(sent.length, 4);
  assert.equal(sent[0]!.silent, true);
  assert.match(sent[0]!.text, /read\.ts/);
  assert.equal(sent[1]!.silent, undefined);
  assert.match(sent[1]!.text, /edit\.ts/);
  assert.ok(sent[2]!.entities!.length >= 2);
  assert.ok(sent.every(x => !x.text.includes("write.ts")));
});

test("settings edit one menu, refresh localized commands and persist the language across restarts", async () => {
  const storage = new MemoryStorage();
  const ctx = await setup({ storage });
  const click = (key: string, userId = USER_ID) => ({ callback_query: {
    id: key, from: { id: userId }, data: `settings:${key}`,
    message: { message_id: 42, chat: { id: CHAT_ID, is_forum: true } },
  }, update_id: 42 });
  await ctx.gateway.handleUpdate(click("en-US", USER_ID + 999));
  assert.equal(ctx.telegram.edits.length, 0);
  await ctx.gateway.handleUpdate(click("en-US"));
  await ctx.gateway.handleUpdate(click("showTps"));
  await ctx.gateway.handleUpdate(click("silentShellNotifications"));
  assert.equal(ctx.telegram.texts.length, 0);
  assert.deepEqual(ctx.telegram.edits.map(e => e.messageId), [42, 42, 42]);
  assert.match(ctx.telegram.edits[0]!.text, /Language: English/);
  assert.equal(ctx.telegram.edits[0]!.markup.inline_keyboard[3]?.[1]?.text, "✓ English");
  assert.equal(ctx.telegram.commandSets.length, 2);
  await ctx.gateway.shutdown();
  const restored = await setup({ storage });
  assert.equal(restored.telegram.commandSets[0]?.find(c => c.command === "help")?.description, "Show help");
  await restored.gateway.handleUpdate(messageUpdate(43, "/settings", { threadId: 1 }));
  assert.match(restored.telegram.lastText()!.text, /Show TPS in summaries: Off/);
  await restored.gateway.handleUpdate(click("zh-CN"));
  assert.match(restored.telegram.edits[0]!.text, /语言：简体中文/);
});

test("shell output is sent as an expandable blockquote by default", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_shell_fold");
  await ctx.gateway.handleEvent(ev("session.shell.ended", {
    sessionID: "ses_shell_fold",
    shell: { id: "sh_fold", command: "npm test", status: "exited", exit: 0 },
    output: { output: "test output" },
  }));
  const sent = ctx.telegram.lastText()!;
  assert.equal(sent.threadId, root.threadId);
  assert.equal(sent.silent, true);
  const outputOffset = sent.text.indexOf("test output");
  assert.deepEqual(sent.entities, [
    { type: "pre", offset: sent.text.indexOf("npm test"), length: 8 },
    { type: "expandable_blockquote", offset: outputOffset, length: "test output".length },
  ]);
});

// ---------------------------------------------------------------------------
// Whitelist and update filtering
// ---------------------------------------------------------------------------

test("non-whitelisted users, bots, other chats, unknown threads and malformed messages are ignored", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_filter", { title: "过滤" });
  const textsBefore = ctx.telegram.texts.length;

  await ctx.gateway.handleUpdate(messageUpdate(1, "hack", { threadId: root.threadId, userId: 999 }));
  await ctx.gateway.handleUpdate(messageUpdate(2, "bot", { threadId: root.threadId, isBot: true }));
  await ctx.gateway.handleUpdate(messageUpdate(3, "other chat", { threadId: root.threadId, chatId: -100777 }));
  await ctx.gateway.handleUpdate(messageUpdate(4, "unknown thread", { threadId: 999 }));
  await ctx.gateway.handleUpdate(messageUpdate(5, "   ", { threadId: root.threadId }));
  await ctx.gateway.handleUpdate({
    update_id: 6,
    message: {
      message_id: 1,
      chat: { id: CHAT_ID, type: "supergroup", is_forum: true },
      from: { id: USER_ID, is_bot: false },
      message_thread_id: root.threadId,
      is_topic_message: true,
    },
  });
  await ctx.gateway.handleUpdate({
    update_id: 7,
    message: {
      message_id: 2,
      chat: { id: CHAT_ID, type: "supergroup", is_forum: true },
      from: { id: USER_ID, is_bot: false },
      message_thread_id: root.threadId,
      is_topic_message: true,
      text: "/help",
      poll: { id: "p", question: "q" },
    },
  });
  await ctx.gateway.handleUpdate({
    update_id: 8,
    message: {
      message_id: 3,
      chat: { id: CHAT_ID, type: "supergroup", is_forum: true },
      from: { id: USER_ID, is_bot: false },
      text: "no thread",
    },
  });
  await ctx.gateway.handleUpdate({ update_id: 9 });

  await ctx.gateway.waitForIdle();
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.equal(ctx.opencode.interrupts.length, 0);
  assert.equal(ctx.telegram.texts.length, textsBefore);

  await ctx.gateway.handleUpdate(messageUpdate(10, "合法消息", { threadId: root.threadId }));
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.equal(ctx.opencode.prompts[0]!.text, "合法消息");
  assert.equal(ctx.opencode.interrupts.length, 1);
});

test("allowedChatIds and allowedUserIds can be extended explicitly", async () => {
  const ctx = await setup({
    config: {
      allowedUserIds: new Set([USER_ID, 43]),
      allowedChatIds: new Set([CHAT_ID, -100555]),
    },
  });
  // Topics are always created in the configured chatId.
  const root = await createRoot(ctx, "ses_multi", { title: "多用户" });
  assert.equal(root.chatId, CHAT_ID);
  await ctx.gateway.handleUpdate(messageUpdate(1, "来自 43", { threadId: root.threadId, userId: 43 }));
  assert.equal(ctx.opencode.prompts.length, 1);
  assert.equal(ctx.opencode.prompts[0]!.metadata?.userId, 43);
});

// ---------------------------------------------------------------------------
// Hydration and lifecycle
// ---------------------------------------------------------------------------

test("server.connected hydrates active sessions, buffered events and pending forms", async () => {
  const ctx = await setup();
  // An event for an unknown session is buffered while offline.
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_buf", text: "离线时的输出" }));
  assert.equal(ctx.telegram.topics.length, 0);

  ctx.opencode.addSession({ id: "ses_buf", title: "活动会话", agent: "build", location: { directory: "E:\\proj" } });
  ctx.opencode.active = ["ses_buf"];
  ctx.opencode.addForm({
    id: "form_hydrated",
    sessionID: "ses_buf",
    title: "选择",
    fields: [{ key: "choice", type: "string", title: "选项", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }],
  });

  await ctx.gateway.handleEvent(ev("server.connected"));
  assert.equal(ctx.telegram.topics.length, 1);
  assert.equal(ctx.telegram.topics[0]!.name, "活动会话");
  assert.deepEqual(
    ctx.telegram.texts.map((item) => item.text),
    [
      "🆕 已为 OpenCode 会话创建话题\n活动会话\n目录: E:\\proj\n代理: build",
      "离线时的输出",
      "❓ OpenCode 需要你的回答：选择",
    ],
  );
  assert.equal(ctx.telegram.polls.length, 1);
  const poll = ctx.telegram.polls[0]!;
  assert.equal(poll.question, "选项");
  assert.equal(poll.threadId, ctx.telegram.topics[0]!.threadId);

  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [1], USER_ID));
  assert.deepEqual(ctx.opencode.formReplies, [{ sessionID: "ses_buf", formID: "form_hydrated", answer: { choice: "b" } }]);
});

test("server.connected settles forms that no longer exist and tolerates sync failures", async () => {
  const ctx = await setup();
  await createRoot(ctx, "ses_root", { title: "根" });
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_stale",
        sessionID: "ses_root",
        title: "过期表单",
        fields: [{ key: "x", type: "string", title: "X", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }],
      },
    }),
  );
  const poll = ctx.telegram.polls[0]!;

  // On reconnect the session is idle and the form is gone on the server.
  ctx.opencode.active = [];
  await ctx.gateway.handleEvent(ev("server.connected"));
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.ok(ctx.telegram.textContents().includes("ℹ️ 表单已结束：过期表单"));

  await ctx.gateway.handleUpdate(pollAnswerUpdate(1, poll.pollId, [0], USER_ID));
  assert.equal(ctx.opencode.formReplies.length, 0, "settled forms ignore late poll answers");

  ctx.opencode.failListActive = new Error("offline");
  await ctx.gateway.handleEvent(ev("server.connected"));
  assert.ok(ctx.lines.some((line) => line.includes("hydrate.active_failed")));
});

test("syncActiveOnConnect=false skips hydration on server.connected", async () => {
  const ctx = await setup({ config: { syncActiveOnConnect: false } });
  ctx.opencode.addSession({ id: "ses_active", title: "活动" });
  ctx.opencode.active = ["ses_active"];
  await ctx.gateway.handleEvent(ev("server.connected"));
  assert.equal(ctx.telegram.topics.length, 0);
});

test("gateway persists the offset and stops processing after shutdown", async () => {
  const ctx = await setup();
  assert.equal(ctx.gateway.getOffset(), undefined);
  await ctx.gateway.setOffset(123);
  assert.equal(ctx.gateway.getOffset(), 123);

  const root = await createRoot(ctx, "ses_shut", { title: "关闭" });
  await ctx.gateway.shutdown();
  await ctx.gateway.handleUpdate(messageUpdate(1, "after shutdown", { threadId: root.threadId }));
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_shut", text: "ignored" }));
  assert.equal(ctx.opencode.prompts.length, 0);
  assert.ok(!ctx.telegram.textContents().includes("ignored"));
});

// ---------------------------------------------------------------------------
// Shell notifications
// ---------------------------------------------------------------------------

test("session.shell.started/ended send silent shell notifications, labelled for children", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_shell", { title: "Shell 测试" });
  await createChild(ctx, "ses_shell", "ses_shell_child", { title: "子任务", agent: "explore" });

  await ctx.gateway.handleEvent(
    ev("session.shell.started", {
      sessionID: "ses_shell",
      shell: { id: "sh_1", status: "running", command: "npm test", cwd: "E:\\proj", time: { started: 1000 } },
    }),
  );
  assert.deepEqual(ctx.telegram.lastText(), {
    chatId: CHAT_ID,
    threadId: root.threadId,
    text: "🐚 Shell 开始 · sh_1\n命令: npm test\n目录: E:\\proj",
    entities: [{ type: "pre", offset: "🐚 Shell 开始 · sh_1\n命令: ".length, length: 8 }],
    silent: true,
  });

  await ctx.gateway.handleEvent(
    ev("session.shell.ended", {
      sessionID: "ses_shell",
      shell: { id: "sh_1", status: "exited", command: "npm test", exit: 0, time: { started: 1000, completed: 3500 } },
      output: { output: "all green\n", cursor: 10, size: 10, truncated: false },
    }),
  );
  const ended = ctx.telegram.lastText()!;
  assert.equal(ended.silent, true);
  assert.equal(ended.threadId, root.threadId);
  assert.ok(ended.text.startsWith("🐚 Shell 结束 · 已完成 · 2.5s\n命令: npm test\n输出:\nall green"));

  // Child shell notifications are labelled and delivered to the owner topic.
  await ctx.gateway.handleEvent(
    ev("session.shell.started", { sessionID: "ses_shell_child", shell: { id: "sh_2", command: "ls" } }),
  );
  const childShell = ctx.telegram.lastText()!;
  assert.equal(childShell.threadId, root.threadId);
  assert.equal(childShell.silent, true);
  assert.ok(childShell.text.startsWith("🐚 Shell 开始 · sh_2 · 子代理 explore"));

  // Malformed shell payloads are ignored.
  const before = ctx.telegram.texts.length;
  await ctx.gateway.handleEvent(ev("session.shell.started", { sessionID: "ses_shell", shell: {} }));
  await ctx.gateway.handleEvent(ev("session.shell.ended", { sessionID: "ses_shell", shell: "nope" }));
  assert.equal(ctx.telegram.texts.length, before);

  // Disabled shell notifications send nothing.
  const quiet = await setup({ config: { shellNotifications: false } });
  await createRoot(quiet, "ses_quiet", { title: "静默" });
  const quietBefore = quiet.telegram.texts.length;
  await quiet.gateway.handleEvent(ev("session.shell.started", { sessionID: "ses_quiet", shell: { id: "sh_3", command: "pwd" } }));
  await quiet.gateway.handleEvent(
    ev("session.shell.ended", {
      sessionID: "ses_quiet",
      shell: { id: "sh_3", command: "pwd", status: "exited", exit: 0 },
      output: { output: "/" },
    }),
  );
  assert.equal(quiet.telegram.texts.length, quietBefore);
});

// ---------------------------------------------------------------------------
// Rich Messages
// ---------------------------------------------------------------------------

test("assistant text uses Rich Messages by default and plain text when disabled", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_rich", { title: "富文本" });
  await createChild(ctx, "ses_rich", "ses_rich_child", { title: "子任务", agent: "explore" });

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_rich", text: "**你好** `世界`" }));
  assert.equal(ctx.telegram.richTexts.length, 1);
  assert.deepEqual(ctx.telegram.richTexts[0], { chatId: CHAT_ID, threadId: root.threadId, markdown: "**你好** `世界`" });
  assert.deepEqual(ctx.telegram.lastText(), { chatId: CHAT_ID, threadId: root.threadId, text: "**你好** `世界`" });

  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_rich_child", text: "子代理输出" }));
  assert.equal(ctx.telegram.richTexts.length, 2);
  assert.equal(ctx.telegram.richTexts[1]!.threadId, root.threadId);
  assert.equal(ctx.telegram.richTexts[1]!.markdown, "🤖 子代理（explore）\n子代理输出");

  // System / shell / user mirror messages stay plain text.
  await ctx.gateway.handleEvent(ev("session.execution.started", { sessionID: "ses_rich" }));
  await ctx.gateway.handleEvent(ev("session.shell.started", { sessionID: "ses_rich", shell: { id: "sh_r", command: "echo hi" } }));
  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_rich",
      inboxID: "in_r",
      item: { type: "user", payload: { text: "用户消息" } },
    }),
  );
  assert.equal(ctx.telegram.richTexts.length, 2);
  assert.ok(ctx.telegram.textContents().includes("👤 用户\n用户消息"));

  const plain = await setup({ config: { richMessages: false } });
  await createRoot(plain, "ses_plain", { title: "纯文本" });
  await plain.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_plain", text: "**plain**" }));
  assert.equal(plain.telegram.richTexts.length, 0);
  assert.deepEqual(plain.telegram.lastText(), {
    chatId: CHAT_ID,
    threadId: plain.telegram.topics[0]!.threadId,
    text: "**plain**",
  });

  // A rich send failure is logged and does not crash or duplicate the message.
  const failing = await setup({ telegram: { failSendRich: new Error("rich down") } });
  await createRoot(failing, "ses_fail", { title: "失败" });
  const countBefore = failing.telegram.texts.length;
  await failing.gateway.handleEvent(ev("session.text.ended", { sessionID: "ses_fail", text: "不会发送" }));
  assert.equal(failing.telegram.texts.length, countBefore);
  assert.ok(failing.lines.some((line) => line.includes("telegram.send_rich.failed")));
});

// ---------------------------------------------------------------------------
// /M model switching
// ---------------------------------------------------------------------------

test("/M without arguments polls the 5 most recent models and switches on vote", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_model", { title: "模型", model: { id: "m1", providerID: "p1" } });
  for (let i = 2; i <= 6; i++) {
    await ctx.gateway.handleEvent(ev("session.model.selected", { sessionID: "ses_model", model: { id: `m${i}`, providerID: "p1" } }));
  }
  // Re-selecting m3 moves it to the front of the recent list.
  await ctx.gateway.handleEvent(ev("session.model.selected", { sessionID: "ses_model", model: { id: "m3", providerID: "p1" } }));

  await ctx.gateway.handleUpdate(messageUpdate(1, "/status", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("模型: p1/m3"));

  await ctx.gateway.handleUpdate(messageUpdate(2, "/M", { threadId: root.threadId }));
  const poll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;
  assert.deepEqual(poll.options, ["p1/m3", "p1/m6", "p1/m5", "p1/m4", "p1/m2"]);
  assert.equal(poll.allowsMultipleAnswers, false);
  assert.equal(poll.isAnonymous, false);
  assert.ok(poll.question.startsWith("🧠 选择要切换的模型"));
  assert.ok(poll.question.includes("当前: p1/m3"));

  // Unauthorized votes are ignored.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(3, poll.pollId, [1], 999));
  assert.equal(ctx.opencode.modelSwitches.length, 0);
  assert.equal(ctx.telegram.stoppedPolls.length, 0);

  // First valid vote switches the model, stops the poll and updates status.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(4, poll.pollId, [1], USER_ID));
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.deepEqual(ctx.opencode.modelSwitches, [{ sessionID: "ses_model", model: { id: "m6", providerID: "p1" } }]);
  assert.equal(ctx.telegram.lastText()!.text, "✅ 已切换模型：p1/m6");
  await ctx.gateway.handleUpdate(messageUpdate(5, "/status", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("模型: p1/m6"));

  // Later votes on the resolved poll are ignored.
  await ctx.gateway.handleUpdate(pollAnswerUpdate(6, poll.pollId, [2], USER_ID));
  assert.equal(ctx.opencode.modelSwitches.length, 1);
  assert.equal(ctx.telegram.stoppedPolls.length, 1);

  // The switched model is now the most recent one, so it heads the next poll (/m alias + mention).
  await ctx.gateway.handleUpdate(messageUpdate(7, "/m@testbot", { threadId: root.threadId }));
  const nextPoll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;
  assert.deepEqual(nextPoll.options, ["p1/m6", "p1/m3", "p1/m5", "p1/m4", "p1/m2"]);
  // Creating a new poll closes the previous one.
  assert.deepEqual(ctx.telegram.stoppedPolls[ctx.telegram.stoppedPolls.length - 1], {
    chatId: CHAT_ID,
    messageId: poll.messageId,
  });
});

test("/M <query> switches by exact or single partial match and reports ambiguity or failures", async () => {
  const models = [
    { id: "deepseek-v4.1-flash-free", modelID: "deepseek-v4.1-flash-free", providerID: "opencode", name: "DeepSeek V4.1 Flash", enabled: true },
    { id: "z-ai/glm-5.3-flash", modelID: "z-ai/glm-5.3-flash", providerID: "nvidia", name: "GLM 5.3 Flash", enabled: true },
    { id: "glm-5.3", modelID: "glm-5.3", providerID: "zhipu", name: "GLM 5.3", enabled: true },
    { id: "glm-5.3-pro", modelID: "glm-5.3-pro", providerID: "zhipu", name: "GLM 5.3 Pro", enabled: true },
  ];
  const ctx = await setup({ opencode: { models } });
  const root = await createRoot(ctx, "ses_query", { title: "查询模型" });

  await ctx.gateway.handleUpdate(messageUpdate(1, "/M deepseek-v4.1-flash-free", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.modelSwitches[0], {
    sessionID: "ses_query",
    model: { id: "deepseek-v4.1-flash-free", providerID: "opencode" },
  });
  assert.equal(ctx.telegram.lastText()!.text, "✅ 已切换模型：DeepSeek V4.1 Flash (opencode/deepseek-v4.1-flash-free)");

  await ctx.gateway.handleUpdate(messageUpdate(2, "/M nvidia/glm-5.3-flash", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.modelSwitches[1], {
    sessionID: "ses_query",
    model: { id: "z-ai/glm-5.3-flash", providerID: "nvidia" },
  });
  assert.equal(ctx.telegram.lastText()!.text, "✅ 已切换模型：GLM 5.3 Flash (nvidia/z-ai/glm-5.3-flash)");

  // A single partial match switches too.
  await ctx.gateway.handleUpdate(messageUpdate(3, "/M pro", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.modelSwitches[2], { sessionID: "ses_query", model: { id: "glm-5.3-pro", providerID: "zhipu" } });

  // Ambiguous partial matches list candidates without switching.
  const before = ctx.opencode.modelSwitches.length;
  await ctx.gateway.handleUpdate(messageUpdate(4, "/M glm", { threadId: root.threadId }));
  const ambiguous = ctx.telegram.lastText()!.text;
  assert.ok(ambiguous.startsWith("❓ 匹配到多个模型"));
  assert.ok(ambiguous.includes("zhipu/glm-5.3"));
  assert.ok(ambiguous.includes("zhipu/glm-5.3-pro"));
  assert.equal(ctx.opencode.modelSwitches.length, before);

  // Not found.
  await ctx.gateway.handleUpdate(messageUpdate(5, "/M nope-model", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.startsWith("❓ 未找到匹配的模型：nope-model"));

  // Polls show the friendly model names remembered from the model list.
  await ctx.gateway.handleUpdate(messageUpdate(6, "/M", { threadId: root.threadId }));
  const poll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;
  assert.equal(poll.options[0], "GLM 5.3 Pro (zhipu/glm-5.3-pro)");

  // Switch failure is reported.
  ctx.opencode.failSwitchModel = new Error("switch boom");
  await ctx.gateway.handleUpdate(messageUpdate(7, "/M glm-5.3", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, "⚠️ 切换模型失败：Error: switch boom");

  // listModels failure is reported.
  ctx.opencode.failListModels = new Error("list boom");
  await ctx.gateway.handleUpdate(messageUpdate(8, "/M anything", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, "⚠️ 获取模型列表失败：Error: list boom");
});

test("/M hints when fewer than two models are recent or sending the poll fails", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_few", { title: "少量模型" });
  await ctx.gateway.handleUpdate(messageUpdate(1, "/M", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("还没有最近使用的模型"));
  assert.equal(ctx.telegram.polls.length, 0);

  await ctx.gateway.handleEvent(ev("session.model.selected", { sessionID: "ses_few", model: { id: "only", providerID: "p" } }));
  await ctx.gateway.handleUpdate(messageUpdate(2, "/M", { threadId: root.threadId }));
  assert.ok(ctx.telegram.lastText()!.text.includes("最近只使用过 1 个模型：p/only"));
  assert.equal(ctx.telegram.polls.length, 0);

  const failing = await setup({ telegram: { failSendPoll: new Error("poll boom") } });
  const failRoot = await createRoot(failing, "ses_pollfail", { title: "投票失败", model: { id: "m1", providerID: "p" } });
  await failing.gateway.handleEvent(
    ev("session.model.selected", { sessionID: "ses_pollfail", model: { id: "m2", providerID: "p" } }),
  );
  await failing.gateway.handleUpdate(messageUpdate(1, "/M", { threadId: failRoot.threadId }));
  assert.equal(failing.telegram.lastText()!.text, "⚠️ 发送模型投票失败：Error: poll boom");
});

test("session.deleted closes active model polls and ignores later votes", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_del_model", { title: "删除模型投票", model: { id: "m1", providerID: "p" } });
  await ctx.gateway.handleEvent(
    ev("session.model.selected", { sessionID: "ses_del_model", model: { id: "m2", providerID: "p" } }),
  );
  await ctx.gateway.handleUpdate(messageUpdate(1, "/M", { threadId: root.threadId }));
  const poll = ctx.telegram.polls[0]!;
  await ctx.gateway.handleEvent(ev("session.deleted", { sessionID: "ses_del_model" }));
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  await ctx.gateway.handleUpdate(pollAnswerUpdate(2, poll.pollId, [0], USER_ID));
  assert.equal(ctx.opencode.modelSwitches.length, 0);
});

// ---------------------------------------------------------------------------
// /edit and /stop
// ---------------------------------------------------------------------------

test("/edit only removes the latest turn's bot output after a restart, preserving user mirrors and command replies", async () => {
  const storage = new MemoryStorage();
  const ctx = await setup({ storage });
  const sessionID = "ses_clean";
  const { threadId } = await createRoot(ctx, sessionID);
  const prompt = (inboxID: string) => ctx.gateway.handleEvent(ev("session.inbox.enqueued", {
    sessionID, inboxID, item: { type: "user", payload: { text: inboxID } },
  }));
  await prompt("first");
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID, text: "keep" }));
  await prompt("second");
  await ctx.gateway.handleUpdate(messageUpdate(1, "/status", { threadId }));
  const firstOutput = 5001 + ctx.telegram.texts.length;
  await createChild(ctx, sessionID, "sub");
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID: "sub", text: "child output" }));
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID, text: "reply" }));
  await ctx.gateway.handleEvent(ev("permission.asked", { sessionID, id: "perm", action: "read" }));
  await ctx.gateway.handleEvent(ev("session.execution.succeeded", { sessionID }));
  await ctx.gateway.shutdown();
  const restored = await setup({ storage });
  await restored.gateway.handleUpdate(messageUpdate(2, "/edit", { threadId }));
  assert.deepEqual(restored.telegram.deleted, [{ chatId: CHAT_ID, ids: [firstOutput + 3, firstOutput + 2, firstOutput + 1, firstOutput] }]);
  await restored.gateway.handleUpdate(messageUpdate(3, "/edit", { threadId }));
  assert.equal(restored.telegram.deleted.length, 1);
});

test("/edit preserves output on failure or mismatched prompts and batches only returned Telegram IDs", async () => {
  const ctx = await setup();
  const sessionID = "ses_batch";
  const { threadId } = await createRoot(ctx, sessionID);
  await ctx.gateway.handleUpdate(messageUpdate(1, "hello", { threadId, messageId: 777 }));
  const id = ctx.opencode.prompts[0]!.id!;
  const ids = Array.from({ length: 102 }, (_, i) => 10000 + 2 * i);
  ctx.telegram.sendRichMarkdown = async () => ids.map(message_id => ({ message_id, message_thread_id: threadId }));
  await ctx.gateway.handleEvent(ev("session.text.ended", { sessionID, text: "long" }));
  ctx.opencode.contexts.set(sessionID, [{ type: "user", id: "other", text: "other" }]);
  await ctx.gateway.handleUpdate(messageUpdate(2, "/edit", { threadId }));
  ctx.opencode.contexts.set(sessionID, [{ type: "user", id, text: "hello" }]);
  ctx.opencode.stageRevertFailures = [new Error("failed")];
  await ctx.gateway.handleUpdate(messageUpdate(3, "/edit", { threadId }));
  assert.equal(ctx.telegram.deleted.length, 0);
  const remove = ctx.telegram.deleteMessages.bind(ctx.telegram);
  ctx.telegram.deleteMessages = async (chat, batch) => {
    if (batch.length === 2) throw new Error("expired");
    await remove(chat, batch);
  };
  await ctx.gateway.handleUpdate(messageUpdate(4, "/edit", { threadId }));
  assert.deepEqual(ctx.telegram.deleted[0]?.ids, ids.slice(2).reverse());
  assert.match(ctx.telegram.lastText()!.text, /有 2 条机器人消息/);
  ctx.telegram.deleteMessages = remove;
  await ctx.gateway.handleUpdate(messageUpdate(5, "/edit", { threadId }));
  assert.deepEqual(ctx.telegram.deleted[1]?.ids, ids.slice(0, 2).reverse());
});

test("/edit interrupts the session tree, reverts to the last user message and reports restored files", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_edit", { title: "回退测试" });
  await createChild(ctx, "ses_edit", "ses_edit_child", { title: "子任务", agent: "explore" });
  ctx.opencode.contexts.set("ses_edit", [
    { id: "msg_u1", type: "user", text: "第一轮" },
    { id: "msg_a1", type: "assistant", text: "回复" },
    { id: "msg_u2", type: "user", text: "第二轮：修复登录" },
    { id: "msg_a2", type: "assistant", text: "正在修复" },
  ]);
  ctx.opencode.stageRevertResult = {
    messageID: "msg_u2",
    files: [
      { file: "src/login.ts", status: "modified" },
      { file: "src/session.ts", status: "modified" },
    ],
  };
  // Pending work that /edit must clear first.
  await ctx.gateway.handleEvent(ev("session.execution.failed", { sessionID: "ses_edit", error: { message: "boom" } }));
  const retryPoll = ctx.telegram.polls[ctx.telegram.polls.length - 1]!;
  ctx.opencode.permissions.set("ses_edit_child", [{ id: "perm_edit", sessionID: "ses_edit_child", action: "bash" }]);

  await ctx.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: root.threadId }));

  assert.deepEqual(ctx.opencode.interrupts, ["ses_edit", "ses_edit_child"]);
  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID: "ses_edit_child", requestID: "perm_edit", decision: "reject" }]);
  assert.deepEqual(ctx.telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: retryPoll.messageId }]);
  assert.deepEqual(ctx.opencode.contextCalls, ["ses_edit"]);
  assert.deepEqual(ctx.opencode.revertStages, [{ sessionID: "ses_edit", messageID: "msg_u2", options: { files: true } }]);
  const reply = ctx.telegram.lastText()!.text;
  assert.ok(reply.startsWith("↩️ 已打断当前执行并回退到上一条用户消息"));
  assert.ok(reply.includes("已恢复 2 个文件: src/login.ts, src/session.ts"));
  assert.ok(reply.includes("已恢复提示词:\n第二轮：修复登录"));
});

test("/edit falls back to the last tracked user prompt when context has no user message", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_compact", { title: "压缩会话" });
  // Telegram-sourced prompts are tracked on the owner but not mirrored as user text.
  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_compact",
      inboxID: "msg_tg_100_77",
      item: { type: "user", payload: { text: "请重构支付模块", metadata: { source: "telegram" } } },
    }),
  );
  assert.ok(!ctx.telegram.textContents().includes("👤 用户\n请重构支付模块"));

  // Child inbox prompts must not override the owner's tracked prompt.
  await createChild(ctx, "ses_compact", "ses_compact_child", { title: "子任务", agent: "explore" });
  await ctx.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_compact_child",
      inboxID: "msg_child",
      item: { type: "user", payload: { text: "子代理提示" } },
    }),
  );

  // Context has only compaction + assistant messages (no user message).
  ctx.opencode.contexts.set("ses_compact", [
    { id: "msg_c", type: "compaction" },
    { id: "msg_a", type: "assistant", text: "已压缩" },
  ]);
  await ctx.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.revertStages, [
    { sessionID: "ses_compact", messageID: "msg_tg_100_77", options: { files: true } },
  ]);
  const reply = ctx.telegram.lastText()!.text;
  assert.ok(reply.includes("已恢复提示词:\n请重构支付模块"));
  assert.ok(!reply.includes("子代理提示"));

  // If reading the context fails entirely the tracked fallback is still used.
  const fallback = await setup();
  const fallbackRoot = await createRoot(fallback, "ses_ctx_fail", { title: "上下文失败" });
  await fallback.gateway.handleEvent(
    ev("session.inbox.enqueued", {
      sessionID: "ses_ctx_fail",
      inboxID: "msg_prev",
      item: { type: "user", payload: { text: "上一条提示词" } },
    }),
  );
  fallback.opencode.failContext = new Error("context down");
  await fallback.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: fallbackRoot.threadId }));
  assert.equal(fallback.opencode.revertStages[0]?.messageID, "msg_prev");
  assert.ok(fallback.telegram.lastText()!.text.includes("已恢复提示词:\n上一条提示词"));
});

test("/edit reports when no user message is available", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_empty", { title: "空会话" });
  ctx.opencode.contexts.set("ses_empty", [
    { id: "msg_c", type: "compaction" },
    { id: "msg_a", type: "assistant", text: "hi" },
  ]);
  await ctx.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: root.threadId }));
  assert.equal(ctx.telegram.lastText()!.text, "⚠️ 未找到可回退的用户消息（会话可能已被压缩或清空）。");
  assert.equal(ctx.opencode.revertStages.length, 0);
  assert.deepEqual(ctx.opencode.interrupts, ["ses_empty"]);
});

test("/edit retries revert staging while the session is busy and reports failures", async () => {
  const busy = Object.assign(new Error("SessionBusyError: session is running"), { status: 409 });

  const ctx = await setup();
  const root = await createRoot(ctx, "ses_busy", { title: "忙碌回退" });
  ctx.opencode.contexts.set("ses_busy", [{ id: "msg_u", type: "user", text: "继续" }]);
  ctx.opencode.stageRevertFailures = [busy, busy];
  ctx.opencode.stageRevertResult = { messageID: "msg_u", files: [{ file: "a.ts" }] };
  await ctx.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: root.threadId }));
  assert.equal(ctx.opencode.revertStages.length, 3);
  assert.deepEqual(ctx.sleeps, [250, 500]);
  assert.ok(ctx.telegram.lastText()!.text.includes("已恢复 1 个文件: a.ts"));

  // Busy errors that persist through all retries produce the failure reply.
  const exhausted = await setup();
  const exhaustedRoot = await createRoot(exhausted, "ses_busy2", { title: "持续忙碌" });
  exhausted.opencode.contexts.set("ses_busy2", [{ id: "msg_u", type: "user", text: "继续" }]);
  exhausted.opencode.failStageRevert = busy;
  await exhausted.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: exhaustedRoot.threadId }));
  assert.equal(exhausted.opencode.revertStages.length, 5);
  assert.deepEqual(exhausted.sleeps, [250, 500, 1000, 1500]);
  assert.equal(exhausted.telegram.lastText()!.text, "⚠️ 回退失败：Error: SessionBusyError: session is running");

  // A non-busy failure is not retried.
  const fatal = await setup();
  const fatalRoot = await createRoot(fatal, "ses_fatal", { title: "失败回退" });
  fatal.opencode.contexts.set("ses_fatal", [{ id: "msg_u", type: "user", text: "继续" }]);
  fatal.opencode.failStageRevert = new Error("revert boom");
  await fatal.gateway.handleUpdate(messageUpdate(1, "/edit", { threadId: fatalRoot.threadId }));
  assert.equal(fatal.opencode.revertStages.length, 1);
  assert.deepEqual(fatal.sleeps, []);
  assert.equal(fatal.telegram.lastText()!.text, "⚠️ 回退失败：Error: revert boom");
});

test("/stop interrupts the root and every child, cancelling forms and permissions", async () => {
  const ctx = await setup();
  const root = await createRoot(ctx, "ses_stop", { title: "停止树" });
  await createChild(ctx, "ses_stop", "ses_stop_child1", { title: "子1", agent: "explore" });
  await createChild(ctx, "ses_stop", "ses_stop_child2", { title: "子2", agent: "build" });
  await ctx.gateway.handleEvent(
    ev("form.created", {
      form: {
        id: "form_stop",
        sessionID: "ses_stop_child1",
        title: "停止表单",
        fields: [{ key: "a", type: "string", title: "A", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] }],
      },
    }),
  );
  ctx.opencode.permissions.set("ses_stop_child2", [{ id: "perm_stop", sessionID: "ses_stop_child2", action: "bash" }]);

  await ctx.gateway.handleUpdate(messageUpdate(1, "/stop", { threadId: root.threadId }));
  assert.deepEqual(ctx.opencode.interrupts, ["ses_stop", "ses_stop_child1", "ses_stop_child2"]);
  assert.equal(ctx.telegram.lastText()!.text, "⏹ 已请求停止当前执行。");
  assert.deepEqual(ctx.opencode.permissionReplies, [{ sessionID: "ses_stop_child2", requestID: "perm_stop", decision: "reject" }]);
  assert.deepEqual(ctx.opencode.formCancels.map((cancel) => cancel.formID), ["form_stop"]);

  // Partial failure: the remaining sessions are still interrupted and the first error is reported.
  const partial = await setup();
  const partialRoot = await createRoot(partial, "ses_pstop", { title: "部分失败" });
  await createChild(partial, "ses_pstop", "ses_pstop_child", { title: "子", agent: "explore" });
  partial.opencode.failInterrupt = new Error("interrupt boom");
  await partial.gateway.handleUpdate(messageUpdate(1, "/stop", { threadId: partialRoot.threadId }));
  assert.deepEqual(partial.opencode.interrupts, ["ses_pstop", "ses_pstop_child"]);
  assert.equal(partial.telegram.lastText()!.text, "⚠️ 停止失败：Error: interrupt boom");
});
