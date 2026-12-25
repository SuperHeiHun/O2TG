import test from "node:test";
import assert from "node:assert/strict";
import { FormController, type FormRoute } from "../src/forms.ts";
import type { BotConfig, FormField, FormInfo } from "../src/types.ts";
import {
  CHAT_ID,
  FakeOpenCode,
  FakeTelegram,
  THREAD_ID,
  USER_ID,
  makeConfig,
  makeLoadedStore,
  makeLogger,
} from "./helpers.ts";

const ROOT = "ses_root";
const ROUTE: FormRoute = { chatId: CHAT_ID, threadId: THREAD_ID, rootSessionID: ROOT };

function form(id: string, fields: FormField[], extra: Partial<FormInfo> = {}): FormInfo {
  return { id, sessionID: ROOT, title: `表单 ${id}`, fields, ...extra };
}

async function setup(options: { config?: Partial<BotConfig>; telegram?: FakeTelegram; opencode?: FakeOpenCode } = {}) {
  const config = makeConfig(options.config ?? {});
  const telegram = options.telegram ?? new FakeTelegram();
  const opencode = options.opencode ?? new FakeOpenCode();
  const store = await makeLoadedStore();
  const { logger, lines } = makeLogger();
  const controller = new FormController({ config, port: opencode, telegram, store, logger });
  return { config, telegram, opencode, store, logger, lines, controller };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("string options become a single-choice poll and the answer submits the form", async () => {
  const { controller, telegram, opencode, store } = await setup();
  const f = form("form_1", [
    {
      key: "plan",
      type: "string",
      title: "方案",
      options: [
        { value: "a", label: "方案 A", description: "第一个" },
        { value: "b", label: "方案 B" },
      ],
    },
  ]);
  await controller.activate(f, ROUTE);

  assert.equal(telegram.texts.length, 1);
  assert.equal(telegram.texts[0]!.text, "❓ OpenCode 需要你的回答：表单 form_1");
  assert.equal(telegram.texts[0]!.threadId, THREAD_ID);
  assert.equal(telegram.polls.length, 1);
  const poll = telegram.polls[0]!;
  assert.equal(poll.allowsMultipleAnswers, false);
  assert.equal(poll.isAnonymous, false);
  assert.equal(poll.question, "方案");
  assert.deepEqual(poll.options, ["方案 A — 第一个", "方案 B"]);
  assert.equal(controller.activeCount(), 1);

  const record = store.getFormPoll(poll.pollId);
  assert.ok(record);
  assert.equal(record.fieldKey, "plan");
  assert.equal(record.mode, "single");
  assert.equal(record.valueType, "string");
  assert.deepEqual(record.optionValues, ["a", "b"]);
  assert.deepEqual(record.optionLabels, ["方案 A — 第一个", "方案 B"]);

  await controller.handlePollAnswer(poll.pollId, [1], USER_ID);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0], { sessionID: ROOT, formID: "form_1", answer: { plan: "b" } });
  assert.deepEqual(telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.equal(controller.activeCount(), 0);
  assert.equal(store.getFormPoll(poll.pollId), undefined);
  const last = telegram.lastText();
  assert.ok(last);
  assert.equal(last.text, "✅ 已提交回答：表单 form_1\n方案: 方案 B");
});

test("boolean fields become a Yes/No poll with boolean answers", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(form("form_yes", [{ key: "confirm", type: "boolean", title: "确认执行？" }]), ROUTE);
  await controller.activate(form("form_no", [{ key: "confirm", type: "boolean", title: "继续？" }]), ROUTE);

  assert.equal(telegram.polls.length, 1);
  assert.deepEqual(telegram.polls[0]!.options, ["是", "否"]);
  assert.equal(telegram.polls[0]!.allowsMultipleAnswers, false);
  assert.equal(telegram.polls[0]!.question, "确认执行？");

  await controller.handlePollAnswer(telegram.polls[0]!.pollId, [0], USER_ID);
  assert.equal(telegram.polls.length, 2);
  await controller.handlePollAnswer(telegram.polls[1]!.pollId, [1], USER_ID);
  assert.deepEqual(opencode.formReplies, [
    { sessionID: ROOT, formID: "form_yes", answer: { confirm: true } },
    { sessionID: ROOT, formID: "form_no", answer: { confirm: false } },
  ]);
  assert.equal(controller.activeCount(), 0);
});

