import { t } from "./i18n.ts";
import type { Logger } from "./logger.ts";
import { describeError } from "./telegram.ts";
import type { StorageLike } from "./types.ts";
import { asRecord } from "./event-payload.ts";
import type { GatewayServices, GlobalBotSettings } from "./gateway-services.ts";

const GLOBAL_SETTINGS_KEY = "tg/global-settings";

interface Services {
  storage: StorageLike;
  globalSettings: GlobalBotSettings;
  logger: Logger;
  safeSend: GatewayServices["safeSend"];
}

export class SettingsController {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  async load(): Promise<void> {
    try {
      const saved = asRecord(await this.services.storage.get(GLOBAL_SETTINGS_KEY));
      if (typeof saved.silentToolNotifications === "boolean") this.services.globalSettings.silentToolNotifications = saved.silentToolNotifications;
      if (typeof saved.silentShellNotifications === "boolean") this.services.globalSettings.silentShellNotifications = saved.silentShellNotifications;
      if (typeof saved.showTps === "boolean") this.services.globalSettings.showTps = saved.showTps;
    } catch (error) {
      this.services.logger.warn("settings.load_failed", { error: describeError(error) });
    }
  }

  async handleSettings(chatId: number, threadId: number, toggle?: keyof GlobalBotSettings): Promise<void> {
    if (toggle) {
      this.services.globalSettings[toggle] = !this.services.globalSettings[toggle];
      try {
        await this.services.storage.set(GLOBAL_SETTINGS_KEY, { ...this.services.globalSettings });
      } catch (error) {
        this.services.globalSettings[toggle] = !this.services.globalSettings[toggle];
        this.services.logger.warn("settings.save_failed", { error: describeError(error) });
        await this.services.safeSend(chatId, threadId, t("settings.failed"));
        return;
      }
    }
    const silent = this.services.globalSettings.silentToolNotifications;
    const silentShell = this.services.globalSettings.silentShellNotifications;
    const tps = this.services.globalSettings.showTps;
    const text = [
      t("settings.title"),
      t("settings.tools", silent ? t("settings.on") : t("settings.off")),
      t("settings.shell", silentShell ? t("settings.on") : t("settings.off")),
      t("settings.tps", tps ? t("settings.on") : t("settings.off")),
    ].join("\n");
    await this.services.safeSend(chatId, threadId, text, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: t("settings.toolsButton", silent ? t("settings.on") : t("settings.off")), callback_data: "settings:silentToolNotifications" }],
          [{ text: t("settings.shellButton", silentShell ? t("settings.on") : t("settings.off")), callback_data: "settings:silentShellNotifications" }],
          [{ text: t("settings.tpsButton", tps ? t("settings.on") : t("settings.off")), callback_data: "settings:showTps" }],
        ],
      },
    });
  }
}
