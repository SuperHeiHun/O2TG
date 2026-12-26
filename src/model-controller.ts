import { t } from "./i18n.ts";
import { createHash } from "node:crypto";
import { isChatAllowed, isUserAllowed } from "./config.ts";
import { TELEGRAM_POLL_QUESTION_LIMIT, truncateText } from "./format.ts";
import { formatModelLabel, formatModelOptionText, matchModels, modelKey, sameModel, toModelRef } from "./models.ts";
import { describeError } from "./telegram.ts";
import type { ModelInfo, ModelPollRecord, ModelRef, SessionRecord, TgMessage, TgPollAnswer } from "./types.ts";
import type { GatewayServices } from "./gateway-services.ts";

const RECENT_MODEL_POLL_COUNT = 5;
const MODEL_AMBIGUOUS_LIST_LIMIT = 10;

export class ModelController {
  private readonly services: GatewayServices;

  constructor(services: GatewayServices) {
    this.services = services;
  }

  // -- model switching (/M) -------------------------------------------------

  private modelName(model: ModelRef): string | undefined {
    return this.services.store.getRecentModels().find((item) => modelKey(item) === modelKey(model))?.name;
  }

  modelLabel(model: ModelRef): string {
    return formatModelLabel(model, this.modelName(model));
  }

  withModel(text: string, model?: ModelRef): string {
    if (!model) return text;
    const name = this.modelName(model)?.trim() || model.id;
    const line = t("model.label", name, model.providerID);
    const split = text.indexOf("\n");
    return split < 0 ? `${text}\n${line}` : `${text.slice(0, split)}\n${line}${text.slice(split)}`;
  }

  async handleModelCommand(owner: SessionRecord, chatId: number, threadId: number, args: string): Promise<void> {
    const query = args.trim();
    if (query) {
      await this.switchModelByQuery(owner, chatId, threadId, query);
      return;
    }
    await this.sendModelPoll(owner, chatId, threadId);
  }

