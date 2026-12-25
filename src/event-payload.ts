import type { FormField, FormInfo, OpenCodeEvent, SessionMessage, ShellInfo, ShellOutputInfo } from "./types.ts";

// ---------------------------------------------------------------------------
// Small structural helpers for untyped event payloads
// ---------------------------------------------------------------------------

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isForkMarker(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

export function tryParseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function isEditToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "edit" || lower === "write" || lower === "patch" || lower === "apply_patch" || lower === "multiedit" || lower === "multi_edit";
}

export function isReadToolName(name: string): boolean {
  return name.toLowerCase() === "read";
}

export function isNetworkToolName(name: string): boolean {
  return /(?:search|fetch|browser|http|url|web)/i.test(name);
}

export function toolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      const item = asRecord(part);
      return asString(item.text) ?? asString(item.output) ?? "";
    })
    .filter(Boolean)
    .join("\n");
}

export function isAbortedToolError(error: Record<string, unknown>): boolean {
  const type = asString(error.type) ?? "";
  const message = asString(error.message) ?? "";
  return /abort|cancel|interrupt/i.test(type) || /\b(aborted|cancelled|canceled|interrupted)\b/i.test(message);
}

export function toolKey(assistantMessageID: string, id: string): string {
  return `${assistantMessageID}\u0000${id}`;
}

export function parseFormInfo(value: unknown): FormInfo | undefined {
  const raw = asRecord(value);
  const id = asString(raw.id);
  const sessionID = asString(raw.sessionID);
  if (!id || !sessionID || !Array.isArray(raw.fields)) return undefined;
  const fields: FormField[] = [];
  for (const item of raw.fields) {
    const field = asRecord(item);
    if (typeof field.key === "string" && field.key && typeof field.type === "string" && field.type) {
      fields.push(field as unknown as FormField);
    }
  }
  const metadata = raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
    ? (raw.metadata as Record<string, unknown>)
    : undefined;
  return {
    id,
    sessionID,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(metadata ? { metadata } : {}),
    fields,
  };
}

export function parseShellInfo(value: unknown): ShellInfo | undefined {
  const raw = asRecord(value);
  const id = asString(raw.id);
  const command = asString(raw.command);
  if (!id && !command) return undefined;
  const timeRaw = asRecord(raw.time);
  const started = asNumber(timeRaw.started);
  const completed = asNumber(timeRaw.completed);
  const time =
    started !== undefined || completed !== undefined
      ? { ...(started !== undefined ? { started } : {}), ...(completed !== undefined ? { completed } : {}) }
      : undefined;
  const status = asString(raw.status);
  const cwd = asString(raw.cwd);
  const shell = asString(raw.shell);
  const file = asString(raw.file);
  const pid = asNumber(raw.pid);
  const exit = asNumber(raw.exit);
  const signal = asString(raw.signal);
  return {
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(shell ? { shell } : {}),
    ...(file ? { file } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(exit !== undefined ? { exit } : {}),
    ...(signal ? { signal } : {}),
    ...(time ? { time } : {}),
  };
}

export function parseShellOutput(value: unknown): ShellOutputInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = asRecord(value);
  const cursor = asNumber(raw.cursor);
  const size = asNumber(raw.size);
  return {
    ...(typeof raw.output === "string" ? { output: raw.output } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
  };
}

/** Last non-empty `user` message in an OpenCode context listing. */
export function findLastUserMessage(messages: ReadonlyArray<SessionMessage>): { id?: string; text: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.type !== "user") continue;
    const text = typeof message.text === "string" ? message.text : "";
    if (!text.trim()) continue;
    const id = asString(message.id);
    return { ...(id ? { id } : {}), text };
  }
  return undefined;
}

export function eventSessionID(event: OpenCodeEvent): string | undefined {
  const data = asRecord(event.data);
  const direct = asString(data.sessionID);
  if (direct) return direct;
  const form = asRecord(data.form);
  return asString(form.sessionID);
}
