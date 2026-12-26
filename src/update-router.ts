import { stat } from "node:fs/promises";
import path from "node:path";
import type { SessionController } from "./session-controller.ts";
import type { SessionCleanup } from "./session-cleanup.ts";
import { contextUsage } from "./context-usage.ts";
import type { PermissionController } from "./permission-controller.ts";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import { buildTopicName, formatStatsLines, truncateText } from "./format.ts";
import type { FormController } from "./forms.ts";
import { describeError } from "./telegram.ts";
import type { SessionRecord, TgCallbackQuery, TgPollAnswer, TgUpdate } from "./types.ts";
import { asString } from "./event-payload.ts";
import type { GatewayServices } from "./gateway-services.ts";
import type { ModelController } from "./model-controller.ts";
import type { RetryController } from "./retry-controller.ts";
import type { ExecutionController } from "./execution-controller.ts";
import type { SettingsController } from "./settings-controller.ts";
import type { SteeringController } from "./steering-controller.ts";

const GENERAL_TOPIC_THREAD_ID = 1;

function helpText(): string {
  return [
    "🤖 OpenCode Telegram Bot",
    "直接在本话题发送文字：会打断 OpenCode 当前执行并把消息发给它（steer）。",
    "",
    "命令：",
    "/new <工作区绝对路径> 创建新会话和话题",
    "/status 查看当前会话状态",
    "/compact 压缩当前会话上下文",
    "/modellist 按提供商选择并切换模型",
    "/stop 停止当前执行（含子代理）",
    "/M 用投票切换最近使用的模型；/M <模型名或 ID> 直接切换",
    "/edit 打断当前执行并回退到上一条用户消息",
    "/skip 跳过可选表单字段",
    "/done 立即提交多选并完成表单",
    "/cancel 取消当前表单",
    "/help 显示本帮助",
    "在 General 话题使用 /settings 调整 Bot 全局工具静默通知与 TPS 显示。",
    "",
    "投票/表单：单选直接点选；多选选好后稍等自动提交，或发送 /done 立即提交。",
    "Shell 命令的开始/结束会以静默消息通知；助手回复使用 Rich Messages 渲染（可在配置中关闭）。",
  ].join("\n");
}

interface Services extends GatewayServices {
  sessions: SessionController;
  permissions: PermissionController;
  forms: FormController;
  settings: SettingsController;
  models: ModelController;
  retries: RetryController;
  execution: ExecutionController;
  cleanup: SessionCleanup;
  steering: SteeringController;
  botUsername: () => string | undefined;
}

export class UpdateRouter {
  private readonly awaitingDirectory = new Map<string, number>();
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  async registerCommands(): Promise<void> {
    try {
      await this.services.telegram.setMyCommands([
        { command: "start", description: "开始使用 / 查看帮助" },
        { command: "new", description: "指定工作区目录创建新会话" },
        { command: "help", description: "查看帮助" },
        { command: "status", description: "查看会话状态" },
        { command: "settings", description: "在 General 话题调整 Bot 全局设置" },
        { command: "compact", description: "压缩会话上下文" },
        { command: "modellist", description: "按提供商选择并切换模型" },
        { command: "model", description: "切换模型" },
        { command: "stop", description: "停止当前执行" },
        { command: "edit", description: "回退到上一条用户消息" },
      ]);
    } catch (error) {
      this.services.logger.warn("telegram.commands.register_failed", { error: describeError(error) });
    }
  }

  // -- Telegram updates -----------------------------------------------------

