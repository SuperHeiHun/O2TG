import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { BotConfig } from "./types.ts";
import { isLogLevel } from "./logger.ts";
import { defaultLanguage, t, withLanguage, type Language } from "./i18n.ts";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type RawOptions = Record<string, unknown>;

function asRecord(value: unknown): RawOptions {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RawOptions) : {};
}

function firstDefined(raw: RawOptions, keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return undefined;
}

function parseInteger(value: unknown, name: string, opts: { min?: number; max?: number; fallback?: number } = {}): number {
  if (value === undefined || value === null || value === "") {
    if (opts.fallback !== undefined) return opts.fallback;
    throw new ConfigError(t("config.integer", name));
  }
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ConfigError(t("config.integer", name));
  if (opts.min !== undefined && n < opts.min) throw new ConfigError(t("config.min", name, opts.min));
  if (opts.max !== undefined && n > opts.max) throw new ConfigError(t("config.max", name, opts.max));
  return n;
}

function parseIdList(value: unknown): number[] {
  const list = Array.isArray(value) ? value : typeof value === "string" || typeof value === "number" ? [value] : [];
  const result: number[] = [];
  for (const item of list) {
    const n = typeof item === "number" ? item : typeof item === "string" ? Number(item.trim()) : Number.NaN;
    if (Number.isFinite(n) && Number.isInteger(n)) result.push(n);
  }
  return [...new Set(result)];
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readSecret(
  raw: RawOptions,
  env: Record<string, string | undefined>,
  directKeys: string[],
  envKeys: string[],
  fileKeys: string[],
): string | undefined {
  const direct = firstDefined(raw, directKeys);
  if (typeof direct === "string" && direct.trim()) {
    const value = direct.trim();
    if (value.startsWith("env:")) {
      const name = value.slice(4).trim();
      const fromEnv = env[name];
      if (!fromEnv) throw new ConfigError(t("config.env", name));
      return fromEnv.trim();
    }
    if (value.startsWith("file:")) {
      const file = value.slice(5).trim();
      try {
        return readFileSync(file, "utf8").trim();
      } catch {
        throw new ConfigError(t("config.secret", file));
      }
    }
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (braced) {
      const name = braced[1]!;
      const fromEnv = env[name];
      if (!fromEnv) throw new ConfigError(t("config.env", name));
      return fromEnv.trim();
    }
    return value;
  }

  const filePath = firstDefined(raw, fileKeys);
  if (typeof filePath === "string" && filePath.trim()) {
    try {
      return readFileSync(filePath.trim(), "utf8").trim();
    } catch {
      throw new ConfigError(t("config.secret", filePath.trim()));
    }
  }

  const envNameRaw = firstDefined(raw, envKeys);
  const envName = typeof envNameRaw === "string" && envNameRaw.trim() ? envNameRaw.trim() : "TELEGRAM_BOT_TOKEN";
  const fromEnv = env[envName];
  return fromEnv?.trim() || undefined;
}

export function isPluginEnabled(options: unknown): boolean {
  return asRecord(options).enabled !== false;
}

/** A standalone file owns the whole configuration, including the allowlist. */
export function loadOptions(legacy: unknown, file: string | URL = new URL("../O2TG.toml", import.meta.url)): Record<string, unknown> {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return asRecord(legacy);
    throw new ConfigError(t("config.read"));
  }
  try {
    return parse(source.replace(/^\uFEFF/, ""));
  } catch {
    // A parser diagnostic may include the original token line.
    throw new ConfigError(t("config.syntax"));
  }
}

/**
 * Parse and validate plugin options. Never include the token in an error.
 */
export function readConfig(
  options: unknown,
  env: Record<string, string | undefined> = process.env,
  now: () => number = Date.now,
): BotConfig {
  void now;
  const raw = asRecord(options);
  const language = raw.language === "en-US" ? "en-US" : defaultLanguage;
  return withLanguage(language, () => parseConfig(raw, env, language));
}

