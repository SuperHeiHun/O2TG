import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildTopicName,
  chunkText,
  chunkTextByBytes,
  createExecutionStats,
  dirnameOf,
  extractEditPaths,
  extractPatchPaths,
  extractReadPaths,
  formatAnswerSummary,
  formatChildText,
  formatCompletion,
  formatDuration,
  formatEditResult,
  formatFailure,
  formatInterrupted,
  formatPollOptionTexts,
  formatPollQuestion,
  formatShellEnded,
  formatShellStarted,
  formatStatsLines,
  formatToolBatch,
  formatUserMessage,
  hasActivity,
  normalizeInline,
  normalizePath,
  recordEdit,
  recordRead,
  shortSessionID,
  TELEGRAM_RICH_MESSAGE_LIMIT,
  truncateText,
} from "../src/format.ts";

test("truncateText respects length and surrogate pairs", () => {
  assert.equal(truncateText("hello", 10), "hello");
  assert.equal(truncateText("hello world", 8), "hello w…");
  assert.equal(truncateText("abcdef", 0), "");
  const emoji = "a😀😀😀";
  const cut = truncateText(emoji, 4);
  assert.ok(cut.length <= 4);
  assert.ok(!/[\uD800-\uDBFF]$/.test(cut));
});

test("chunkText splits long text into Telegram-safe chunks that round-trip", () => {
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText("short"), ["short"]);
  const line = "这是一行比较长的中文文本，用来测试分块逻辑。\n";
  const text = line.repeat(40);
  const chunks = chunkText(text, 100);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 100);
  assert.equal(chunks.join(""), text);
  const crlf = chunkText("a\r\nb");
  assert.deepEqual(crlf, ["a\nb"]);
  const noSpaces = "x".repeat(250);
  assert.equal(chunkText(noSpaces, 100).join(""), noSpaces);
});

test("topic name helpers normalize and truncate", () => {
  assert.equal(normalizeInline("  a\n\tb   c  "), "a b c");
  assert.equal(buildTopicName("My Session", "ses_1234567890"), "My Session");
  assert.equal(buildTopicName("   ", "ses_abcdef123456"), "OpenCode 会话 123456");
  assert.equal(shortSessionID("ses_abcdef123456"), "123456");
  assert.equal(buildTopicName("x".repeat(300), "ses_1", 128).length, 128);
  assert.equal(buildTopicName("x".repeat(300), "ses_1", 500).length, 128);
  assert.equal(buildTopicName("abcdef", "ses_1", 4), "abc…");
});

test("duration formatting", () => {
  assert.equal(formatDuration(undefined), undefined);
  assert.equal(formatDuration(-1), undefined);
  assert.equal(formatDuration(450), "450ms");
  assert.equal(formatDuration(1500), "1.5s");
  assert.equal(formatDuration(65_000), "1m05s");
});

