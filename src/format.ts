import { t } from "./i18n.ts";
import path from "node:path";
import type { RevertInfo, ShellInfo, ShellOutputInfo } from "./types.ts";

export const TELEGRAM_MESSAGE_LIMIT = 4096;
export const TELEGRAM_RICH_MESSAGE_LIMIT = 32768;
export const TELEGRAM_POLL_QUESTION_LIMIT = 300;
export const TELEGRAM_POLL_OPTION_LIMIT = 100;
export const TELEGRAM_TOPIC_NAME_LIMIT = 128;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Truncate to at most `max` UTF-16 code units without splitting a surrogate pair. */
export function truncateText(text: string, max: number, suffix = "…"): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const safeSuffix = suffix.length > max ? suffix.slice(0, max) : suffix;
  let room = max - safeSuffix.length;
  if (room <= 0) return safeSuffix;
  let out = text.slice(0, room);
  if (out.length > 0 && isHighSurrogate(out.charCodeAt(out.length - 1))) out = out.slice(0, -1);
  return out + safeSuffix;
}

/** Collapse whitespace so a title fits on one line. */
export function normalizeInline(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

export function shortSessionID(sessionID: string): string {
  const clean = sessionID.replace(/^ses_/, "");
  return clean.length > 6 ? clean.slice(-6) : clean || "unknown";
}

export function buildTopicName(title: string | undefined, sessionID: string, maxLength = TELEGRAM_TOPIC_NAME_LIMIT): string {
  const limit = Math.max(1, Math.min(TELEGRAM_TOPIC_NAME_LIMIT, maxLength));
  const clean = title ? normalizeInline(title) : "";
  const name = clean || t("topic.default", shortSessionID(sessionID));
  return truncateText(name, limit);
}

/**
 * Split plain text into Telegram-safe chunks. Joining the returned chunks
 * restores the original text (with CRLF normalized to LF).
 */
export function chunkText(text: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const size = Math.max(1, limit);
  if (normalized.length <= size) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > size) {
    let cut = size;
    if (isHighSurrogate(remaining.charCodeAt(cut - 1))) cut -= 1;
    if (cut <= 0) cut = size;
    const minimum = Math.floor(size * 0.5);
    const newline = remaining.lastIndexOf("\n", cut - 1);
    if (newline >= minimum) {
      cut = newline + 1;
    } else {
      const space = remaining.lastIndexOf(" ", cut - 1);
      if (space >= minimum) cut = space + 1;
    }
    if (cut <= 0) cut = size;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function utf8Length(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Split Markdown into chunks whose UTF-8 byte length fits Telegram's Rich
 * Message limit. Prefers newline/space boundaries and never splits a surrogate
 * pair. Joining the returned chunks restores the original text (CRLF -> LF).
 */
export function chunkTextByBytes(text: string, limitBytes = TELEGRAM_RICH_MESSAGE_LIMIT): string[] {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const limit = Math.max(4, limitBytes);
  if (Buffer.byteLength(normalized, "utf8") <= limit) return [normalized];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let bytes = 0;
    let end = start;
    while (end < normalized.length) {
      const codePoint = normalized.codePointAt(end)!;
      const size = utf8Length(codePoint);
      if (bytes + size > limit) break;
      bytes += size;
      end += codePoint > 0xffff ? 2 : 1;
    }
    if (end === start) end = Math.min(normalized.length, start + 1);
    if (end < normalized.length) {
      const minimum = start + Math.floor((end - start) * 0.5);
      const newline = normalized.lastIndexOf("\n", end - 1);
      if (newline >= minimum) {
        end = newline + 1;
      } else {
        const space = normalized.lastIndexOf(" ", end - 1);
        if (space >= minimum) end = space + 1;
      }
    }
    chunks.push(normalized.slice(start, end));
    start = end;
  }
  return chunks;
}

export function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

export function normalizePath(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  let p = input.trim().replace(/^['"`]|['"`]$/g, "").replace(/\\/g, "/");
  if (!p) return undefined;
  if (p.startsWith("file://")) {
    try {
      p = decodeURIComponent(new URL(p).pathname);
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    } catch {
      // Keep the raw path.
    }
  }
  while (p.startsWith("./")) p = p.slice(2);
  return p || undefined;
}

function addPath(target: string[], value: unknown): void {
  const normalized = normalizePath(value);
  if (normalized && !target.includes(normalized)) target.push(normalized);
}

function addPathsFromUnknown(target: string[], value: unknown): void {
  if (typeof value === "string") {
    addPath(target, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) addPathsFromUnknown(target, item);
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["path", "filePath", "file_path", "filename", "file"]) {
      if (typeof obj[key] === "string") {
        addPath(target, obj[key]);
        return;
      }
    }
  }
}

/** Extract changed file paths from `*** Begin Patch` / unified diff text. */
export function extractPatchPaths(text: string): string[] {
  const paths: string[] = [];
  const patterns = [
    /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gm,
    /^\+\+\+ (?:b\/)?(.+?)\s*$/gm,
    /^--- (?:a\/)?(.+?)\s*$/gm,
    /^diff --git a\/(.+?) b\/(.+?)\s*$/gm,
  ];
  for (const match of text.matchAll(patterns[0]!)) addPath(paths, match[1]);
  for (const match of text.matchAll(patterns[1]!)) if (match[1] !== "/dev/null") addPath(paths, match[1]);
  for (const match of text.matchAll(patterns[2]!)) if (match[1] !== "/dev/null") addPath(paths, match[1]);
  for (const match of text.matchAll(patterns[3]!)) {
    addPath(paths, match[1]);
    addPath(paths, match[2]);
  }
  return paths;
}

function getStringField(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof input[key] === "string") return input[key] as string;
  }
  return undefined;
}

/** Paths read by a `read` tool call. */
export function extractReadPaths(input: Record<string, unknown> | undefined): string[] {
  const paths: string[] = [];
  if (!input) return paths;
  addPathsFromUnknown(paths, input.path ?? input.filePath ?? input.file_path ?? input.file);
  if (paths.length === 0) addPathsFromUnknown(paths, input.files ?? input.paths);
  return paths;
}

/** Paths changed by an edit/write/patch tool call. */
export function extractEditPaths(
  toolName: string,
  input: Record<string, unknown> | undefined,
  metadata?: Record<string, unknown>,
): string[] {
  const tool = toolName.toLowerCase();
  const paths: string[] = [];
  const source = input ?? {};
  addPathsFromUnknown(paths, source.path ?? source.filePath ?? source.file_path ?? source.filename ?? source.file);
  addPathsFromUnknown(paths, source.files ?? source.paths);

  if (tool === "patch" || tool === "apply_patch" || paths.length === 0) {
    for (const key of ["patchText", "patch", "input", "diff", "patch_text"]) {
      const text = source[key];
      if (typeof text === "string" && text) for (const p of extractPatchPaths(text)) addPath(paths, p);
    }
  }
  if (paths.length === 0 && metadata) {
    addPathsFromUnknown(paths, metadata.files ?? metadata.paths ?? metadata.path ?? metadata.filePath);
  }
  return paths;
}

export function dirnameOf(filePath: string): string {
  const dir = path.posix.dirname(filePath);
  return dir === "." || dir === "" ? "." : dir;
}

// ---------------------------------------------------------------------------
// Tool activity batches and execution summaries
// ---------------------------------------------------------------------------

export type ToolBatchEntry =
  | { kind: "read"; paths: string[]; label?: string }
  | { kind: "edit"; tool: string; paths: string[]; label?: string }
  | { kind: "failure"; tool: string; paths: string[]; message: string; label?: string };

export interface ExecutionStats {
  startedAt?: number;
  firstTokenMs?: number;
  firstTokenUpperBound?: boolean;
  reasoningReported?: boolean;
  editCalls: number;
  editedFiles: Map<string, number>;
  readCalls: number;
  readFiles: Map<string, number>;
  outputTokens: number;
  reasoningTokens: number;
  modelCalls: number;
  timedCalls: number;
  modelMs: number;
  toolCalls: number;
}

export function createExecutionStats(startedAt?: number): ExecutionStats {
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    editCalls: 0,
    editedFiles: new Map(),
    readCalls: 0,
    readFiles: new Map(),
    outputTokens: 0,
    reasoningTokens: 0,
    modelCalls: 0,
    timedCalls: 0,
    modelMs: 0,
    toolCalls: 0,
  };
}