test("multiselect polls use multi-answer polls, debounce, and submit the latest selection", async () => {
  const { controller, telegram, opencode } = await setup({ config: { multiSelectSubmitDelayMs: 30 } });
  const f = form("form_multi", [
    {
      key: "tags",
      type: "multiselect",
      title: "标签",
      options: [
        { value: "x", label: "X" },
        { value: "y", label: "Y" },
        { value: "z", label: "Z" },
      ],
    },
  ]);
  await controller.activate(f, ROUTE);
  const poll = telegram.polls[0]!;
  assert.equal(poll.allowsMultipleAnswers, true);
  assert.ok(poll.question.includes("标签"));
  assert.ok(poll.question.includes("可多选"));
  assert.ok(poll.question.includes("/done"));

  await controller.handlePollAnswer(poll.pollId, [0, 2], USER_ID);
  assert.equal(opencode.formReplies.length, 0, "must wait for the debounce timer");
  assert.equal(telegram.stoppedPolls.length, 0);
  // A second update replaces the selection and resets the timer.
  await controller.handlePollAnswer(poll.pollId, [0, 1], USER_ID);
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(telegram.stoppedPolls.length, 0);

  await controller.waitForIdle();
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { tags: ["x", "y"] });
  assert.equal(controller.activeCount(), 0);
  assert.deepEqual(telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
});

test("empty multiselect selection clears the pending debounce timer", async () => {
  const { controller, telegram, opencode } = await setup({ config: { multiSelectSubmitDelayMs: 20 } });
  await controller.activate(
    form("form_clear", [
      {
        key: "tags",
        type: "multiselect",
        title: "标签",
        options: [
          { value: "x", label: "X" },
          { value: "y", label: "Y" },
        ],
      },
    ]),
    ROUTE,
  );
  const poll = telegram.polls[0]!;
  await controller.handlePollAnswer(poll.pollId, [0], USER_ID);
  await controller.handlePollAnswer(poll.pollId, [], USER_ID);
  await sleep(60);
  await controller.waitForIdle();
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(controller.activeCount(), 1);
});

test("/done commits multiselect immediately and skips remaining optional fields", async () => {
  const { controller, telegram, opencode } = await setup({ config: { multiSelectSubmitDelayMs: 60_000 } });
  const f = form("form_done", [
    {
      key: "tags",
      type: "multiselect",
      title: "标签",
      options: [
        { value: "x", label: "X" },
        { value: "y", label: "Y" },
      ],
    },
    { key: "note", type: "string", title: "备注", required: false },
  ]);
  await controller.activate(f, ROUTE);
  const poll = telegram.polls[0]!;
  // The optional field stays hidden until the current multiselect is submitted/skipped.
  assert.equal(telegram.textContents().some((text) => text.includes("📝 备注")), false);
  assert.equal(telegram.textContents().some((text) => text.includes("/skip 跳过可选字段")), false);

  await controller.handlePollAnswer(poll.pollId, [1], USER_ID);
  assert.equal(opencode.formReplies.length, 0);
  const handled = await controller.handleCommand(CHAT_ID, THREAD_ID, "done");
  assert.equal(handled, true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { tags: ["y"] });
  assert.equal(controller.activeCount(), 0);
  // The debounce timer was cancelled, so waitForIdle returns immediately.
  const started = Date.now();
  await controller.waitForIdle(1000);
  assert.ok(Date.now() - started < 1000);
});

test("/done refuses to submit while required fields are unanswered", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(form("form_req", [{ key: "title", type: "string", title: "标题" }]), ROUTE);
  const handled = await controller.handleCommand(CHAT_ID, THREAD_ID, "done");
  assert.equal(handled, true);
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(controller.activeCount(), 1);
  assert.ok(telegram.lastText()!.text.includes("还有必填项未完成：标题"));
});

