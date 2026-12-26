import { defaultLanguage, t, withLanguage, type Language } from "./i18n.ts";
import type { Logger } from "./logger.ts";
import { describeError } from "./telegram.ts";
import type { StorageLike } from "./types.ts";
import { asRecord } from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";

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
    } catch (error) {
      this.services.logger.warn("settings.load_failed", { error: describeError(error) });
    }
  }

  async change(chatId: number, messageId: number, key: keyof GlobalBotSettings | Language): Promise<string | undefined> {
    const next = { ...this.services.globalSettings };
    let language = this.selectedLanguage;
    if (key === "zh-CN" || key === "en-US") language = key;
    else next[key] = !next[key];
    try {
      await this.services.storage.set(GLOBAL_SETTINGS_KEY, language ? { ...next, language } : next);
    } catch (error) {
      this.services.logger.warn("settings.save_failed", { error: describeError(error) });
      return t("settings.failed");
    }
    Object.assign(this.services.globalSettings, next);
    this.selectedLanguage = language;
    const { text, replyMarkup } = withLanguage(this.language, () => this.menu());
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

  private menu() {
    const silent = this.services.globalSettings.silentToolNotifications;
    const silentShell = this.services.globalSettings.silentShellNotifications;
    const tps = this.services.globalSettings.showTps;
    const text = [
      t("settings.title"),
      t("settings.language", this.language === "zh-CN" ? "简体中文" : "English"),
      t("settings.tools", silent ? t("settings.on") : t("settings.off")),
      t("settings.shell", silentShell ? t("settings.on") : t("settings.off")),
      t("settings.tps", tps ? t("settings.on") : t("settings.off")),
    ].join("\n");
    return { text,
      replyMarkup: {
        inline_keyboard: [
          [{ text: t("settings.toolsButton", silent ? t("settings.on") : t("settings.off")), callback_data: "settings:silentToolNotifications" }],
          [{ text: t("settings.shellButton", silentShell ? t("settings.on") : t("settings.off")), callback_data: "settings:silentShellNotifications" }],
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