export function recordRead(stats: ExecutionStats, paths: string[]): void {
  if (paths.length === 0) return;
  stats.readCalls += 1;
  for (const p of paths) stats.readFiles.set(p, (stats.readFiles.get(p) ?? 0) + 1);
}

export function recordEdit(stats: ExecutionStats, paths: string[]): void {
  stats.editCalls += 1;
  for (const p of paths) stats.editedFiles.set(p, (stats.editedFiles.get(p) ?? 0) + 1);
}

export function hasActivity(stats: ExecutionStats): boolean {
  return stats.editCalls > 0 || stats.readCalls > 0 || stats.toolCalls > 0;
}

function withLabel(text: string, label: string | undefined): string {
  return label ? `[${label}] ${text}` : text;
}

function formatList(items: string[], max: number): string {
  if (items.length <= max) return items.join(", ");
  return t("list.total", items.slice(0, max).join(", "), items.length);
}

export function formatToolBatch(entries: ReadonlyArray<ToolBatchEntry>): string | undefined {
  if (entries.length === 0) return undefined;
  const lines: string[] = [t("tools.activity")];

  const readCounts = new Map<string, { display: string; count: number }>();
  for (const entry of entries) {
    if (entry.kind !== "read") continue;
    const paths = entry.paths.length > 0 ? entry.paths : [];
    if (paths.length === 0) continue;
    for (const p of paths) {
      const display = withLabel(p, entry.label);
      const key = `${entry.label ?? ""}\u0000${p}`;
      const existing = readCounts.get(key);
      if (existing) existing.count += 1;
      else readCounts.set(key, { display, count: 1 });
    }
  }
  if (readCounts.size > 0) {
    for (const value of readCounts.values()) {
      lines.push(t("tools.read", value.display, value.count > 1 ? ` ×${value.count}` : ""));
    }
  }

  const edits = entries.filter((e): e is Extract<ToolBatchEntry, { kind: "edit" }> => e.kind === "edit");
  if (edits.length > 0) {
    const files = new Map<string, { display: string; tool: string }>();
    const tools = new Map<string, number>();
    for (const entry of edits) {
      tools.set(entry.tool, (tools.get(entry.tool) ?? 0) + 1);
      for (const p of entry.paths) {
        const key = `${entry.label ?? ""}\u0000${p}`;
        if (!files.has(key)) files.set(key, { display: withLabel(p, entry.label), tool: entry.tool });
      }
    }
    const toolText = [...tools.entries()].map(([tool, count]) => (count > 1 ? `${tool}×${count}` : tool)).join(", ");
    if (files.size > 0) {
      lines.push(t("stats.edits", edits.length, files.size));
      for (const value of files.values()) lines.push(t("tools.edit", value.display, value.tool));
    } else {
      lines.push(t("tools.editCount", edits.length, toolText));
    }
  }

  const failures = entries.filter((e): e is Extract<ToolBatchEntry, { kind: "failure" }> => e.kind === "failure");
  for (const failure of failures) {
    const where = failure.paths.length > 0 ? ` ${failure.paths.map(p => withLabel(p, failure.label)).join("\n")}` : "";
    lines.push(t("tools.failed", failure.tool, where, truncateText(failure.message.replace(/\s+/g, " ").trim() || t("common.unknownError"), 300)));
  }

  return lines.length > 1 ? lines.join("\n") : undefined;
}