test("/skip skips optional text fields, rejects required ones, and text answers advance the form", async () => {
  const { controller, telegram, opencode } = await setup();
  const f = form("form_text", [
    { key: "comment", type: "string", title: "备注", required: false },
    { key: "title", type: "string", title: "标题" },
  ]);
  await controller.activate(f, ROUTE);
  assert.ok(telegram.lastText()!.text.includes("📝 备注"));
  assert.ok(telegram.lastText()!.text.includes("可选字段：发送 /skip 跳过"));

  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "skip"), true);
  // After skipping the optional field the required field prompt appears.
  assert.ok(telegram.lastText()!.text.includes("📝 标题"));
  assert.equal(opencode.formReplies.length, 0);

  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "skip"), true);
  assert.ok(telegram.lastText()!.text.includes("「标题」是必填项，不能跳过。"));

  const consumed = await controller.handleText(CHAT_ID, THREAD_ID, "  修复登录  ", USER_ID);
  assert.equal(consumed, true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { title: "修复登录" });
  assert.equal(controller.activeCount(), 0);
});

test("custom text answers resolve a poll field and non-custom polls reject free text", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(
    form("form_custom", [
      {
        key: "choice",
        type: "string",
        title: "选择",
        custom: true,
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ]),
    ROUTE,
  );
  const poll = telegram.polls[0]!;
  assert.ok(poll.question.includes("也可直接发送文字自定义回答"));

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "自定义方案", USER_ID), true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { choice: "自定义方案" });
  assert.deepEqual(telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  assert.equal(controller.activeCount(), 0);

  // Without `custom`, free text is not consumed by the form.
  await controller.activate(
    form("form_plain", [
      {
        key: "choice",
        type: "string",
        title: "选择",
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ]),
    ROUTE,
  );
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "随便写", USER_ID), false);
  assert.equal(controller.activeCount(), 1);
});

test("multiselect custom polls combine selected options with custom text", async () => {
  const { controller, telegram, opencode } = await setup({ config: { multiSelectSubmitDelayMs: 60_000 } });
  await controller.activate(
    form("form_multi_custom", [
      {
        key: "tags",
        type: "multiselect",
        title: "标签",
        custom: true,
        options: [
          { value: "x", label: "X" },
          { value: "y", label: "Y" },
        ],
      },
    ]),
    ROUTE,
  );
  const poll = telegram.polls[0]!;
  assert.ok(poll.question.includes("也可直接发送文字补充自定义回答"));
  await controller.handlePollAnswer(poll.pollId, [0], USER_ID);
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "额外标签", USER_ID), true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { tags: ["x", "额外标签"] });
  assert.equal(controller.activeCount(), 0);
  await controller.waitForIdle(1000);
});

test("text fallback fields validate input and map option labels", async () => {
  const { controller, telegram, opencode } = await setup();
  const f = form("form_validate", [
    { key: "count", type: "integer", title: "数量", minimum: 1, maximum: 10 },
    // A single-option multiselect has no poll and falls back to text.
    { key: "env", type: "multiselect", title: "环境", options: [{ value: "dev", label: "开发" }] },
  ]);
  await controller.activate(f, ROUTE);
  assert.equal(telegram.polls.length, 0);
  assert.ok(telegram.lastText()!.text.includes("📝 数量"));
  assert.ok(telegram.lastText()!.text.includes("最小 1，最大 10"));

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "abc", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("请输入有效数字。"));
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "3.5", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("请输入整数。"));
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "99", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("不能大于 10。"));
  assert.equal(opencode.formReplies.length, 0);

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "3", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("📝 环境"));
  assert.ok(telegram.lastText()!.text.includes("多个值请用换行、逗号或顿号分隔。"));

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "不存在的选项", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("无法识别选项「不存在的选项」"));
  assert.equal(opencode.formReplies.length, 0);

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "开发", USER_ID), true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { count: 3, env: ["dev"] });
});

