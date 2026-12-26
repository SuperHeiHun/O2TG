import { TELEGRAM_POLL_OPTION_LIMIT, truncateText } from "./format.ts";
import type { ModelInfo, ModelRef } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Structural parser for OpenCode `ModelRef` payloads. */
export function parseModelRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value)) return undefined;
  const id = typeof value.id === "string" && value.id.trim() ? value.id.trim() : undefined;
  const providerID = typeof value.providerID === "string" && value.providerID.trim() ? value.providerID.trim() : undefined;
  if (!id || !providerID) return undefined;
  const variant = typeof value.variant === "string" && value.variant.trim() ? value.variant.trim() : undefined;
  return { id, providerID, ...(variant ? { variant } : {}) };
}

/** Structural parser for `GET /api/model` entries. */
export function parseModelInfo(value: unknown): ModelInfo | undefined {
  if (!isRecord(value)) return undefined;
  const id =
    typeof value.id === "string" && value.id.trim()
      ? value.id.trim()
      : typeof value.modelID === "string" && value.modelID.trim()
        ? value.modelID.trim()
        : undefined;
  const providerID = typeof value.providerID === "string" && value.providerID.trim() ? value.providerID.trim() : undefined;
  if (!id || !providerID) return undefined;
  return {
    id,
    providerID,
    ...(typeof value.modelID === "string" && value.modelID ? { modelID: value.modelID } : {}),
    ...(typeof value.name === "string" && value.name ? { name: value.name } : {}),
    ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}),
    ...(isRecord(value.limit) && typeof value.limit.context === "number" && Number.isSafeInteger(value.limit.context) && value.limit.context > 0
      ? { contextLimit: value.limit.context } : {}),
    ...(typeof value.status === "string" ? { status: value.status } : {}),
  };
}

/** Stable identity for a model, ignoring the variant. */
export function modelKey(model: { providerID: string; id: string }): string {
  return `${model.providerID}/${model.id}`;
}

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  if (!a || !b) return false;
  return a.id === b.id && a.providerID === b.providerID && (a.variant ?? "") === (b.variant ?? "");
}

export function toModelRef(model: ModelRef): ModelRef {
  return { id: model.id, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) };
}

/**
 * Human-readable label, e.g. `DeepSeek V4.1 Flash (opencode/deepseek-v4.1-flash · max)`.
 */
export function formatModelLabel(model: ModelRef, name?: string): string {
  const idPart = `${model.providerID}/${model.id}${model.variant ? ` · ${model.variant}` : ""}`;
  const cleanName = name?.trim();
  if (cleanName && cleanName !== model.id) return `${cleanName} (${idPart})`;
  return idPart;
}

/** Label trimmed to Telegram's poll option length limit. */
export function formatModelOptionText(model: ModelRef, name?: string): string {
  return truncateText(formatModelLabel(model, name), TELEGRAM_POLL_OPTION_LIMIT) || modelKey(model);
}

export interface ModelMatchResult {
  exact: ModelInfo[];
  partial: ModelInfo[];
}

function modelSearchKeys(model: ModelInfo): string[] {
  const keys = new Set<string>();
  const ids = [model.id, model.modelID].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const id of ids) {
    keys.add(id.toLowerCase());
    keys.add(`${model.providerID}/${id}`.toLowerCase());
    // Allow `provider/name-without-org`, e.g. `nvidia/glm-5.3-flash` for `nvidia/z-ai/glm-5.3-flash`.
    const slash = id.lastIndexOf("/");
    if (slash >= 0 && slash < id.length - 1) {
      keys.add(`${model.providerID}/${id.slice(slash + 1)}`.toLowerCase());
    }
  }
  if (model.name) {
    keys.add(model.name.toLowerCase());
    keys.add(`${model.providerID}/${model.name}`.toLowerCase());
  }
  return [...keys];
}

/**
 * Match a user query against enabled models. Exact matches (id, modelID, name,
 * `provider/id`, `provider/name`, case-insensitive) win over substring matches.
 */
export function matchModels(models: ReadonlyArray<ModelInfo>, query: string): ModelMatchResult {
  const needle = query.trim().toLowerCase();
  if (!needle) return { exact: [], partial: [] };
  const enabled = models.filter((model) => model.enabled !== false);
  const exact: ModelInfo[] = [];
  const partial: ModelInfo[] = [];
  for (const model of enabled) {
    const keys = modelSearchKeys(model);
    if (keys.includes(needle)) {
      exact.push(model);
      continue;
    }
    if (keys.some((key) => key.includes(needle))) {
      partial.push(model);
      continue;
    }
    if (model.providerID.toLowerCase().includes(needle)) partial.push(model);
  }
  return { exact, partial };
}