  async processUpdate(update: TgUpdate): Promise<void> {
    if (!update) return;
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message) {
      await this.handleMessage(update.message);
      return;
    }
    if (update.poll_answer) {
      await this.handlePollAnswer(update.poll_answer);
      return;
    }
  }

  private async handleMessage(message: NonNullable<TgUpdate["message"]>): Promise<void> {
    const chatId = message.chat?.id;
    const userId = message.from?.id;
    const threadId = message.message_thread_id ?? (message.is_topic_message || message.chat?.is_forum ? GENERAL_TOPIC_THREAD_ID : undefined);
    if (typeof chatId !== "number") return;
    if (message.from?.is_bot === true) return;
    if (!isChatAllowed(this.services.config, chatId)) {
      this.services.logger.debug("tg.message.chat_ignored", { chatId });
      return;
    }
    if (!isUserAllowed(this.services.config, userId)) {
      this.services.logger.debug("tg.message.user_ignored", { chatId, userId });
      return;
    }
    if (message.poll) return;
    const photo = message.photo?.length ? message.photo.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b) : undefined;
    const image = photo ?? (message.document?.mime_type?.startsWith("image/") ? message.document : undefined);
    const text = message.text?.trim() ?? "";
    if (!text && !image) return;

    if (threadId === GENERAL_TOPIC_THREAD_ID && /^\/settings(?:@[^\s]+)?(?:\s+([\s\S]*))?$/i.test(text)) {
      await this.services.settings.handleSettings(chatId, threadId);
      return;
    }
    if (typeof threadId !== "number") return;

    const record = this.services.store.getByThread(chatId, threadId);
    if (!image && text && userId !== undefined && (record || threadId === GENERAL_TOPIC_THREAD_ID)) {
      if (await this.handleNewSession(chatId, threadId, userId, text)) return;
    }
    if (!record) {
      this.services.logger.debug("tg.message.unknown_thread", { chatId, threadId });
      return;
    }

    if (image) {
      if (threadId === GENERAL_TOPIC_THREAD_ID) return;
      let attachment;
      try {
        if (!this.services.telegram.downloadImage) throw new Error("Image download unavailable");
        attachment = await this.services.telegram.downloadImage(image.file_id);
      } catch {
        await this.services.safeSend(chatId, threadId, "⚠️ 无法读取图片，请发送不超过 10 MiB 的 JPEG、PNG、WebP 或 GIF 图片。");
        return;
      }
      await this.services.steering.steerRoot(record, message.caption?.trim() || "请分析这张图片。", userId, message.message_id, chatId, threadId, attachment);
      return;
    }

    // Commands first.
    const commandMatch = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text);
    if (commandMatch) {
      const mention = commandMatch[2]?.toLowerCase();
      if (mention && this.services.botUsername() && mention !== this.services.botUsername()) {
        this.services.logger.debug("tg.message.other_bot_command", { chatId, threadId, mention });
        return;
      }
      const command = commandMatch[1]!.toLowerCase();
      if (await this.handleCommand(command, record, chatId, threadId, commandMatch[3] ?? "")) return;
    }

    // A pending form that expects free text (or accepts custom answers) takes priority.
    if (await this.services.forms.handleText(chatId, threadId, text, userId)) return;

    await this.services.steering.steerRoot(record, text, userId, message.message_id, chatId, threadId);
  }

  /** Returns true when the command was recognized and fully handled. */
  private async handleNewSession(chatId: number, threadId: number, userId: number, text: string): Promise<boolean> {
    const key = `${chatId}:${threadId}:${userId}`;
    const now = this.services.now();
    const match = /^\/(new|cancel)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(text);
    const waiting = this.awaitingDirectory.has(key);
    if (!waiting && match?.[1]?.toLowerCase() !== "new") return false;
    if (match?.[2] && match[2].toLowerCase() !== this.services.botUsername()) return true;
    const send = (message: string) => this.services.safeSend(chatId, threadId, message);
    if (match?.[1]?.toLowerCase() === "cancel") {
      this.awaitingDirectory.delete(key);
      await send("已取消新建会话。");
      return true;
    }
    if (!match && /^\/(stop|status|help|start|edit|compact|model|modellist|m|done|skip)(?:@\w+)?(?:\s|$)/i.test(text)) return false;
    if (!match && now >= this.awaitingDirectory.get(key)!) {
      this.awaitingDirectory.delete(key);
      await send("新建会话已超时，请重新发送 /new。");
      return true;
    }
    const input = match ? match[3]?.trim() : text;
    if (!input) {
      if (await send("📁 请输入 OpenCode 所在机器上已存在的工作区绝对路径（5 分钟内有效），或发送 /cancel 取消。")) {
        this.awaitingDirectory.set(key, now + 300_000);
      }
      return true;
    }
    const directory = input.replace(/^(["'])(.*)\1$/, "$2");
    const absolute = process.platform === "win32" ? /^[a-z]:[\\/]/i.test(directory) : path.isAbsolute(directory);
    if (!absolute || /[\r\n\0]/.test(directory) || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
      await send(`⚠️ 请指定已存在的工作区绝对路径。${waiting ? "请重新输入，或发送 /cancel 取消。" : "用法：/new <目录>"}`);
      return true;
    }
    this.awaitingDirectory.delete(key);
    let session;
    try {
      if (!this.services.opencode.createSession) throw new Error("session.create unavailable");
      session = await this.services.opencode.createSession(directory);
    } catch {
      await send("⚠️ OpenCode 创建会话失败，请检查工作区访问权限。");
      return true;
    }
    try {
      await this.services.sessions.handleSessionCreated({
        type: "session.created", data: { sessionID: session.id, title: session.title, location: { directory } },
      });
      const topic = this.services.store.getSession(session.id);
      await send(`✅ 已创建新会话，请前往话题：${topic?.topicName ?? session.id}`);
    } catch {
      await send(`⚠️ 会话 ${session.id} 已创建，但话题绑定失败，请检查机器人管理话题权限。`);
    }
    return true;
  }

  private async handleCommand(
    command: string,
    record: SessionRecord,
    chatId: number,
    threadId: number,
    args = "",
  ): Promise<boolean> {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    switch (command) {
      case "help":
      case "start":
        await this.services.safeSend(chatId, threadId, helpText());
        return true;
      case "status":
        await this.services.safeSend(chatId, threadId, this.buildStatusText(record, chatId, threadId, await contextUsage(this.services.opencode, owner)));
        return true;
      case "compact":
        try {
          await this.services.opencode.compact(owner.sessionID);
          await this.services.safeSend(chatId, threadId, "🗜️ 已请求压缩会话上下文；OpenCode 会在合适的步骤边界执行摘要。");
        } catch (error) {
          await this.services.safeSend(chatId, threadId, `⚠️ 压缩请求失败：${truncateText(describeError(error), 300)}`);
        }
        return true;
      case "modellist":
        await this.services.models.handleModelList(owner);
        return true;
      case "stop": {
        const rootID = owner.sessionID;
        const tree = this.services.cleanup.sessionTreeIDs(rootID);
        await this.services.cleanup.cancelPendingForms(tree, "用户请求停止，已取消表单");
        await this.services.cleanup.rejectPendingPermissions(tree);
        let firstError: unknown;
        let failed = false;
        for (const sessionID of tree) {
          try {
            await this.services.opencode.interrupt(sessionID);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
            this.services.logger.debug("gateway.stop.interrupt_failed", { sessionID, error: describeError(error) });
          }
        }
        if (failed) {
          this.services.logger.warn("gateway.stop.failed", { sessionID: rootID, error: describeError(firstError) });
          await this.services.safeSend(chatId, threadId, `⚠️ 停止失败：${truncateText(describeError(firstError), 300)}`);
        } else {
          await this.services.safeSend(chatId, threadId, "⏹ 已请求停止当前执行。");
        }
        return true;
      }
      case "model":
      case "m":
        await this.services.models.handleModelCommand(owner, chatId, threadId, args);
        return true;
      case "edit":
        await this.services.steering.handleEditCommand(owner, chatId, threadId);
        return true;
      case "skip":
      case "done":
      case "cancel": {
        const handled = await this.services.forms.handleCommand(chatId, threadId, command);
        if (!handled) await this.services.safeSend(chatId, threadId, "ℹ️ 当前没有等待回答的表单。");
        return true;
      }
      default:
        // Unknown slash commands are treated as ordinary text.
        return false;
    }
  }

  private async handleCallbackQuery(query: TgCallbackQuery): Promise<void> {
    try {
      const message = query.message;
      const chatId = message?.chat?.id;
      const threadId = message?.message_thread_id ?? (message?.is_topic_message || message?.chat?.is_forum ? GENERAL_TOPIC_THREAD_ID : undefined);
      const userId = query.from?.id;
      if (query.data?.startsWith("ml:") && message && typeof chatId === "number" && threadId &&
          threadId !== GENERAL_TOPIC_THREAD_ID && !query.from?.is_bot && isChatAllowed(this.services.config, chatId) && isUserAllowed(this.services.config, userId)) {
        const record = this.services.store.getByThread(chatId, threadId);
        if (record) await this.services.models.handleModelList(this.services.store.getTopicOwner(record.sessionID) ?? record, query.data, message.message_id, userId);
        return;
      }
      const key = query.data?.startsWith("settings:") ? query.data.slice("settings:".length) : undefined;
      if (
        typeof chatId === "number" &&
        threadId === GENERAL_TOPIC_THREAD_ID &&
        isChatAllowed(this.services.config, chatId) &&
        isUserAllowed(this.services.config, userId) &&
        (key === "silentToolNotifications" || key === "silentShellNotifications" || key === "showTps")
      ) {
        await this.services.settings.handleSettings(chatId, threadId, key);
      }
    } finally {
      try {
        await this.services.telegram.answerCallbackQuery(query.id);
      } catch (error) {
        this.services.logger.debug("telegram.callback.answer_failed", { error: describeError(error) });
      }
    }
  }

  private async handlePollAnswer(answer: TgPollAnswer): Promise<void> {
    const pollId = asString(answer?.poll_id);
    if (!pollId) return;
    if (await this.services.permissions.answer(answer)) return;
    if (await this.services.retries.handleRetryPollAnswer(pollId, answer)) return;
    if (await this.services.models.handleModelPollAnswer(pollId, answer)) return;
    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    await this.services.forms.handlePollAnswer(pollId, optionIds, answer.user?.id);
  }

  // -- status / helpers -----------------------------------------------------

  buildStatusText(record: SessionRecord, chatId: number, threadId: number, usage?: string): string {
    const owner = this.services.store.getTopicOwner(record.sessionID) ?? record;
    const lines: string[] = ["📊 会话状态"];
    lines.push(`会话: ${record.title || "(未命名)"} · ${record.sessionID}`);
    if (record.kind === "child") {
      lines.push(`子代理: ${record.agent || "subagent"}（归属话题 ${owner.sessionID}）`);
    } else {
      lines.push(`话题: ${record.topicName || buildTopicName(record.title, record.sessionID, this.services.config.maxTopicNameLength)}`);
    }
    if (owner.agent) lines.push(`代理: ${owner.agent}`);
    if (owner.model) lines.push(`模型: ${this.services.models.modelLabel(owner.model)}`);
    if (usage) lines.push(`上下文: ${usage}`);
    if (owner.directory) lines.push(`目录: ${owner.directory}`);
    const exec = this.services.execution.getExecution(owner.sessionID);
    lines.push(`执行: ${exec ? "进行中" : "空闲"}`);
    if (exec) {
      const statLines = formatStatsLines(exec.stats);
      if (statLines.length > 0) lines.push(...statLines);
    }
    const activeForms = this.services.forms.activeFormsInThread(chatId, threadId);
    lines.push(`待回答表单: ${activeForms.length > 0 ? activeForms.map((form) => form.title).join("、") : "无"}`);
    const retries = this.services.store.listActiveRetryPolls(owner.sessionID);
    lines.push(`待处理重试: ${retries.length > 0 ? `${retries.length} 个` : "无"}`);
    return lines.join("\n");
  }
}
