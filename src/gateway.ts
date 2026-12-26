import { withLanguage } from "./i18n.ts";
import { SessionCleanup } from "./session-cleanup.ts";
import { PermissionController } from "./permission-controller.ts";
import { FormController } from "./forms.ts";
import type { Logger } from "./logger.ts";
import { BotStore } from "./store.ts";
import { describeError } from "./telegram.ts";
import type { BotConfig, OpenCodeEvent, OpenCodePort, SessionRecord, StorageLike, TelegramPort, TgUpdate } from "./types.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";
import { ModelController } from "./model-controller.ts";
import { RetryController } from "./retry-controller.ts";
import { SessionController } from "./session-controller.ts";
import { ExecutionController } from "./execution-controller.ts";
import { MessageSender } from "./message-sender.ts";
import { SettingsController } from "./settings-controller.ts";
import { SteeringController } from "./steering-controller.ts";
import { UpdateRouter } from "./update-router.ts";
import { EventRouter } from "./event-router.ts";
import { withTopicRecovery } from "./topic-recovery.ts";
import { TurnOutput } from "./turn-output.ts";

export interface GatewayOptions {
  config: BotConfig;
  telegram: TelegramPort;
  opencode: OpenCodePort;
  storage: StorageLike;
  logger: Logger;
  now?: () => number;
  botUsername?: string;
  /** Injectable sleep used while retrying `/edit` revert staging. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Orchestrates OpenCode events and Telegram updates:
 * topics per session, mirrored text/tool activity, forms, retry polls and steering.
 *
 * Every public entry point (`handleUpdate`, `handleEvent`, timers) is serialized
 * through one queue so state mutations never interleave.
 */
export class Gateway {
  private readonly logger: Logger;
  private readonly store: BotStore;
  private readonly forms: FormController;

  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private botUsername?: string;
  private readonly settings: SettingsController;
  private readonly updates: UpdateRouter;
  private readonly events: EventRouter;
  private readonly execution: ExecutionController;

  constructor(options: GatewayOptions) {
    const { config, opencode, logger, storage, now = Date.now } = options;
    this.logger = logger;
    this.store = new BotStore(storage);
    const telegram = withTopicRecovery({
      config, opencode, logger, now, store: this.store, telegram: options.telegram,
      moved: (rootID, chatId, oldThread, newThread) => {
        this.forms.moveTopic(rootID, chatId, oldThread, newThread);
        const pending = permissions.detachTopic(chatId, oldThread);
        if (pending.size) void this.enqueue(async () => {
          for (const id of pending) {
            const record = this.store.getSession(id);
            if (record) await permissions.sync(record);
          }
        });
      },
    });
    const globalSettings: GlobalBotSettings = { tools: {}, silentToolNotifications: false, silentShellNotifications: true, showTps: true };
    const turns = new TurnOutput(this.store, logger, options.telegram);
    const output = turns.wrap(telegram);
    const sender = new MessageSender({ telegram: output, logger, globalSettings });
    const regular = new MessageSender({ telegram, logger, globalSettings });
    const safeSend = regular.safeSend.bind(regular);
    this.settings = new SettingsController({ storage, globalSettings, logger, safeSend, telegram, language: config.language });
    this.botUsername = options.botUsername ? options.botUsername.replace(/^@/, "").toLowerCase() : undefined;
    this.forms = new FormController({
      config,
      port: opencode,
      telegram: output,
      store: this.store,
      logger,
      now,
      enqueue: (task) => this.enqueue(task),
    });
    const services: GatewayServices = { config, telegram, opencode, logger, now, store: this.store, safeSend };
    const task = { ...services, telegram: output, safeSend: sender.safeSend.bind(sender) };
    const forms = this.forms;
    const permissions = new PermissionController(task);
    const cleanup = new SessionCleanup({ ...services, forms, permissions });
    const models = new ModelController(services);
    // Cross-controller callbacks run only after construction, inside the gateway queue.
    const retries = new RetryController({
      ...task,
      sessionTreeIDs: (id) => cleanup.sessionTreeIDs(id),
      cancelPendingForms: (...args) => cleanup.cancelPendingForms(...args),
      rejectPendingPermissions: (ids) => cleanup.rejectPendingPermissions(ids),
      beginPrompt: (...args) => this.execution.beginPrompt(...args),
    });
    const sessions = new SessionController({
      ...services,
      forms: this.forms,
      processEvent: (event) => this.events.processEvent(event),
      clearExecution: (...args) => this.execution.clearExecution(...args),
      closeRetryPollsForSession: (...args) => retries.closeRetryPollsForSession(...args),
      closeModelPollsForSession: (...args) => models.closeModelPollsForSession(...args),
    });
    this.execution = new ExecutionController({
      ...task, turns, sendUserMirror: safeSend,
      settings: () => globalSettings,
      observeTool: name => this.settings.observeTool(name),
      enqueue: this.enqueue.bind(this),
      safeSendRich: sender.safeSendRich.bind(sender),
      safeSendShell: sender.safeSendShell.bind(sender),
      recordForEvent: (...args) => sessions.recordForEvent(...args),
      closeRetryPollsForExecution: (...args) => retries.closeRetryPollsForExecution(...args),
      sendRetryPoll: (...args) => retries.sendRetryPoll(...args),
      withModel: (...args) => models.withModel(...args),
    });
    const execution = this.execution;
    const steering = new SteeringController({
      ...services, cleanup, retries, execution, turns,
      sleep: options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
    });
    this.updates = new UpdateRouter({
      ...services, forms, models, retries, execution, steering, cleanup, permissions, sessions,
      settings: this.settings,
      botUsername: () => this.botUsername,
    });
    this.events = new EventRouter({ ...services, forms, sessions, execution, permissions });
  }

  // -- lifecycle ------------------------------------------------------------

  async init(): Promise<void> {
    await this.store.load();
    await this.settings.load();
    await withLanguage(this.settings.language, () => this.updates.registerCommands());
    this.logger.info("gateway.ready", { sessions: this.store.listSessions().length });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.execution.shutdown();
    await this.forms.shutdown();
  }

  setBotUsername(username: string | undefined): void {
    const clean = username?.trim().replace(/^@/, "").toLowerCase();
    if (clean) this.botUsername = clean;
  }

  getOffset(): number | undefined {
    return this.store.getOffset();
  }

  async setOffset(offset: number): Promise<void> {
    await this.store.setOffset(offset);
  }

  // -- serialized queue -----------------------------------------------------

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.closed) return;
      try {
        await withLanguage(this.settings.language, task);
      } catch (error) {
        this.logger.error("gateway.task.failed", { error: describeError(error) });
      }
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  handleUpdate(update: TgUpdate): Promise<void> {
    return this.enqueue(() => this.updates.processUpdate(update));
  }

  handleEvent(event: OpenCodeEvent): Promise<void> {
    return this.enqueue(() => this.events.processEvent(event));
  }

  /** Wait until queued work, tool flush timers and form timers have settled. */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.enqueue(async () => {});
      if (!this.execution.hasPendingFlushTimers()) {
        await this.forms.waitForIdle(Math.max(50, deadline - Date.now()));
        if (!this.execution.hasPendingFlushTimers()) {
          await this.enqueue(async () => {});
          return;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
  }

  buildStatusText(record: SessionRecord, chatId: number, threadId: number): string {
    return withLanguage(this.settings.language, () => this.updates.buildStatusText(record, chatId, threadId));
  }
}
