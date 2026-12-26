import assert from "node:assert/strict";
import test from "node:test";
import en from "../src/locales/en-US.json" with { type: "json" };
import zh from "../src/locales/zh-CN.json" with { type: "json" };
import { readConfig } from "../src/config.ts";

test("both language packs have identical keys and placeholders", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const placeholders = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort();
  for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
    assert.ok(en[key].trim() && zh[key].trim(), key);
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), key);
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key);
  }
});

test("language defaults to Chinese and preserves explicit retry prompts", () => {
  const options = { botToken: "example", chatId: -1, allowedUserIds: [42] };
  assert.equal(readConfig(options).language, "zh-CN");
  assert.equal(readConfig({ ...options, language: "unsupported" }).language, "zh-CN");
  assert.equal(readConfig({ ...options, language: "en-US" }).retryPrompt, "Continue");
  assert.equal(readConfig({ ...options, language: "en-US", retryPrompt: "自定义" }).retryPrompt, "自定义");
  assert.throws(() => readConfig({ ...options, language: "en-US", chatId: 0 }), /cannot be zero/);
});