function parseConfig(raw: Record<string, unknown>, env: Record<string, string | undefined>, language: Language): BotConfig {
  const enabled = raw.enabled !== false;
  if (!enabled) throw new ConfigError(t("config.disabled"));

  const botToken = readSecret(
    raw,
    env,
    ["botToken", "token", "telegramBotToken"],
    ["botTokenEnv", "tokenEnv"],
    ["botTokenFile", "tokenFile"],
  );
  if (!botToken) {
    throw new ConfigError(t("config.token"));
  }
  if (/\s/.test(botToken)) throw new ConfigError(t("config.whitespace"));

  const chatIdRaw = firstDefined(raw, ["chatId", "chatID", "chat_id", "telegramChatId"]);
  const chatId = parseInteger(chatIdRaw, "chatId");
  if (chatId === 0) throw new ConfigError(t("config.chat"));

  const allowAllUsers = parseBoolean(firstDefined(raw, ["allowAllUsers", "allowAll"]), false);
  const allowedUserIds = new Set(
    parseIdList(firstDefined(raw, ["allowedUserIds", "allowedUsers", "whitelistUserIds", "userIds"])),
  );
  if (!allowAllUsers && allowedUserIds.size === 0) {
    throw new ConfigError(t("config.users"));
  }

  const allowedChatIds = new Set(
    parseIdList(firstDefined(raw, ["allowedChatIds", "allowedChats", "whitelistChatIds"])),
  );
  allowedChatIds.add(chatId);

  const apiBaseUrlRaw = firstDefined(raw, ["apiBaseUrl", "telegramApiBaseUrl"]);
  const apiBaseUrl = typeof apiBaseUrlRaw === "string" && apiBaseUrlRaw.trim() ? apiBaseUrlRaw.trim().replace(/\/+$/, "") : "https://api.telegram.org";
  if (!/^https?:\/\//i.test(apiBaseUrl)) throw new ConfigError(t("config.url"));

  const pollTimeoutSec = parseInteger(firstDefined(raw, ["pollTimeoutSec", "pollingTimeout"]), "pollTimeoutSec", {
    min: 0,
    max: 50,
    fallback: 30,
  });

  const retryPromptRaw = firstDefined(raw, ["retryPrompt", "retryText"]);
  const retryPrompt = typeof retryPromptRaw === "string" && retryPromptRaw.trim() ? retryPromptRaw.trim() : t("retry.prompt");

  const multiSelectSubmitDelayMs = parseInteger(
    firstDefined(raw, ["multiSelectSubmitDelayMs", "multiSelectDelayMs"]),
    "multiSelectSubmitDelayMs",
    { min: 0, max: 120_000, fallback: 3500 },
  );

  const toolFlushDelayMs = parseInteger(firstDefined(raw, ["toolFlushDelayMs", "toolBatchDelayMs"]), "toolFlushDelayMs", {
    min: 0,
    max: 120_000,
    fallback: 1200,
  });

  const logLevelRaw = firstDefined(raw, ["logLevel"]);
  const logLevel = isLogLevel(logLevelRaw) ? logLevelRaw : "info";
  const logFileRaw = firstDefined(raw, ["logFile"]);
  const logFile = typeof logFileRaw === "string" && logFileRaw.trim() ? logFileRaw.trim() : undefined;

  const opencodeUrlRaw = firstDefined(raw, ["opencodeUrl"]) ?? env.OPENCODE_URL;
  const opencodeUrl = typeof opencodeUrlRaw === "string" && opencodeUrlRaw.trim() ? opencodeUrlRaw.trim().replace(/\/+$/, "") : undefined;
  const opencodePasswordRaw = firstDefined(raw, ["opencodePassword"]) ?? env.OPENCODE_PASSWORD;
  const opencodePassword = typeof opencodePasswordRaw === "string" && opencodePasswordRaw ? opencodePasswordRaw : undefined;
  const serviceFileRaw = firstDefined(raw, ["opencodeServiceFile", "serviceFile"]);
  const opencodeServiceFile = typeof serviceFileRaw === "string" && serviceFileRaw.trim() ? serviceFileRaw.trim() : undefined;

  const syncActiveOnConnect = parseBoolean(firstDefined(raw, ["syncActiveOnConnect", "hydrateOnConnect"]), true);

  const maxTopicNameLength = parseInteger(firstDefined(raw, ["maxTopicNameLength"]), "maxTopicNameLength", {
    min: 1,
    max: 128,
    fallback: 128,
  });

  const shellNotifications = parseBoolean(firstDefined(raw, ["shellNotifications", "shellNotify"]), true);
  const richMessages = parseBoolean(firstDefined(raw, ["richMessages", "richMessage"]), true);

  return {
    language,
    enabled,
    botToken,
    chatId,
    allowedUserIds,
    allowedChatIds,
    allowAllUsers,
    apiBaseUrl,
    pollTimeoutSec,
    retryPrompt,
    useDefaultRetryPrompt: typeof retryPromptRaw !== "string" || !retryPromptRaw.trim(),
    multiSelectSubmitDelayMs,
    toolFlushDelayMs,
    logLevel,
    ...(logFile ? { logFile } : {}),
    ...(opencodeUrl ? { opencodeUrl } : {}),
    ...(opencodePassword ? { opencodePassword } : {}),
    ...(opencodeServiceFile ? { opencodeServiceFile } : {}),
    syncActiveOnConnect,
    maxTopicNameLength,
    shellNotifications,
    richMessages,
  };
}

export function isUserAllowed(config: BotConfig, userId: number | undefined): boolean {
  if (userId === undefined || !Number.isInteger(userId)) return false;
  if (config.allowAllUsers) return true;
  return config.allowedUserIds.has(userId);
}

export function isChatAllowed(config: BotConfig, chatId: number | undefined): boolean {
  return chatId !== undefined && config.allowedChatIds.has(chatId);
}