test("string text fields validate formats such as email", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(form("form_email", [{ key: "email", type: "string", title: "邮箱", format: "email" }]), ROUTE);
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "not-an-email", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("请输入有效的邮箱地址。"));
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "dev@example.com", USER_ID), true);
  assert.deepEqual(opencode.formReplies[0]!.answer, { email: "dev@example.com" });
});

test("when conditions reveal dependent fields and drop hidden answers", async () => {
  const { controller, telegram, opencode } = await setup();
  const f = form("form_when", [
    { key: "deploy", type: "boolean", title: "需要部署？" },
    {
      key: "env",
      type: "string",
      title: "环境",
      when: [{ key: "deploy", op: "eq", value: true }],
      options: [
        { value: "staging", label: "Staging" },
        { value: "prod", label: "Prod" },
      ],
    },
    {
      key: "reason",
      type: "string",
      title: "原因",
      when: [{ key: "deploy", op: "eq", value: false }],
      options: [
        { value: "skip", label: "暂不需要" },
        { value: "later", label: "稍后" },
      ],
    },
  ]);
  await controller.activate(f, ROUTE);
  assert.equal(telegram.polls.length, 1, "only the controlling field is visible initially");

  await controller.handlePollAnswer(telegram.polls[0]!.pollId, [0], USER_ID);
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(telegram.polls.length, 2);
  assert.equal(telegram.polls[1]!.question, "环境");

  await controller.handlePollAnswer(telegram.polls[1]!.pollId, [1], USER_ID);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { deploy: true, env: "prod" });
  assert.equal(controller.activeCount(), 0);

  // The other branch.
  await controller.activate(
    form("form_when_false", [
      { key: "deploy", type: "boolean", title: "需要部署？" },
      {
        key: "reason",
        type: "string",
        title: "原因",
        when: [{ key: "deploy", op: "eq", value: false }],
        options: [
          { value: "skip", label: "暂不需要" },
          { value: "later", label: "稍后" },
        ],
      },
    ]),
    ROUTE,
  );
  const deployPoll = telegram.polls[2]!;
  await controller.handlePollAnswer(deployPoll.pollId, [1], USER_ID);
  const reasonPoll = telegram.polls[3]!;
  assert.equal(reasonPoll.question, "原因");
  await controller.handlePollAnswer(reasonPoll.pollId, [0], USER_ID);
  assert.deepEqual(opencode.formReplies[1]!.answer, { deploy: false, reason: "skip" });
});

test("poll send failure falls back to a text prompt", async () => {
  const telegram = new FakeTelegram({ failSendPoll: new Error("poll rejected") });
  const { controller, opencode } = await setup({ telegram });
  await controller.activate(
    form("form_fallback", [
      {
        key: "plan",
        type: "string",
        title: "方案",
        options: [
          { value: "a", label: "方案 A" },
          { value: "b", label: "方案 B" },
        ],
      },
    ]),
    ROUTE,
  );
  assert.equal(telegram.polls.length, 0);
  const contents = telegram.textContents();
  assert.ok(contents.some((text) => text.includes("⚠️ 无法发送投票「方案」，已改为文字回答。")));
  const prompt = contents.find((text) => text.startsWith("📝 方案"));
  assert.ok(prompt);
  assert.ok(prompt.includes("可选值：方案 A、方案 B"));

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "没有这个", USER_ID), true);
  assert.ok(telegram.lastText()!.text.includes("请从以下选项中选择：方案 A、方案 B"));
  assert.equal(opencode.formReplies.length, 0);

  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "方案 B", USER_ID), true);
  assert.deepEqual(opencode.formReplies[0]!.answer, { plan: "b" });
  assert.equal(controller.activeCount(), 0);
});