function editedDirectories(stats: ExecutionStats): string[] {
  return [...new Set([...stats.editedFiles.keys()].map(dirnameOf))].sort();
}

export function foldedText(header: string, body: string) {
  const prefix = header.replace(/\r\n/g, "\n");
  const content = body.replace(/\r\n/g, "\n");
  return { text: prefix + content, entities: [{ type: "expandable_blockquote" as const, offset: prefix.length, length: content.length }] };
}

export function formatFileActivity(stats: ExecutionStats, label?: string) {
  const entities: { type: "expandable_blockquote"; offset: number; length: number }[] = [];
  let text = childTitle(t("files.activity"), label);
  function section(title: string, paths: string[]) {
    if (!paths.length) return;
    text += `\n\n${title}\n`;
    const body = paths.join("\n");
    entities.push({ type: "expandable_blockquote", offset: text.length, length: body.length });
    text += body;
  }
  const counted = ([path, count]: [string, number]) => count > 1 ? `${path} ×${count}` : path;
  const dirs = editedDirectories(stats);
  section(t("stats.edits", stats.editCalls, stats.editedFiles.size), [...stats.editedFiles].map(counted));
  section(t("files.directories", dirs.length), dirs);
  section(t("stats.reads", stats.readCalls, stats.readFiles.size), [...stats.readFiles].map(counted));
  return entities.length ? { text, entities } : undefined;
}

