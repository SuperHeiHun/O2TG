import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConfigError, isChatAllowed, isPluginEnabled, isUserAllowed, loadOptions, readConfig } from "../src/config.ts";

const TOKEN = "123456:AAExampleToken_abcdef-123";

test("standalone TOML replaces legacy permissions and hides invalid secret lines", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "o2tg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "O2TG.toml");
  const legacy = { allowAllUsers: true, chatId: -1, botToken: TOKEN };
  assert.equal(readConfig(loadOptions(legacy, file)).allowAllUsers, true);
  writeFileSync(file, '\uFEFFchatId = -2\nallowedUserIds = [42]\nbotTokenEnv = "TG"');
  const config = readConfig(loadOptions(legacy, file), { TG: TOKEN });
  assert.equal(config.chatId, -2);
  assert.equal(isUserAllowed(config, 43), false);
  writeFileSync(file, `botToken = "${TOKEN}`);
  assert.throws(() => loadOptions(legacy, file), e => e instanceof ConfigError && !e.message.includes(TOKEN));
});

test("readConfig parses a minimal configuration and applies defaults", () => {
  const config = readConfig(
    { botToken: TOKEN, chatId: "-1001234567890", allowedUserIds: [11, "22", 22] },
    {},
  );
  assert.equal(config.enabled, true);
  assert.equal(config.botToken, TOKEN);
  assert.equal(config.chatId, -1001234567890);
  assert.deepEqual([...config.allowedUserIds].sort(), [11, 22]);
  assert.deepEqual([...config.allowedChatIds], [-1001234567890]);
  assert.equal(config.allowAllUsers, false);
  assert.equal(config.apiBaseUrl, "https://api.telegram.org");
  assert.equal(config.pollTimeoutSec, 30);
  assert.equal(config.retryPrompt, "继续");
  assert.equal(config.multiSelectSubmitDelayMs, 3500);
  assert.equal(config.toolFlushDelayMs, 1200);
  assert.equal(config.logLevel, "info");
  assert.equal(config.syncActiveOnConnect, true);
  assert.equal(config.maxTopicNameLength, 128);
  assert.equal(config.shellNotifications, true);
  assert.equal(config.richMessages, true);
});

test("shellNotifications and richMessages can be disabled with aliases", () => {
  const base = { botToken: TOKEN, chatId: -1001, allowedUserIds: [1] };
  const disabled = readConfig({ ...base, shellNotifications: false, richMessages: false }, {});
  assert.equal(disabled.shellNotifications, false);
  assert.equal(disabled.richMessages, false);
  const aliased = readConfig({ ...base, shellNotify: false, richMessage: false }, {});
  assert.equal(aliased.shellNotifications, false);
  assert.equal(aliased.richMessages, false);
  const enabled = readConfig({ ...base, shellNotifications: true, richMessages: true }, {});
  assert.equal(enabled.shellNotifications, true);
  assert.equal(enabled.richMessages, true);
});

test("readConfig fails closed when the whitelist is empty", () => {
  assert.throws(
    () => readConfig({ botToken: TOKEN, chatId: -1001 }, {}),
    (error: unknown) => error instanceof ConfigError && /白名单/.test(error.message),
  );
  assert.throws(
    () => readConfig({ botToken: TOKEN, chatId: -1001, allowedUserIds: [] }, {}),
    ConfigError,
  );
});

test("allowAllUsers must be explicit and enables every user", () => {
  const config = readConfig({ botToken: TOKEN, chatId: -1001, allowAllUsers: true }, {});
  assert.equal(config.allowAllUsers, true);
  assert.equal(isUserAllowed(config, 999), true);
  assert.equal(isUserAllowed(config, undefined), false);
  const restricted = readConfig({ botToken: TOKEN, chatId: -1001, allowedUserIds: [5] }, {});
  assert.equal(isUserAllowed(restricted, 5), true);
  assert.equal(isUserAllowed(restricted, 6), false);
  assert.equal(isUserAllowed(restricted, undefined), false);
  assert.equal(isUserAllowed(restricted, 5.5), false);
});

test("allowed chats default to chatId and can be extended", () => {
  const base = readConfig({ botToken: TOKEN, chatId: -1001, allowedUserIds: [1] }, {});
  assert.equal(isChatAllowed(base, -1001), true);
  assert.equal(isChatAllowed(base, -2002), false);
  assert.equal(isChatAllowed(base, undefined), false);
  const extra = readConfig({ botToken: TOKEN, chatId: -1001, allowedUserIds: [1], allowedChatIds: [-2002] }, {});
  assert.equal(isChatAllowed(extra, -2002), true);
  assert.equal(isChatAllowed(extra, -1001), true);
});