test("activation restores saved progress and existing polls (restart/hydration)", async () => {
  const opencode = new FakeOpenCode();
  const telegram = new FakeTelegram();
  const config = makeConfig();
  const store = await makeLoadedStore();
  const { logger } = makeLogger();
  const first = new FormController({ config, port: opencode, telegram, store, logger });

  const f = form("form_restore", [
    {
      key: "first",
      type: "string",
      title: "第一项",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
    },
    { key: "second", type: "string", title: "第二项" },
  ]);
  await first.activate(f, ROUTE);
  assert.equal(telegram.polls.length, 1);
  await first.handlePollAnswer(telegram.polls[0]!.pollId, [0], USER_ID);
  // First answer is saved; the second text field is now awaited.
  const progress = store.getFormProgress("form_restore");
  assert.ok(progress);
  assert.deepEqual(progress.answers, { first: "a" });

  // Simulate a restart with a fresh controller sharing the same storage.
  const textsBefore = telegram.texts.length;
  const second = new FormController({ config, port: opencode, telegram, store, logger });
  await second.activate(f, ROUTE);
  assert.equal(telegram.texts.length, textsBefore + 1, "no intro, only the prompt for the remaining field");
  assert.ok(telegram.lastText()!.text.includes("📝 第二项"));
  assert.equal(second.activeCount(), 1);

  assert.equal(await second.handleText(CHAT_ID, THREAD_ID, "完成", USER_ID), true);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { first: "a", second: "完成" });
});

test("hydrateSession restores unanswered polls, settles vanished forms and cleans orphans", async () => {
  const opencode = new FakeOpenCode();
  const telegram = new FakeTelegram();
  const config = makeConfig();
  const store = await makeLoadedStore();
  const { logger } = makeLogger();

  const live = form("form_live", [
    {
      key: "plan",
      type: "string",
      title: "方案",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
    },
  ]);
  const gone = form("form_gone", [{ key: "ok", type: "boolean", title: "继续？" }]);

  const first = new FormController({ config, port: opencode, telegram, store, logger });
  await first.activate(live, ROUTE);
  await first.activate(gone, ROUTE);
  assert.equal(telegram.polls.length, 1);
  const livePoll = telegram.polls[0]!;

  // Same controller: `form_gone` vanished on the server and is settled with a notice.
  const textsBefore = telegram.texts.length;
  await first.hydrateSession(ROOT, [live], ROUTE);
  assert.equal(first.activeCount(), 1);
  assert.equal(first.hasActiveForm("form_live"), true);
  assert.equal(first.hasActiveForm("form_gone"), false);
  assert.equal(telegram.stoppedPolls.some((item) => item.messageId === livePoll.messageId), false);
  assert.ok(telegram.texts.slice(textsBefore).some((item) => item.text === "ℹ️ 表单已结束：表单 form_gone"));

  // An orphaned poll record (no active form, no server form) is cleaned up too.
  await store.saveFormPoll({
    pollId: "poll_orphan",
    chatId: CHAT_ID,
    threadId: THREAD_ID,
    messageId: 4242,
    formID: "form_orphan",
    sessionID: ROOT,
    rootSessionID: ROOT,
    fieldKey: "x",
    mode: "single",
    valueType: "string",
    optionValues: ["a", "b"],
    optionLabels: ["A", "B"],
    createdAt: 1,
  });

  // New controller (restart): only `form_live` still exists on the server.
  const second = new FormController({ config, port: opencode, telegram, store, logger });
  const textsBeforeSecond = telegram.texts.length;
  await second.hydrateSession(ROOT, [live], ROUTE);
  assert.equal(second.activeCount(), 1);
  assert.equal(second.hasActiveForm("form_live"), true);
  assert.equal(second.hasActiveForm("form_gone"), false);
  // Orphan poll was stopped and removed; no new poll or intro was sent for the restored live form.
  assert.ok(telegram.stoppedPolls.some((item) => item.messageId === 4242));
  assert.equal(store.getFormPoll("poll_orphan"), undefined);
  assert.equal(telegram.polls.length, 1);
  assert.ok(!telegram.texts.slice(textsBeforeSecond).some((item) => item.text.startsWith("❓")));
  assert.ok(!telegram.texts.slice(textsBeforeSecond).some((item) => item.text.startsWith("ℹ️ 表单已结束")));

  await second.handlePollAnswer(livePoll.pollId, [1], USER_ID);
  assert.equal(opencode.formReplies.length, 1);
  assert.deepEqual(opencode.formReplies[0]!.answer, { plan: "b" });
  assert.equal(second.activeCount(), 0);
});