  async handleModelList(owner: SessionRecord, action = "ml:list:0", messageId?: number, userId?: number): Promise<void> {
    const { chatId, threadId, sessionID } = owner;
    const render = async (text: string, inline_keyboard: { text: string; callback_data: string }[][]) => {
      if (messageId === undefined) {
        await this.services.safeSend(chatId, threadId, text, { replyMarkup: { inline_keyboard } });
      } else {
        try {
          await this.services.telegram.editMessageText(chatId, messageId, text, { inline_keyboard });
        } catch (error) {
          this.services.logger.warn("model.menu_edit_failed", { messageId, error: describeError(error) });
        }
      }
    };
    // Short stable keys keep callback_data below 64 bytes even with long model IDs.
    const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify([sessionID, ...parts])).digest("base64url").slice(0, 20);
    const refresh = [[{ text: t("model.refresh"), callback_data: "ml:list:0" }]];
    try {
      const models = (await this.services.opencode.listModels()).filter((model) => model.enabled !== false);
      if (!models.length) return await render(t("model.none"), refresh);
      const groups = new Map<string, ModelInfo[]>();
      for (const model of models) {
        if (!groups.has(model.providerID)) groups.set(model.providerID, []);
        groups.get(model.providerID)!.push(model);
      }
      const providers = [...groups.keys()].sort();
      const size = 10;
      const [, kind, token, pageArg] = action.split(":");
      const selected = kind === "pick" ? models.find(m => key(m.providerID, m.id) === token) : undefined;
      const provider = selected?.providerID ?? (kind === "group" ? providers.find(p => key(p) === token) : undefined);
      if (kind !== "list" && !provider) return await render(t("model.changed"), refresh);
      const items = provider ? groups.get(provider)! : [];
      let notice = "";
      if (selected) {
        const ok = await this.applyModelSwitch(owner, chatId, threadId, selected, { via: "menu", userId, name: selected.name });
        notice = ok ? t("model.success") : t("model.retry");
      }
      const buttons = provider ? items.map(m => ({
        text: `${owner.model?.providerID === provider && owner.model.id === m.id ? "✅ " : ""}${truncateText(m.name || m.id, 60)}`,
        callback_data: `ml:pick:${key(provider, m.id)}`,
      })) : providers.map(p => ({
        text: `${owner.model?.providerID === p ? "✅ " : ""}${truncateText(p, 48)} (${groups.get(p)!.length})`,
        callback_data: `ml:group:${key(p)}:0`,
      }));
      const pages = Math.ceil(buttons.length / size);
      const requested = selected ? Math.floor(items.indexOf(selected) / size) : Number(provider ? pageArg : token);
      const page = Number.isInteger(requested) && requested >= 0 && requested < pages ? requested : 0;
      const rows = buttons.slice(page * size, (page + 1) * size).map(b => [b]);
      const prefix = provider ? `ml:group:${key(provider)}` : "ml:list";
      const nav = [];
      if (page > 0) nav.push({ text: t("model.previous"), callback_data: `${prefix}:${page - 1}` });
      if (page + 1 < pages) nav.push({ text: t("model.next"), callback_data: `${prefix}:${page + 1}` });
      if (nav.length) rows.push(nav);
      if (provider) rows.push([{ text: t("model.back"), callback_data: `ml:list:${Math.floor(providers.indexOf(provider) / size)}` }]);
      const title = provider ? t("model.choose", provider) : t("model.provider");
      const current = owner.model ? t("model.current", this.modelLabel(owner.model)) : "";
      await render(`${notice}🧠 ${title} (${page + 1}/${pages})${current}`, rows);
    } catch (error) {
      await render(t("model.listFailed", truncateText(describeError(error), 300)), refresh);
    }
  }

  private async sendModelPoll(owner: SessionRecord, chatId: number, threadId: number): Promise<void> {
    const recent = this.services.store.getRecentModels().slice(0, RECENT_MODEL_POLL_COUNT);
    if (recent.length === 0) {
      await this.services.safeSend(chatId, threadId, t("model.noRecent"));
      return;
    }
    if (recent.length < 2) {
      const only = recent[0]!;
      await this.services.safeSend(
        chatId,
        threadId,
        t("model.oneRecent", formatModelLabel(only, only.name)),
      );
      return;
    }

    await this.closeModelPollsForRoot(owner.sessionID);

    const optionLabels = recent.map((model) => formatModelOptionText(model, model.name));
    const currentText = owner.model ? t("model.currentHint", this.modelLabel(owner.model)) : "";
    const question = truncateText(t("model.poll", currentText), TELEGRAM_POLL_QUESTION_LIMIT);
    let message: TgMessage;
    try {
      message = await this.services.telegram.sendPoll({
        chatId,
        threadId,
        question,
        options: optionLabels.map((text) => ({ text })),
        allowsMultipleAnswers: false,
        isAnonymous: false,
      });
    } catch (error) {
      this.services.logger.warn("model_poll.send_failed", { sessionID: owner.sessionID, error: describeError(error) });
      await this.services.safeSend(chatId, threadId, t("model.pollFailed", truncateText(describeError(error), 300)));
      return;
    }
    const pollId = message?.poll?.id;
    if (!pollId || typeof message.message_id !== "number") {
      this.services.logger.warn("model_poll.missing_id", { sessionID: owner.sessionID });
      return;
    }
    await this.services.store.saveModelPoll({
      pollId,
      chatId,
      threadId: message.message_thread_id ?? owner.threadId,
      messageId: message.message_id,
      rootSessionID: owner.sessionID,
      sessionID: owner.sessionID,
      models: recent.map((model) => toModelRef(model)),
      optionLabels,
      createdAt: this.services.now(),
    });
    this.services.logger.info("model_poll.created", { pollId, rootSessionID: owner.sessionID, options: recent.length });
  }

  /** Returns true when the poll belongs to the `/M` model flow (even if ignored). */
  async handleModelPollAnswer(pollId: string, answer: TgPollAnswer): Promise<boolean> {
    const record = this.services.store.getModelPoll(pollId);
    if (!record) return false;
    if (record.resolved === true) return true;

    const userId = answer.user?.id;
    if (!isUserAllowed(this.services.config, userId)) {
      this.services.logger.debug("model_poll.ignored_user", { pollId, userId });
      return true;
    }
    if (!isChatAllowed(this.services.config, record.chatId)) return true;

    const optionIds = Array.isArray(answer.option_ids) ? answer.option_ids : [];
    if (optionIds.length === 0) return true;
    const model = record.models[optionIds[0]!];
    if (!model) return true;

    // First valid vote wins: stop the poll before switching.
    await this.closeModelPoll(record);
    const target = this.services.store.getSession(record.sessionID) ?? this.services.store.getTopicOwner(record.sessionID);
    if (!target) {
      await this.services.safeSend(record.chatId, record.threadId, t("model.missing"));
      return true;
    }
    const owner = this.services.store.getTopicOwner(target.sessionID) ?? target;
    await this.applyModelSwitch(owner, record.chatId, record.threadId, toModelRef(model), { userId, via: "poll" });
    return true;
  }

  private async applyModelSwitch(
    owner: SessionRecord,
    chatId: number,
    threadId: number,
    model: ModelRef,
    context: { userId?: number | undefined; via: "poll" | "query" | "menu"; name?: string | undefined },
  ): Promise<boolean> {
    const ref = toModelRef(model);
    try {
      await this.services.opencode.switchModel(owner.sessionID, ref);
    } catch (error) {
      this.services.logger.warn("model.switch_failed", {
        sessionID: owner.sessionID,
        model: modelKey(ref),
        error: describeError(error),
      });
      if (context.via !== "menu") await this.services.safeSend(chatId, threadId, t("model.failed", truncateText(describeError(error), 300)));
      return false;
    }
    const name = context.name?.trim() || this.modelName(ref);
    if (!sameModel(owner.model, ref)) {
      owner.model = ref;
      owner.updatedAt = this.services.now();
      try {
        await this.services.store.saveSession(owner);
      } catch (error) {
        this.services.logger.warn("model.switch_save_failed", { sessionID: owner.sessionID, error: describeError(error) });
      }
    }
    try {
      await this.services.store.addRecentModel(ref, name, this.services.now());
    } catch (error) {
      this.services.logger.warn("model.recent_save_failed", { sessionID: owner.sessionID, error: describeError(error) });
    }
    if (context.via !== "menu") await this.services.safeSend(chatId, threadId, t("model.switched", formatModelLabel(ref, name)));
    this.services.logger.info("model.switched", {
      sessionID: owner.sessionID,
      model: modelKey(ref),
      via: context.via,
      userId: context.userId,
    });
    return true;
  }

  private async switchModelByQuery(owner: SessionRecord, chatId: number, threadId: number, query: string): Promise<void> {
    let models: ModelInfo[];
    try {
      models = await this.services.opencode.listModels();
    } catch (error) {
      this.services.logger.warn("model.list_failed", { error: describeError(error) });
      await this.services.safeSend(chatId, threadId, t("model.listFailed", truncateText(describeError(error), 300)));
      return;
    }
    const { exact, partial } = matchModels(models, query);
    const candidates = exact.length > 0 ? exact : partial;
    if (candidates.length === 0) {
      await this.services.safeSend(
        chatId,
        threadId,
        t("model.notFound", truncateText(query, 120)),
      );
      return;
    }
    if (candidates.length > 1) {
      const lines = [t("model.matches")];
      for (const model of candidates.slice(0, MODEL_AMBIGUOUS_LIST_LIMIT)) {
        lines.push(`• ${formatModelLabel(toModelRef(model), model.name)}`);
      }
      if (candidates.length > MODEL_AMBIGUOUS_LIST_LIMIT) {
        lines.push(t("model.more", candidates.length - MODEL_AMBIGUOUS_LIST_LIMIT));
      }
      await this.services.safeSend(chatId, threadId, truncateText(lines.join("\n"), 3500));
      return;
    }
    const match = candidates[0]!;
    await this.applyModelSwitch(owner, chatId, threadId, toModelRef(match), { via: "query", name: match.name });
  }

  private async closeModelPoll(record: ModelPollRecord): Promise<void> {
    if (record.resolved === true) return;
    try {
      await this.services.telegram.stopPoll(record.chatId, record.messageId);
    } catch (error) {
      this.services.logger.debug("telegram.stop_poll.failed", {
        chatId: record.chatId,
        messageId: record.messageId,
        error: describeError(error),
      });
    }
    record.resolved = true;
    try {
      await this.services.store.deleteModelPoll(record.pollId);
    } catch (error) {
      this.services.logger.warn("model_poll.delete_failed", { pollId: record.pollId, error: describeError(error) });
    }
  }

  private async closeModelPollsForRoot(rootSessionID: string): Promise<void> {
    for (const poll of this.services.store.listActiveModelPolls(rootSessionID)) {
      await this.closeModelPoll(poll);
    }
  }

  async closeModelPollsForSession(sessionID: string): Promise<void> {
    for (const poll of this.services.store.listActiveModelPolls()) {
      if (poll.rootSessionID === sessionID || poll.sessionID === sessionID) {
        await this.closeModelPoll(poll);
      }
    }
  }
}
