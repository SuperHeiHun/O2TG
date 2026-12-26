import { defaultLanguage, t, withLanguage, type Language } from "./i18n.ts";
import type { Logger } from "./logger.ts";
import { describeError } from "./telegram.ts";
import type { StorageLike } from "./types.ts";
import { asRecord } from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";
import { builtins, toolRule, toolToken, type ToolMode } from "./tool-settings.ts";
import { truncateText } from "./format.ts";

const GLOBAL_SETTINGS_KEY = "tg/global-settings";

interface Services {
  telegram: GatewayServices["telegram"];
  language?: Language;
  storage: StorageLike;
  globalSettings: GlobalBotSettings;
  logger: Logger;
  safeSend: GatewayServices["safeSend"];
}

export class SettingsController {
  private readonly services: Services;
  private selectedLanguage?: Language;
  private readonly names = new Set(builtins);

  observeTool(name: string) {
    this.names.add(name.toLowerCase());
  }

  get language(): Language {
    return this.selectedLanguage ?? this.services.language ?? defaultLanguage;
  }

  constructor(services: Services) {
    this.services = services;
  }

  async load(): Promise<void> {
    try {
      const saved = asRecord(await this.services.storage.get(GLOBAL_SETTINGS_KEY));
      if (saved.language === "en-US" || saved.language === "zh-CN") this.selectedLanguage = saved.language;
      if (typeof saved.silentToolNotifications === "boolean") this.services.globalSettings.silentToolNotifications = saved.silentToolNotifications;
      if (typeof saved.silentShellNotifications === "boolean") this.services.globalSettings.silentShellNotifications = saved.silentShellNotifications;
      if (typeof saved.showTps === "boolean") this.services.globalSettings.showTps = saved.showTps;
      if (typeof saved.sendAll === "boolean") this.services.globalSettings.sendAll = saved.sendAll;
      const tools = Object.create(null) as GlobalBotSettings["tools"];
      for (const [name, raw] of Object.entries(asRecord(saved.tools))) {
        const rule = asRecord(raw);
        if (typeof rule.send !== "boolean" && typeof rule.silent !== "boolean") continue;
        this.observeTool(name);
        tools[name.toLowerCase()] = {
          ...(typeof rule.send === "boolean" ? { send: rule.send } : {}),
          ...(typeof rule.silent === "boolean" ? { silent: rule.silent } : {}),
        };
      }
      this.services.globalSettings.tools = tools;
    } catch (error) {
      this.services.logger.warn("settings.load_failed", { error: describeError(error) });
    }
  }

  async change(chatId: number, messageId: number, key: string): Promise<string | undefined> {
    const current = this.services.globalSettings;
    const next = { ...current, tools: { ...current.tools } };
    let language = this.selectedLanguage;
    const match = /^(send|silent):(\d{1,6})(?::(on|off|[\w-]{18}))?$/.exec(key);
    const mode = match?.[1] as ToolMode | undefined;
    const page = Number(match?.[2] ?? 0);
    const action = match?.[3];
    if (key === "home" || (mode && !action)) return this.edit(chatId, messageId, mode, page);
    if (key === "zh-CN" || key === "en-US") language = key;
    else if (key === "showTps" || key === "silentToolNotifications" || key === "silentShellNotifications") next[key] = !next[key];
    else if (mode && (action === "on" || action === "off")) {
      if (mode === "send") next.sendAll = action === "on";
      else next.silentToolNotifications = next.silentShellNotifications = action === "on";
      for (const [name, rule] of Object.entries(current.tools)) {
        const copy = { ...rule };
        delete copy[mode];
        if (Object.keys(copy).length) next.tools[name] = copy;
        else delete next.tools[name];
      }
    } else if (mode && action) {
      const name = [...this.names].find(n => toolToken(n) === action);
      if (!name) return t("settings.stale");
      next.tools = { ...next.tools, [name]: { ...next.tools[name], [mode]: !toolRule(current, name)[mode] } };
    } else return;
    try {
      await this.services.storage.set(GLOBAL_SETTINGS_KEY, language ? { ...next, language } : next);
    } catch (error) {
      this.services.logger.warn("settings.save_failed", { error: describeError(error) });
      return t("settings.failed");
    }
    Object.assign(this.services.globalSettings, next);
    this.selectedLanguage = language;
    return this.edit(chatId, messageId, mode, page);
  }

  private async edit(chatId: number, messageId: number, mode?: ToolMode, page = 0): Promise<string | undefined> {
    const { text, replyMarkup } = withLanguage(this.language, () => mode ? this.toolMenu(mode, page) : this.menu());
    try {
      await this.services.telegram.editMessageText(chatId, messageId, text, replyMarkup);
    } catch (error) {
      if (/message is not modified/i.test(describeError(error))) return;
      this.services.logger.warn("settings.edit_failed", { error: describeError(error) });
      return withLanguage(this.language, () => t("settings.editFailed"));
    }
  }

  async handleSettings(chatId: number, threadId: number): Promise<void> {
    const { text, replyMarkup } = this.menu();
    await this.services.safeSend(chatId, threadId, text, { replyMarkup });
  }

  private toolMenu(mode: ToolMode, requested: number) {
    const names = [...this.names];
    const pages = Math.ceil(names.length / 10);
    const page = Math.min(requested, pages - 1);
    const button = (text: string, key: string) => ({ text, callback_data: `settings:${key}` });
    const rows = [[button(t("settings.enableAll"), `${mode}:${page}:on`), button(t("settings.disableAll"), `${mode}:${page}:off`)]];
    const list = names.slice(page * 10, page * 10 + 10);
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map(name => button(
        `${toolRule(this.services.globalSettings, name)[mode] ? "✅" : "⬜"} ${truncateText(name, 48)}`, `${mode}:${page}:${toolToken(name)}`)));
    }
    const nav = [];
    if (page) nav.push(button(t("model.previous"), `${mode}:${page - 1}`));
    if (page + 1 < pages) nav.push(button(t("model.next"), `${mode}:${page + 1}`));
    if (nav.length) rows.push(nav);
    rows.push([button(t("settings.back"), "home")]);
    return { text: `${t(mode === "send" ? "settings.send" : "settings.silent")} (${page + 1}/${pages})\n${t(mode === "send" ? "settings.sendHint" : "settings.silentHint")}`, replyMarkup: { inline_keyboard: rows } };
  }

  private menu() {
    const count = (mode: ToolMode) => [...this.names].filter(name => toolRule(this.services.globalSettings, name)[mode]).length;
    const tps = this.services.globalSettings.showTps;
    const text = [
      t("settings.title"),
      t("settings.language", this.language === "zh-CN" ? "简体中文" : "English"),
      `${t("settings.send")} · ${count("send")}/${this.names.size}`,
      `${t("settings.silent")} · ${count("silent")}/${this.names.size}`,
      t("settings.tps", tps ? t("settings.on") : t("settings.off")),
    ].join("\n");
    return { text,
      replyMarkup: {
        inline_keyboard: [
          [{ text: t("settings.send"), callback_data: "settings:send:0" }],
          [{ text: t("settings.silent"), callback_data: "settings:silent:0" }],
          [{ text: t("settings.tpsButton", tps ? t("settings.on") : t("settings.off")), callback_data: "settings:showTps" }],
          [
            { text: this.language === "zh-CN" ? "✓ 简体中文" : "简体中文", callback_data: "settings:zh-CN" },
            { text: this.language === "en-US" ? "✓ English" : "English", callback_data: "settings:en-US" },
          ],
        ],
      },
    };
  }
}
