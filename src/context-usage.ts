import { t } from "./i18n.ts";
import { asRecord } from "./event-payload.ts";
import type { OpenCodePort, SessionRecord } from "./types.ts";

// Session totals accumulate across calls; only the latest assistant step represents the window.
export async function contextUsage(port: OpenCodePort, owner: SessionRecord): Promise<string> {
  const messages = await port.context(owner.sessionID).catch(() => undefined);
  if (!messages) return t("context.unavailable");
  const last = messages.slice().reverse().find(m => m.type === "compaction" || (m.type === "assistant" && m.tokens));
  if (last?.type === "compaction") return t("context.compacted");
  const tokens = last?.tokens;
  if (typeof tokens?.input !== "number") return t("context.pending");
  const cache = asRecord(tokens.cache);
  const parts = [tokens.input, tokens.output ?? 0, tokens.reasoning ?? 0, cache.read ?? 0, cache.write ?? 0];
  let used = 0;
  for (const n of parts) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return t("context.unavailable");
    used += n;
  }
  const model = owner.model ?? last?.model;
  const models = model ? await port.listModels().catch(() => []) : [];
  const limit = model && models.find(m => m.providerID === model.providerID && m.id === model.id)?.contextLimit;
  const count = used.toLocaleString("en-US");
  return limit ? t("context.usage", count, limit.toLocaleString("en-US"), (used * 100 / limit).toFixed(1)) : t("context.unknown", count);
}