test("settleFormsOutsideSessions settles only forms whose sessions are not active", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(form("form_keep", [{ key: "a", type: "string", title: "A" }]), ROUTE);
  await controller.activate(
    form("form_drop", [{ key: "b", type: "string", title: "B" }], { sessionID: "ses_other" }),
    { chatId: CHAT_ID, threadId: 99, rootSessionID: "ses_other" },
  );
  await controller.settleFormsOutsideSessions(new Set([ROOT]));
  assert.equal(controller.hasActiveForm("form_keep"), true);
  assert.equal(controller.hasActiveForm("form_drop"), false);
  assert.ok(telegram.textContents().includes("ℹ️ 表单已结束：表单 form_drop"));
  assert.equal(opencode.formCancels.length, 0, "settling without reply must not cancel on the server");
});

test("submit failure resets answers once and blocks until /cancel on the second failure", async () => {
  const opencode = new FakeOpenCode({ failReplyForm: new Error("network down") });
  const { controller, telegram } = await setup({ opencode });
  const f = form("form_fail", [
    {
      key: "plan",
      type: "string",
      title: "方案",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
    },
  ]);
  await controller.activate(f, ROUTE);
  assert.equal(telegram.polls.length, 1);
  await controller.handlePollAnswer(telegram.polls[0]!.pollId, [0], USER_ID);

  // First failure: answers reset, a fresh poll is sent, and a warning explains the retry.
  assert.ok(telegram.lastText()!.text.startsWith("⚠️ 提交回答失败："));
  assert.ok(telegram.lastText()!.text.includes("network down"));
  assert.ok(telegram.lastText()!.text.includes("请重新回答。"));
  assert.equal(controller.activeCount(), 1);
  assert.equal(telegram.polls.length, 2);
  assert.deepEqual(telegram.stoppedPolls.map((item) => item.messageId), [telegram.polls[0]!.messageId]);

  // Second failure: blocked, no new poll.
  await controller.handlePollAnswer(telegram.polls[1]!.pollId, [1], USER_ID);
  assert.ok(
    telegram.lastText()!.text.includes("请发送 /cancel 取消表单，或在 OpenCode 中处理。"),
  );
  assert.equal(controller.activeCount(), 1);
  assert.equal(telegram.polls.length, 2);

  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "cancel"), true);
  assert.equal(opencode.formCancels.length, 1);
  assert.equal(opencode.formCancels[0]!.formID, "form_fail");
  assert.equal(controller.activeCount(), 0);
  assert.ok(telegram.lastText()!.text.includes("🚫 已取消表单：表单 form_fail"));
});

test("form.replied and form.cancelled events settle active forms idempotently", async () => {
  const { controller, telegram, opencode } = await setup();
  await controller.activate(
    form("form_event_replied", [
      {
        key: "plan",
        type: "string",
        title: "方案",
        options: [
          { value: "a", label: "方案 A" },
          { value: "b", label: "方案 B" },
        ],
      },
    ]),
    ROUTE,
  );
  const poll = telegram.polls[0]!;

  // Wrong session is ignored.
  await controller.handleFormReplied("ses_other", "form_event_replied", { plan: "a" });
  assert.equal(controller.activeCount(), 1);

  await controller.handleFormReplied(ROOT, "form_event_replied", { plan: "a" });
  assert.equal(controller.activeCount(), 0);
  assert.deepEqual(telegram.stoppedPolls, [{ chatId: CHAT_ID, messageId: poll.messageId }]);
  const replied = telegram.lastText()!.text;
  assert.ok(replied.startsWith("✅ 表单已由其他端回答：表单 form_event_replied\n"));
  assert.ok(replied.includes("方案: 方案 A"));
  const textCount = telegram.texts.length;
  await controller.handleFormReplied(ROOT, "form_event_replied", { plan: "a" });
  await controller.handleFormCancelled(ROOT, "form_event_replied");
  assert.equal(telegram.texts.length, textCount, "duplicate events are no-ops");
  assert.equal(opencode.formReplies.length, 0);

  await controller.activate(form("form_event_cancelled", [{ key: "x", type: "string", title: "X" }]), ROUTE);
  await controller.handleFormCancelled(ROOT, "form_event_cancelled");
  assert.equal(controller.activeCount(), 0);
  assert.ok(telegram.lastText()!.text.includes("🚫 表单已取消：表单 form_event_cancelled"));
  const countAfterCancel = telegram.texts.length;
  await controller.handleFormCancelled(ROOT, "form_event_cancelled");
  assert.equal(telegram.texts.length, countAfterCancel);
});

