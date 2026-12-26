import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import { isPluginEnabled, loadOptions, readConfig } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { defaultLanguage } from "./i18n.ts";
import { createLogger, type Logger } from "./logger.ts";
import { CtxOpenCodePort, OpenCodeFormsClient, type PluginCtxLike } from "./opencode.ts";
import { defaultSleep, describeError, isAbortError, TelegramClient, TelegramPoller } from "./telegram.ts";
import type { BotConfig, OpenCodeEvent, StorageLike } from "./types.ts";

const SINGLETON_KEY = Symbol.for("opencode-telegram-bot.singleton");
const DEFAULT_LOG_FILE = path.join(os.tmpdir(), "opencode-telegram-bot.log");
const SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".json"]);

/**
 * Content fingerprint of the compiled plugin directory. OpenCode hot-reloads
 * local plugins by re-importing the module graph, once per location; a runtime
 * created from an older build must be replaced instead of reused, while
 * re-imports of the same build share one runtime. A module-level symbol cannot
 * identify the build because each location gets its own module evaluation, so
 * the fingerprint is computed from disk.
 */
function computeBuildId(): string {
  try {
    const root = path.dirname(fileURLToPath(import.meta.url));
    const files: Array<{ relative: string; bytes: Buffer }> = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
        files.push({ relative: path.relative(root, fullPath).split(path.sep).join("/"), bytes: readFileSync(fullPath) });
      }
    };
    walk(root);
    files.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
    const hash = createHash("sha256");
    for (const file of files) {
      hash.update(file.relative);
      hash.update("\0");
      hash.update(file.bytes);
      hash.update("\0");
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return "unknown";
  }
}

const BUILD_ID = computeBuildId();

type HostContext = Plugin.Context;

interface Runtime {
  buildId: string;
  refs: number;
  contexts: Map<string, number>;
  gateway: Gateway;
  telegram: TelegramClient;
  poller: TelegramPoller;
  eventAbort?: AbortController;
  eventTask?: Promise<void>;
  stopPromise?: Promise<void>;
}

function singletonSlot(): Record<symbol, Runtime | undefined> {
  return globalThis as unknown as Record<symbol, Runtime | undefined>;
}