/** Summary lines for edits (count, files, directories) and reads. */
export function formatStatsLines(stats: ExecutionStats, includePaths = true): string[] {
  const lines: string[] = [];
  if (stats.toolCalls > 0 && stats.editCalls === 0 && stats.readCalls === 0) {
    lines.push(t("stats.calls", stats.toolCalls));
  }
  if (stats.editCalls > 0) {
    lines.push(t("stats.edits", stats.editCalls, stats.editedFiles.size));
    const dirs = includePaths ? editedDirectories(stats) : [];
    if (dirs.length > 0) lines.push(t("stats.directories", formatList(dirs, 12)));
  }
  if (stats.readCalls > 0) {
    const files = includePaths ? [...stats.readFiles.keys()].sort() : [];
    lines.push(t("stats.readPaths", stats.readCalls, stats.readFiles.size, files.length > 0 ? `: ${files.join("\n")}` : ""));
  }
  return lines;
}

function childTitle(base: string, childLabel: string | undefined): string {
  return childLabel ? t("common.child", base, childLabel) : base;
}

export function formatCompletion(stats: ExecutionStats, durationMs: number | undefined, childLabel?: string, showTps = true): string {
  const duration = formatDuration(durationMs);
  const head = childTitle(duration ? t("stats.completedTime", duration) : t("stats.completed"), childLabel);
  const lines = [head];
  const first = formatDuration(stats.firstTokenMs);
  if (first) lines.push(t("stats.firstToken", stats.firstTokenUpperBound ? "≤ " : "", first));
  const timed = stats.timedCalls === stats.modelCalls && stats.modelMs > 0;
  if (showTps && stats.outputTokens > 0) {
    if (timed) lines.push(t("stats.api", (stats.outputTokens * 1000 / stats.modelMs).toFixed(1)));
    if (durationMs && durationMs > 0) lines.push(t("stats.average", (stats.outputTokens * 1000 / durationMs).toFixed(1)));
  }
  if (stats.modelCalls) {
    lines.push(t("stats.output", stats.outputTokens));
    lines.push(stats.reasoningReported || stats.reasoningTokens ? t("stats.reasoning", stats.reasoningTokens) : t("stats.noReasoning"));
    if (timed) {
      lines.push(t("stats.duration", formatDuration(stats.modelMs)));
      if (durationMs !== undefined && durationMs >= stats.modelMs) lines.push(t("stats.tools", formatDuration(durationMs - stats.modelMs)));
    }
    lines.push(t("stats.requests", stats.modelCalls));
  }
  return [...lines, ...formatStatsLines(stats, false)].join("\n");
}

export function formatFailure(
  stats: ExecutionStats,
  error: { type?: string; message?: string; status?: number },
  childLabel?: string,
): string {
  const lines = [childTitle(t("stats.failed"), childLabel)];
  if (error.type) lines.push(t("stats.type", error.type));
  if (error.status !== undefined) lines.push(`HTTP ${error.status}`);
  lines.push(truncateText((error.message ?? "").trim() || t("common.unknownError"), 1500));
  lines.push(...formatStatsLines(stats, false));
  return lines.join("\n");
}

export function formatInterrupted(stats: ExecutionStats, reason: string | undefined, childLabel?: string): string {
  const reasonText = reason ? t("stats.reason", reason) : "";
  return [childTitle(t("stats.stopped", reasonText), childLabel), ...formatStatsLines(stats, false)].join("\n");
}

// ---------------------------------------------------------------------------
// Shell notifications
// ---------------------------------------------------------------------------

function shellStatusText(status: string | undefined, exit?: number): string {
  switch (status) {
    case "exited":
      return exit === undefined || exit === 0 ? t("shell.done") : t("shell.exited");
    case "timeout":
      return t("shell.timeout");
    case "killed":
      return t("shell.killed");
    case "running":
      return t("shell.running");
    default:
      return status || t("shell.ended");
  }
}

export function formatShellStarted(shell: ShellInfo, childLabel?: string): string | undefined {
  const command = (shell.command ?? "").trim();
  if (!command && !shell.id) return undefined;
  const head = t("shell.start", shell.id ? ` · ${truncateText(shell.id, 24)}` : "");
  const lines = [childTitle(head, childLabel)];
  if (command) lines.push(t("shell.command", truncateText(command, 1200)));
  if (shell.cwd) lines.push(t("common.directory", truncateText(shell.cwd, 300)));
  return lines.join("\n");
}