test("path helpers normalize paths and extract read/edit targets", () => {
  assert.equal(normalizePath("./src/index.ts"), "src/index.ts");
  assert.equal(normalizePath("'C:\\repo\\a.ts'"), "C:/repo/a.ts");
  assert.equal(normalizePath("file:///C:/repo/a%20b.ts"), "C:/repo/a b.ts");
  assert.equal(dirnameOf("src/components/App.tsx"), "src/components");
  assert.equal(dirnameOf("index.ts"), ".");

  assert.deepEqual(extractReadPaths({ path: "./README.md" }), ["README.md"]);
  assert.deepEqual(extractReadPaths({ filePath: "src/a.ts" }), ["src/a.ts"]);
  assert.deepEqual(extractReadPaths({ files: [{ path: "a.ts" }, "b.ts"] }), ["a.ts", "b.ts"]);
  assert.deepEqual(extractReadPaths(undefined), []);

  assert.deepEqual(extractEditPaths("edit", { filePath: "./src/a.ts" }), ["src/a.ts"]);
  assert.deepEqual(extractEditPaths("write", { path: "docs/x.md" }), ["docs/x.md"]);
  const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: src/b.ts\n+new\n*** End Patch";
  assert.deepEqual(extractEditPaths("apply_patch", { patchText: patch }), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(extractPatchPaths("--- a/one.ts\n+++ b/one.ts\n@@\n--- /dev/null\n+++ b/two.ts"), ["one.ts", "two.ts"]);
  assert.deepEqual(extractEditPaths("edit", { filePath: "a.ts" }, { files: ["meta.ts"] }), ["a.ts"]);
  assert.deepEqual(extractEditPaths("edit", {}, { files: ["meta.ts"] }), ["meta.ts"]);
});

test("tool batch formatting summarizes reads, edits and failures", () => {
  const batch = [
    { kind: "read" as const, paths: ["src/a.ts"] },
    { kind: "read" as const, paths: ["src/a.ts"] },
    { kind: "read" as const, paths: ["src/b.ts"], label: "explore" },
    { kind: "edit" as const, tool: "edit", paths: ["src/a.ts", "src/c.ts"] },
    { kind: "edit" as const, tool: "write", paths: ["docs/new.md"], label: "explore" },
    { kind: "failure" as const, tool: "read", paths: ["missing.ts"], message: "ENOENT\nno such file" },
  ];
  const text = formatToolBatch(batch);
  assert.ok(text);
  assert.match(text, /🔧 工具活动/);
  assert.match(text, /📖 读取: src\/a\.ts ×2\n📖 读取: \[explore\] src\/b\.ts/);
  assert.match(text, /✏️ 编辑 2 次 · 3 个文件\n✏️ 编辑: src\/a\.ts \(edit\)\n✏️ 编辑: src\/c\.ts \(edit\)\n✏️ 编辑: \[explore\] docs\/new\.md \(write\)/);
  assert.match(text, /⚠️ 工具失败: read missing\.ts — ENOENT no such file/);
  assert.equal(formatToolBatch([]), undefined);
  assert.equal(formatToolBatch([{ kind: "failure", tool: "read", paths: [], message: "boom" }])?.includes("boom"), true);
  assert.equal(
    formatToolBatch([{ kind: "edit", tool: "edit", paths: [] }]),
    "🔧 工具活动\n✏️ 编辑 1 次: edit",
  );
});

test("execution stats and summaries report edits, directories and reads", () => {
  const stats = createExecutionStats(1000);
  assert.equal(hasActivity(stats), false);
  recordRead(stats, ["src/a.ts", "src/lib/b.ts"]);
  recordRead(stats, ["src/a.ts"]);
  recordEdit(stats, ["src/a.ts"]);
  recordEdit(stats, ["src/a.ts", "docs/readme.md"]);
  recordEdit(stats, []);
  assert.equal(hasActivity(stats), true);
  assert.equal(stats.editCalls, 3);
  assert.equal(stats.readCalls, 2);
  assert.equal(stats.editedFiles.size, 2);

  const lines = formatStatsLines(stats);
  assert.equal(lines[0], "✏️ 编辑 3 次 · 2 个文件");
  assert.equal(lines[1], "📁 修改目录: docs, src");
  assert.match(lines[2]!, /📖 读取 2 次 · 2 个文件: src\/a\.ts\nsrc\/lib\/b\.ts/);

  const completion = formatCompletion(stats, 2500);
  assert.match(completion, /^✅ 完成 · 2\.5s\n/);
  assert.match(formatCompletion(stats, undefined, "explore"), /^✅ 完成 · 子代理 explore/);
  const failure = formatFailure(stats, { type: "APIError", message: "boom", status: 500 }, "explore");
  assert.match(failure, /^❌ 执行失败 · 子代理 explore/);
  assert.match(failure, /类型: APIError/);
  assert.match(failure, /HTTP 500/);
  assert.match(failure, /boom/);
  const interrupted = formatInterrupted(stats, "user");
  assert.match(interrupted, /^⏹ 已停止（user）/);
  assert.equal(hasActivity(createExecutionStats()), false);
});

test("poll question and option formatting obey Telegram limits", () => {
  const q = formatPollQuestion("Choose one", "Details here", true);
  assert.equal(q, "Choose one\nDetails here\n（也可直接发送文字自定义回答）");
  const long = formatPollQuestion("t".repeat(500), "d".repeat(500), false);
  assert.ok(long.length <= 300);
  assert.equal(formatPollQuestion(undefined, undefined, false), "请选择");
  assert.equal(formatPollQuestion("Same", "Same", false), "Same");
  const opts = formatPollOptionTexts([
    { label: "Alpha", value: "a", description: "first" },
    { label: "Alpha", value: "b", description: "first" },
    { label: "x".repeat(200), value: "c" },
  ]);
  assert.equal(opts[0], "Alpha — first");
  assert.equal(opts[1], "Alpha — first (2)");
  assert.ok(opts[2]!.length <= 100);
});

test("answer summary and message prefixes", () => {
  const summary = formatAnswerSummary(
    { choice: "a", multi: ["x", "y"], agree: true, count: 3 },
    [{ key: "choice", title: "Choice" }, { key: "multi", title: "Multi" }, { key: "agree", title: "Agree" }],
  );
  assert.equal(summary, "Choice: a\nMulti: x、y\nAgree: 是\ncount: 3");
  assert.equal(formatAnswerSummary({}), "（空）");
  assert.equal(formatUserMessage("hi"), "👤 用户\nhi");
  assert.equal(formatChildText("explore", "hello"), "🤖 子代理（explore）\nhello");
  assert.equal(formatChildText(undefined, "hello"), "🤖 子代理（subagent）\nhello");
});

test("chunkTextByBytes splits on UTF-8 byte limits and round-trips", () => {
  assert.deepEqual(chunkTextByBytes(""), []);
  assert.deepEqual(chunkTextByBytes("short"), ["short"]);
  assert.deepEqual(chunkTextByBytes("a\r\nb"), ["a\nb"]);
  // 3-byte Chinese characters: a 12-byte limit fits exactly 4 characters per chunk.
  const chinese = "中".repeat(10);
  const chunks = chunkTextByBytes(chinese, 12);
  assert.equal(chunks.join(""), chinese);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 12));
  assert.equal(chunks.length, 3);
  // Prefers newline boundaries when they do not waste more than half the chunk.
  const lines = "line-one\nline-two\nline-three\n";
  const lineChunks = chunkTextByBytes(lines, 20);
  assert.ok(lineChunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 20));
  assert.equal(lineChunks.join(""), lines);
  assert.equal(lineChunks[0], "line-one\nline-two\n");
  // Never splits a surrogate pair (4-byte emoji).
  const emoji = "😀".repeat(5);
  const emojiChunks = chunkTextByBytes(emoji, 9);
  assert.equal(emojiChunks.join(""), emoji);
  assert.ok(emojiChunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 9));
  assert.ok(emojiChunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk)));
  assert.equal(emojiChunks.length, 3);
  // Default limit is 32768 bytes.
  const big = "a".repeat(TELEGRAM_RICH_MESSAGE_LIMIT + 1);
  const bigChunks = chunkTextByBytes(big);
  assert.equal(bigChunks.length, 2);
  assert.equal(bigChunks.join(""), big);
});

