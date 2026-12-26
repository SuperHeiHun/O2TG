import { AsyncLocalStorage } from "node:async_hooks";
import zh from "./locales/zh-CN.json" with { type: "json" };
import en from "./locales/en-US.json" with { type: "json" };

const packs = { "zh-CN": zh, "en-US": en } satisfies Record<string, typeof zh>;
export type Language = keyof typeof packs;
export const defaultLanguage: Language = "zh-CN";

// Keep concurrent gateway queues and their delayed callbacks in their own language.
const languageScope = new AsyncLocalStorage<Language>();

export function withLanguage<T>(language: Language, fn: () => T): T {
  return languageScope.run(language, fn);
}

export function t(key: keyof typeof zh, ...values: unknown[]): string {
  const pack = packs[languageScope.getStore() ?? defaultLanguage];
  const template = pack[key] ?? zh[key];
  return template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}
