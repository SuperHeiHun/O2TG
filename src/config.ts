import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import type { BotConfig } from "./types.ts";
import { isLogLevel } from "./logger.ts";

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
    throw new ConfigError(`${name} 必须是整数`);
  }
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new ConfigError(`${name} 必须是整数`);
  if (opts.min !== undefined && n < opts.min) throw new ConfigError(`${name} 不能小于 ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw new ConfigError(`${name} 不能大于 ${opts.max}`);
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
      if (!fromEnv) throw new ConfigError(`环境变量 ${name} 未设置或为空`);
      return fromEnv.trim();
    }
    if (value.startsWith("file:")) {
      const file = value.slice(5).trim();
      try {
        return readFileSync(file, "utf8").trim();
      } catch {
        throw new ConfigError(`无法读取密钥文件 ${file}`);
      }
    }
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (braced) {
      const name = braced[1]!;
      const fromEnv = env[name];
      if (!fromEnv) throw new ConfigError(`环境变量 ${name} 未设置或为空`);
      return fromEnv.trim();
    }
    return value;
  }

  const filePath = firstDefined(raw, fileKeys);
  if (typeof filePath === "string" && filePath.trim()) {
    try {
      return readFileSync(filePath.trim(), "utf8").trim();
    } catch {
      throw new ConfigError(`无法读取密钥文件 ${filePath.trim()}`);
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
    throw new ConfigError("无法读取 O2TG.toml");
  }
  try {
    return parse(source.replace(/^\uFEFF/, ""));
  } catch {
    // A parser diagnostic may include the original token line.
    throw new ConfigError("O2TG.toml 格式错误，请检查 TOML 语法");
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

  const enabled = raw.enabled !== false;
  if (!enabled) throw new ConfigError("插件已通过 options.enabled=false 禁用");

  const botToken = readSecret(
    raw,
    env,
    ["botToken", "token", "telegramBotToken"],
    ["botTokenEnv", "tokenEnv"],
    ["botTokenFile", "tokenFile"],
  );
  if (!botToken) {
    throw new ConfigError(
      "缺少 Telegram Bot Token：请设置 options.botToken、options.botTokenEnv（默认 TELEGRAM_BOT_TOKEN）或环境变量 TELEGRAM_BOT_TOKEN",
    );
  }
  if (/\s/.test(botToken)) throw new ConfigError("Telegram Bot Token 不能包含空白字符");

  const chatIdRaw = firstDefined(raw, ["chatId", "chatID", "chat_id", "telegramChatId"]);
  const chatId = parseInteger(chatIdRaw, "chatId");
  if (chatId === 0) throw new ConfigError("chatId 不能为 0");

  const allowAllUsers = parseBoolean(firstDefined(raw, ["allowAllUsers", "allowAll"]), false);
  const allowedUserIds = new Set(
    parseIdList(firstDefined(raw, ["allowedUserIds", "allowedUsers", "whitelistUserIds", "userIds"])),
  );
  if (!allowAllUsers && allowedUserIds.size === 0) {
    throw new ConfigError(
      "白名单为空：必须配置 allowedUserIds（至少一个 Telegram 用户 ID），或显式设置 allowAllUsers: true。为防止未授权访问，插件默认拒绝所有用户。",
    );
  }

  const allowedChatIds = new Set(
    parseIdList(firstDefined(raw, ["allowedChatIds", "allowedChats", "whitelistChatIds"])),
  );
  allowedChatIds.add(chatId);

  const apiBaseUrlRaw = firstDefined(raw, ["apiBaseUrl", "telegramApiBaseUrl"]);
  const apiBaseUrl = typeof apiBaseUrlRaw === "string" && apiBaseUrlRaw.trim() ? apiBaseUrlRaw.trim().replace(/\/+$/, "") : "https://api.telegram.org";
  if (!/^https?:\/\//i.test(apiBaseUrl)) throw new ConfigError("apiBaseUrl 必须是 http(s) URL");

  const pollTimeoutSec = parseInteger(firstDefined(raw, ["pollTimeoutSec", "pollingTimeout"]), "pollTimeoutSec", {
    min: 0,
    max: 50,
    fallback: 30,
  });

  const retryPromptRaw = firstDefined(raw, ["retryPrompt", "retryText"]);
  const retryPrompt = typeof retryPromptRaw === "string" && retryPromptRaw.trim() ? retryPromptRaw.trim() : "继续";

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
    enabled,
    botToken,
    chatId,
    allowedUserIds,
    allowedChatIds,
    allowAllUsers,
    apiBaseUrl,
    pollTimeoutSec,
    retryPrompt,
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