export function formatShellEnded(shell: ShellInfo, output: ShellOutputInfo | undefined, childLabel?: string): string | undefined {
  const command = (shell.command ?? "").trim();
  if (!command && !shell.id) return undefined;
  const parts = [t("shell.end"), shellStatusText(shell.status, shell.exit)];
  if (shell.exit !== undefined && !(shell.status === "exited" && shell.exit === 0)) parts.push(t("shell.exit", shell.exit));
  if (shell.signal) parts.push(t("shell.signal", shell.signal));
  const started = shell.time?.started;
  const completed = shell.time?.completed;
  if (typeof started === "number" && typeof completed === "number" && completed >= started) {
    const duration = formatDuration(completed - started);
    if (duration) parts.push(duration);
  }
  const lines = [childTitle(parts.join(" · "), childLabel)];
  if (command) lines.push(t("shell.command", truncateText(command, 1200)));
  const rawOutput = (output?.output ?? "").replace(/\s+$/, "");
  if (rawOutput) {
    const suffix = output?.truncated ? t("shell.truncated") : "";
    lines.push(t("shell.output", truncateText(rawOutput, 2500), suffix));
  } else {
    lines.push(t("shell.empty"));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// /edit result
// ---------------------------------------------------------------------------

export function formatEditResult(promptText: string, revert?: RevertInfo): string {
  const lines: string[] = [t("edit.done")];
  const files: string[] = [];
  for (const item of revert?.files ?? []) {
    const file = typeof item === "string" ? item : item?.file ?? item?.path;
    if (file && !files.includes(file)) files.push(file);
  }
  if (files.length > 0) lines.push(t("edit.files", files.length, formatList(files, 10)));
  const prompt = promptText.trim();
  lines.push(prompt ? t("edit.prompt", truncateText(prompt, 1200)) : t("edit.noPrompt"));
  lines.push(t("edit.hint"));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Polls / form texts
// ---------------------------------------------------------------------------

/** Telegram poll question: 1..300 chars, optionally advertising free-text answers. */
export function formatPollQuestion(title: string | undefined, description: string | undefined, customHint: boolean): string {
  const suffix = customHint ? t("form.customHint") : "";
  const maxBody = Math.max(1, TELEGRAM_POLL_QUESTION_LIMIT - suffix.length);
  const cleanTitle = title ? normalizeInline(title) : "";
  const cleanDesc = description ? description.trim() : "";
  let body: string;
  if (cleanTitle && cleanDesc && normalizeInline(cleanDesc) !== cleanTitle) body = `${cleanTitle}\n${cleanDesc}`;
  else body = cleanDesc || cleanTitle || t("form.select");
  body = truncateText(body, maxBody);
  return `${body}${suffix}`;
}

export function formatPollOptionText(option: { label: string; value?: string; description?: string }): string {
  const label = normalizeInline(option.label || option.value || t("form.option")) || t("form.option");
  const desc = option.description ? normalizeInline(option.description) : "";
  const text = desc && desc !== label ? `${label} — ${desc}` : label;
  return truncateText(text, TELEGRAM_POLL_OPTION_LIMIT) || t("form.option");
}

export function formatPollOptionTexts(options: ReadonlyArray<{ label: string; value?: string; description?: string }>): string[] {
  const texts = options.map(formatPollOptionText);
  // Telegram rejects duplicate option texts. Make duplicates distinguishable
  // while keeping the answer mapping index-based.
  const seen = new Map<string, number>();
  return texts.map((text) => {
    const count = seen.get(text) ?? 0;
    seen.set(text, count + 1);
    if (count === 0) return text;
    const suffix = ` (${count + 1})`;
    return truncateText(text, TELEGRAM_POLL_OPTION_LIMIT - suffix.length) + suffix;
  });
}

export function formatAnswerSummary(
  answer: Record<string, unknown>,
  fields?: ReadonlyArray<{ key: string; title?: string; options?: ReadonlyArray<{ value: string; label?: string }> }>,
): string {
  const fieldsByKey = new Map((fields ?? []).map((f) => [f.key, f]));
  const displayValue = (field: { options?: ReadonlyArray<{ value: string; label?: string }> } | undefined, raw: unknown): string => {
    if (typeof raw !== "string") return String(raw);
    const option = field?.options?.find((candidate) => candidate.value === raw);
    return option ? option.label || option.value : raw;
  };
  const parts: string[] = [];
  for (const [key, value] of Object.entries(answer)) {
    const field = fieldsByKey.get(key);
    const title = field?.title || key;
    let display: string;
    if (Array.isArray(value)) display = value.length > 0 ? value.map((item) => displayValue(field, item)).join(t("common.separator")) : t("common.empty");
    else if (typeof value === "boolean") display = value ? t("common.yes") : t("common.no");
    else display = displayValue(field, value);
    parts.push(`${title}: ${truncateText(display, 200)}`);
  }
  return parts.length > 0 ? parts.join("\n") : t("common.empty");
}

export function formatUserMessage(text: string): string {
  return t("mirror.user", text);
}

export function formatChildText(agent: string | undefined, text: string): string {
  return t("mirror.child", agent || "subagent", text);
}