test("shell notification formatting", () => {
  const shell = {
    id: "sh_1",
    status: "running",
    command: "npm test",
    cwd: "E:\\proj",
    shell: "powershell",
    file: "sh_1.log",
    time: { started: 1000 },
  };
  const started = formatShellStarted(shell);
  assert.ok(started);
  assert.match(started!, /^🐚 Shell 开始 · sh_1/);
  assert.ok(started!.includes("命令: npm test"));
  assert.ok(started!.includes("目录: E:\\proj"));
  assert.equal(formatShellStarted({}), undefined);
  assert.equal(formatShellStarted(shell, "explore"), "🐚 Shell 开始 · sh_1 · 子代理 explore\n命令: npm test\n目录: E:\\proj");

  const ended = formatShellEnded(
    { ...shell, status: "exited", exit: 0, time: { started: 1000, completed: 3500 } },
    { output: "all green\n", cursor: 10, size: 10, truncated: false },
  );
  assert.ok(ended);
  assert.ok(ended!.startsWith("🐚 Shell 结束 · 已完成 · 2.5s"));
  assert.ok(ended!.includes("输出:\nall green"));
  const failed = formatShellEnded(
    { ...shell, status: "exited", exit: 2, time: { started: 1000, completed: 2000 } },
    { output: "boom", truncated: true },
    "build",
  );
  assert.ok(failed);
  assert.ok(failed!.includes("子代理 build"));
  assert.ok(failed!.includes("已退出"));
  assert.ok(failed!.includes("退出码 2"));
  assert.ok(failed!.includes("…（输出已截断）"));
  const empty = formatShellEnded({ ...shell, status: "timeout", time: { started: 0, completed: 1000 } }, undefined);
  assert.ok(empty);
  assert.ok(empty!.includes("已超时"));
  assert.ok(empty!.includes("输出: （无输出）"));
  const huge = formatShellEnded({ ...shell, status: "killed", signal: "SIGKILL" }, { output: "x".repeat(5000) });
  assert.ok(huge);
  assert.ok(huge!.includes("信号 SIGKILL"));
  assert.ok(huge!.length < 2800);
});

test("edit result formatting lists restored files and the prompt", () => {
  const text = formatEditResult("请修复登录 bug", {
    messageID: "m1",
    files: [{ file: "src/a.ts" }, { path: "src/b.ts" }, { file: "src/a.ts" }],
  });
  assert.ok(text.startsWith("↩️ 已打断当前执行并回退到上一条用户消息"));
  assert.ok(text.includes("已恢复 2 个文件: src/a.ts, src/b.ts"));
  assert.ok(text.includes("已恢复提示词:\n请修复登录 bug"));
  assert.ok(text.includes("可直接编辑后重新发送"));
  const noPrompt = formatEditResult("   ");
  assert.ok(noPrompt.includes("已恢复提示词: （未记录）"));
  assert.ok(!noPrompt.includes("已恢复 0 个文件"));
});