test("token indirection: env:, ${VAR}, botTokenEnv, botTokenFile, file:", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tg-bot-config-"));
  const tokenFile = path.join(dir, "token.txt");
  writeFileSync(tokenFile, `  ${TOKEN}\n`, "utf8");

  const base = { chatId: -1001, allowedUserIds: [1] };
  assert.equal(readConfig({ ...base, botToken: "env:MY_TG_TOKEN" }, { MY_TG_TOKEN: ` ${TOKEN} ` }).botToken, TOKEN);
  assert.equal(readConfig({ ...base, token: "${OTHER_TOKEN}" }, { OTHER_TOKEN: TOKEN }).botToken, TOKEN);
  assert.equal(readConfig({ ...base, botTokenEnv: "CUSTOM_ENV" }, { CUSTOM_ENV: TOKEN }).botToken, TOKEN);
  assert.equal(readConfig({ ...base, botTokenFile: tokenFile }, {}).botToken, TOKEN);
  assert.equal(readConfig({ ...base, token: `file:${tokenFile}` }, {}).botToken, TOKEN);
  assert.equal(readConfig(base, { TELEGRAM_BOT_TOKEN: TOKEN }).botToken, TOKEN);
});

test("missing or unreadable token sources produce ConfigError without leaking secrets", () => {
  const base = { chatId: -1001, allowedUserIds: [1] };
  assert.throws(() => readConfig(base, {}), (error: unknown) => error instanceof ConfigError && /Bot Token/.test(error.message));
  assert.throws(
    () => readConfig({ ...base, botToken: "env:MISSING_VAR" }, {}),
    (error: unknown) => error instanceof ConfigError && /MISSING_VAR/.test(error.message),
  );
  assert.throws(
    () => readConfig({ ...base, botTokenFile: path.join(os.tmpdir(), "does-not-exist-token-file.txt") }, {}),
    (error: unknown) => error instanceof ConfigError && /密钥文件/.test(error.message),
  );
  assert.throws(
    () => readConfig({ ...base, botToken: "has space token" }, {}),
    (error: unknown) => error instanceof ConfigError && !error.message.includes("has space token"),
  );
});

test("chatId is required and must be a non-zero integer", () => {
  assert.throws(() => readConfig({ botToken: TOKEN, allowedUserIds: [1] }, {}), ConfigError);
  assert.throws(() => readConfig({ botToken: TOKEN, chatId: 0, allowedUserIds: [1] }, {}), ConfigError);
  assert.throws(() => readConfig({ botToken: TOKEN, chatId: "abc", allowedUserIds: [1] }, {}), ConfigError);
  assert.equal(readConfig({ botToken: TOKEN, chatId: "-100999", allowedUserIds: [1] }, {}).chatId, -100999);
});

test("numeric options are validated and clamped", () => {
  const base = { botToken: TOKEN, chatId: -1001, allowedUserIds: [1] };
  assert.throws(() => readConfig({ ...base, pollTimeoutSec: 60 }, {}), ConfigError);
  assert.throws(() => readConfig({ ...base, multiSelectSubmitDelayMs: -1 }, {}), ConfigError);
  assert.throws(() => readConfig({ ...base, toolFlushDelayMs: 1.5 }, {}), ConfigError);
  assert.throws(() => readConfig({ ...base, maxTopicNameLength: 500 }, {}), ConfigError);
  assert.throws(() => readConfig({ ...base, apiBaseUrl: "ftp://example" }, {}), ConfigError);
  const config = readConfig(
    {
      ...base,
      pollTimeoutSec: "10",
      multiSelectSubmitDelayMs: 50,
      toolFlushDelayMs: 0,
      maxTopicNameLength: 64,
      logLevel: "debug",
      retryPrompt: "  again  ",
      syncActiveOnConnect: false,
      opencodeUrl: "http://127.0.0.1:1234/",
    },
    {},
  );
  assert.equal(config.pollTimeoutSec, 10);
  assert.equal(config.multiSelectSubmitDelayMs, 50);
  assert.equal(config.toolFlushDelayMs, 0);
  assert.equal(config.maxTopicNameLength, 64);
  assert.equal(config.logLevel, "debug");
  assert.equal(config.retryPrompt, "again");
  assert.equal(config.syncActiveOnConnect, false);
  assert.equal(config.opencodeUrl, "http://127.0.0.1:1234");
});

test("OpenCode overrides come from options or environment", () => {
  const base = { botToken: TOKEN, chatId: -1001, allowedUserIds: [1] };
  const fromEnv = readConfig(base, { OPENCODE_URL: "http://env:1/", OPENCODE_PASSWORD: "pw-env" });
  assert.equal(fromEnv.opencodeUrl, "http://env:1");
  assert.equal(fromEnv.opencodePassword, "pw-env");
  const fromOptions = readConfig(
    { ...base, opencodeUrl: "http://opt:2", opencodePassword: "pw-opt", opencodeServiceFile: "C:/svc.json" },
    { OPENCODE_URL: "http://env:1/", OPENCODE_PASSWORD: "pw-env" },
  );
  assert.equal(fromOptions.opencodeUrl, "http://opt:2");
  assert.equal(fromOptions.opencodePassword, "pw-opt");
  assert.equal(fromOptions.opencodeServiceFile, "C:/svc.json");
});

test("isPluginEnabled only disables on explicit false", () => {
  assert.equal(isPluginEnabled(undefined), true);
  assert.equal(isPluginEnabled({}), true);
  assert.equal(isPluginEnabled({ enabled: true }), true);
  assert.equal(isPluginEnabled({ enabled: false }), false);
});
