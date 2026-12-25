import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatModelLabel,
  formatModelOptionText,
  matchModels,
  modelKey,
  parseModelInfo,
  parseModelRef,
  sameModel,
  toModelRef,
} from "../src/models.ts";
import type { ModelInfo } from "../src/types.ts";

const MODELS: ModelInfo[] = [
  { id: "deepseek-v4.1-flash-free", modelID: "deepseek-v4.1-flash-free", providerID: "opencode", name: "DeepSeek V4.1 Flash 1214 Free", enabled: true },
  { id: "z-ai/glm-5.3-flash", modelID: "z-ai/glm-5.3-flash", providerID: "nvidia", name: "GLM 5.3 Flash", enabled: true },
  { id: "glm-5.3", modelID: "glm-5.3", providerID: "zhipu", name: "GLM 5.3", enabled: true },
  { id: "glm-5.3-pro", modelID: "glm-5.3-pro", providerID: "zhipu", name: "GLM 5.3 Pro", enabled: true },
  { id: "glm-5.3-disabled", modelID: "glm-5.3-disabled", providerID: "zhipu", name: "GLM 5.3 Disabled", enabled: false },
];

test("parseModelRef and parseModelInfo parse structural payloads", () => {
  assert.deepEqual(parseModelRef({ id: "m1", providerID: "p1" }), { id: "m1", providerID: "p1" });
  assert.deepEqual(parseModelRef({ id: "m1", providerID: "p1", variant: "high" }), { id: "m1", providerID: "p1", variant: "high" });
  assert.equal(parseModelRef({ id: "m1" }), undefined);
  assert.equal(parseModelRef({ id: "  ", providerID: "p1" }), undefined);
  assert.equal(parseModelRef(undefined), undefined);
  assert.equal(parseModelRef("m1"), undefined);

  assert.deepEqual(parseModelInfo({ id: "m1", modelID: "m1", providerID: "p1", name: "Model", enabled: true, status: "active" }), {
    id: "m1",
    providerID: "p1",
    modelID: "m1",
    name: "Model",
    enabled: true,
    status: "active",
  });
  assert.deepEqual(parseModelInfo({ modelID: "m2", providerID: "p2" }), { id: "m2", providerID: "p2", modelID: "m2" });
  assert.equal(parseModelInfo({ providerID: "p2" }), undefined);
});

test("modelKey, sameModel and toModelRef ignore variants where appropriate", () => {
  assert.equal(modelKey({ id: "z-ai/glm-5.3-flash", providerID: "nvidia" }), "nvidia/z-ai/glm-5.3-flash");
  assert.equal(sameModel({ id: "m", providerID: "p" }, { id: "m", providerID: "p" }), true);
  assert.equal(sameModel({ id: "m", providerID: "p", variant: "high" }, { id: "m", providerID: "p" }), false);
  assert.equal(sameModel({ id: "m", providerID: "p" }, { id: "m", providerID: "other" }), false);
  assert.equal(sameModel(undefined, { id: "m", providerID: "p" }), false);
  assert.deepEqual(toModelRef({ id: "m", providerID: "p", variant: "" }), { id: "m", providerID: "p" });
  assert.deepEqual(toModelRef({ id: "m", providerID: "p", variant: "max" }), { id: "m", providerID: "p", variant: "max" });
});

test("formatModelLabel and formatModelOptionText", () => {
  assert.equal(formatModelLabel({ id: "m1", providerID: "p1" }), "p1/m1");
  assert.equal(formatModelLabel({ id: "m1", providerID: "p1", variant: "high" }, "My Model"), "My Model (p1/m1 · high)");
  assert.equal(formatModelLabel({ id: "m1", providerID: "p1" }, "m1"), "p1/m1");
  const long = formatModelOptionText({ id: "x".repeat(120), providerID: "provider" }, "A very long model name");
  assert.ok(long.length <= 100);
  assert.ok(long.endsWith("…"));
});

test("matchModels prefers exact matches over partial ones and skips disabled models", () => {
  const exactId = matchModels(MODELS, "deepseek-v4.1-flash-free");
  assert.deepEqual(exactId.exact.map((m) => m.id), ["deepseek-v4.1-flash-free"]);
  assert.equal(exactId.partial.length, 0);

  const exactProviderId = matchModels(MODELS, "NVIDIA/z-ai/glm-5.3-flash");
  assert.deepEqual(exactProviderId.exact.map((m) => m.id), ["z-ai/glm-5.3-flash"]);

  // `provider/<id without org prefix>` also counts as an exact match.
  const exactProviderShortId = matchModels(MODELS, "nvidia/glm-5.3-flash");
  assert.deepEqual(exactProviderShortId.exact.map((m) => m.id), ["z-ai/glm-5.3-flash"]);

  const exactName = matchModels(MODELS, "glm 5.3");
  assert.deepEqual(exactName.exact.map((m) => m.id), ["glm-5.3"]);

  // "glm-5.3" is an exact id for one model, so partial matches are not returned as exact.
  const exactWins = matchModels(MODELS, "glm-5.3");
  assert.deepEqual(exactWins.exact.map((m) => m.id), ["glm-5.3"]);
  assert.ok(exactWins.partial.some((m) => m.id === "glm-5.3-pro"));

  const partial = matchModels(MODELS, "glm");
  assert.equal(partial.exact.length, 0);
  assert.deepEqual(partial.partial.map((m) => m.id), ["z-ai/glm-5.3-flash", "glm-5.3", "glm-5.3-pro"]);
  assert.equal(partial.partial.some((m) => m.enabled === false), false);

  assert.deepEqual(matchModels(MODELS, "   "), { exact: [], partial: [] });
  assert.deepEqual(matchModels(MODELS, "no-such-model"), { exact: [], partial: [] });
});