test("whitelist checks guard poll answers and text answers", async () => {
  const { controller, telegram, opencode } = await setup({ config: { allowedChatIds: new Set([-1009999999]) } });
  await controller.activate(
    form("form_acl", [
      {
        key: "plan",
        type: "string",
        title: "方案",
        custom: true,
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ]),
    ROUTE,
  );
  const poll = telegram.polls[0]!;

  // Disallowed chat: poll answers are ignored even for an allowed user.
  await controller.handlePollAnswer(poll.pollId, [0], USER_ID);
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(controller.activeCount(), 1);

  // Disallowed user: ignored (undefined user id too).
  await controller.handlePollAnswer(poll.pollId, [0], 777);
  await controller.handlePollAnswer(poll.pollId, [0], undefined);
  assert.equal(opencode.formReplies.length, 0);
  assert.equal(controller.activeCount(), 1);

  // Text answers from disallowed users are not consumed.
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "hi", 777), false);
  assert.equal(await controller.handleText(CHAT_ID, THREAD_ID, "hi", undefined), false);
  assert.equal(controller.activeCount(), 1);
});

test("cancelActiveFormsForSession and forgetSession clean up forms and polls", async () => {
  const { controller, telegram, opencode, store } = await setup();
  await controller.activate(
    form("form_cancel_a", [
      {
        key: "plan",
        type: "string",
        title: "方案",
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ]),
    ROUTE,
  );
  await controller.activate(
    form("form_cancel_b", [
      {
        key: "x",
        type: "string",
        title: "X",
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ], { sessionID: "ses_other" }),
    { chatId: CHAT_ID, threadId: 99, rootSessionID: "ses_other" },
  );
  const pollA = telegram.polls[0]!;
  const pollB = telegram.polls[1]!;

  await controller.cancelActiveFormsForSession(ROOT, "steer");
  assert.equal(controller.hasActiveForm("form_cancel_a"), false);
  assert.equal(controller.hasActiveForm("form_cancel_b"), true);
  assert.equal(opencode.formCancels.length, 1);
  assert.equal(opencode.formCancels[0]!.formID, "form_cancel_a");
  assert.equal(opencode.formCancels[0]!.message, "steer");
  assert.ok(telegram.stoppedPolls.some((item) => item.messageId === pollA.messageId));
  assert.ok(telegram.textContents().includes("🚫 已取消表单：表单 form_cancel_a"));

  // forgetSession settles in-memory forms without calling OpenCode and removes persisted state.
  await store.saveFormProgress({ formID: "form_cancel_b", sessionID: "ses_other", answers: { x: "1" }, skipped: [], updatedAt: 1 });
  await controller.forgetSession("ses_other");
  assert.equal(controller.hasActiveForm("form_cancel_b"), false);
  assert.equal(opencode.formCancels.length, 1, "forgetSession must not call cancelForm");
  assert.ok(telegram.stoppedPolls.some((item) => item.messageId === pollB.messageId));
  assert.equal(store.getFormProgress("form_cancel_b"), undefined);
  assert.equal(store.listFormPollsBySession("ses_other").length, 0);
  assert.equal(controller.activeCount(), 0);
});

test("handleCommand returns false when no form is waiting in the thread", async () => {
  const { controller } = await setup();
  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "skip"), false);
  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "done"), false);
  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "cancel"), false);
  await controller.activate(form("form_cmd", [{ key: "x", type: "string", title: "X" }]), ROUTE);
  assert.equal(await controller.handleCommand(CHAT_ID, THREAD_ID, "unknown"), false);
  assert.equal(await controller.handleCommand(CHAT_ID, 999, "skip"), false);
});