function adaptStorage(storage: HostContext["storage"]): StorageLike {
  return {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value as Parameters<typeof storage.set>[1]),
    remove: (key) => storage.remove(key),
    scan: async (options) => {
      const result = await storage.scan({
        prefix: options.prefix,
        ...(options.after !== undefined ? { after: options.after } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      return {
        entries: result.entries.map((entry) => ({ key: entry.key, value: entry.value })),
        ...(result.next !== undefined ? { next: result.next } : {}),
      };
    },
  };
}

function createRuntime(ctx: HostContext, config: BotConfig, logger: Logger): Runtime {
  const formsClient = new OpenCodeFormsClient({
    ...(config.opencodeUrl ? { url: config.opencodeUrl } : {}),
    ...(config.opencodePassword ? { password: config.opencodePassword } : {}),
    ...(config.opencodeServiceFile ? { serviceFile: config.opencodeServiceFile } : {}),
    logger,
  });
  const port = new CtxOpenCodePort(ctx as unknown as PluginCtxLike, formsClient, logger);
  const telegram = new TelegramClient({
    token: config.botToken,
    apiBaseUrl: config.apiBaseUrl,
    logger,
  });
  const gateway = new Gateway({
    config,
    telegram,
    opencode: port,
    storage: adaptStorage(ctx.storage),
    logger,
  });
  const poller = new TelegramPoller({
    client: telegram,
    offset: {
      get: async () => gateway.getOffset(),
      set: async (offset) => {
        await gateway.setOffset(offset);
      },
    },
    onUpdate: (update) => gateway.handleUpdate(update),
    logger,
    pollTimeoutSec: config.pollTimeoutSec,
  });
  return { buildId: runtimeId(config), refs: 0, contexts: new Map(), gateway, telegram, poller };
}

function runtimeId(config: BotConfig): string {
  return `${BUILD_ID}:${config.language ?? defaultLanguage}`;
}

async function runEventLoop(gateway: Gateway, ctx: HostContext, logger: Logger, signal: AbortSignal): Promise<void> {
  let attempt = 0;
  while (!signal.aborted) {
    try {
      const stream = ctx.event.subscribe({ signal });
      for await (const raw of stream) {
        if (signal.aborted) break;
        attempt = 0;
        await gateway.handleEvent(raw as unknown as OpenCodeEvent);
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) break;
      logger.warn("event.stream.failed", { error: describeError(error) });
    }
    if (signal.aborted) break;
    attempt += 1;
    const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
    logger.info("event.stream.reconnect", { delayMs });
    try {
      await defaultSleep(delayMs, signal);
    } catch {
      break;
    }
  }
}

function startRuntime(runtime: Runtime, ctx: HostContext, logger: Logger): void {
  runtime.poller.start();
  const abort = new AbortController();
  runtime.eventAbort = abort;
  runtime.eventTask = runEventLoop(runtime.gateway, ctx, logger, abort.signal).catch((error) => {
    if (!abort.signal.aborted) logger.warn("event.loop.stopped", { error: describeError(error) });
  });
  void runtime.telegram
    .getMe()
    .then((me) => {
      if (me && typeof me.username === "string" && me.username) runtime.gateway.setBotUsername(me.username);
    })
    .catch((error) => {
      logger.warn("telegram.get_me.failed", { error: describeError(error) });
    });
}

async function stopRuntime(runtime: Runtime): Promise<void> {
  if (runtime.stopPromise) return runtime.stopPromise;
  runtime.stopPromise = (async () => {
    runtime.eventAbort?.abort();
    try {
      await runtime.poller.stop();
    } catch {
      // Ignore errors during shutdown.
    }
    if (runtime.eventTask) {
      try {
        await runtime.eventTask;
      } catch {
        // Ignore errors during shutdown.
      }
    }
    try {
      await runtime.gateway.shutdown();
    } catch {
      // Ignore errors during shutdown.
    }
  })();
  return runtime.stopPromise;
}

let creating: Promise<Runtime> | undefined;

/**
 * One gateway + one Telegram poller + one OpenCode event subscription are
 * shared across all plugin locations in this process; the last cleanup stops them.
 */
async function acquireRuntime(ctx: HostContext, config: BotConfig, logger: Logger): Promise<Runtime> {
  const slot = singletonSlot();
  const existing = slot[SINGLETON_KEY];
  if (existing && existing.buildId === runtimeId(config)) return existing;
  if (!creating) {
    creating = (async () => {
      const runtime = createRuntime(ctx, config, logger);
      await runtime.gateway.init();
      const current = slot[SINGLETON_KEY];
      if (current && current !== runtime && current.buildId === runtime.buildId) {
        // Another module instance of the same build finished creating first.
        void stopRuntime(runtime);
        return current;
      }
      slot[SINGLETON_KEY] = runtime;
      if (current && current !== runtime) {
        // The plugin files changed (hot reload): retire the runtime created
        // from the previous build. Its outstanding cleanups still call
        // releaseRuntime(previous, ...), which is idempotent and only clears
        // the slot if it still points at that runtime.
        logger.info("plugin.runtime.replaced", {
          previousRefs: current.refs,
          previousBuildId: current.buildId,
          buildId: runtime.buildId,
        });
        void stopRuntime(current);
      }
      startRuntime(runtime, ctx, logger);
      return runtime;
    })().finally(() => {
      creating = undefined;
    });
  }
  return creating;
}

async function releaseRuntime(runtime: Runtime, locationKey: string): Promise<void> {
  runtime.refs = Math.max(0, runtime.refs - 1);
  const remainingAtLocation = (runtime.contexts.get(locationKey) ?? 0) - 1;
  if (remainingAtLocation > 0) runtime.contexts.set(locationKey, remainingAtLocation);
  else runtime.contexts.delete(locationKey);
  if (runtime.refs > 0) return;
  const slot = singletonSlot();
  if (slot[SINGLETON_KEY] === runtime) delete slot[SINGLETON_KEY];
  await stopRuntime(runtime);
}

export default Plugin.define({
  id: "telegram-bot",

  async setup(ctx) {
    if (!isPluginEnabled(ctx.options)) return;
    const options = loadOptions(ctx.options);
    if (!isPluginEnabled(options)) return;

    const logger = createLogger({ logLevel: options.logLevel, logFile: options.logFile }, DEFAULT_LOG_FILE);
    let config: BotConfig;
    try {
      config = readConfig(options, process.env);
    } catch (error) {
      logger.error("config.invalid", { error: describeError(error) });
      throw error;
    }

    const locationKey = typeof ctx.location?.directory === "string" ? ctx.location.directory : "";
    logger.info("plugin.setup", {
      location: locationKey,
      chatId: config.chatId,
      allowedUsers: config.allowedUserIds.size,
      allowAllUsers: config.allowAllUsers,
      syncActiveOnConnect: config.syncActiveOnConnect,
    });

    const runtime = await acquireRuntime(ctx, config, logger);
    runtime.refs += 1;
    runtime.contexts.set(locationKey, (runtime.contexts.get(locationKey) ?? 0) + 1);
    logger.info("plugin.attached", { location: locationKey, refs: runtime.refs });

    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await releaseRuntime(runtime, locationKey);
      logger.info("plugin.detached", { location: locationKey });
    };
  },
});
