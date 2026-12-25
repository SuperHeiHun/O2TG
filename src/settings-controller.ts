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
        await this.services.safeSend(chatId, threadId, "⚠️ 设置保存失败，请稍后重试。");
        return;
      }
    }
    const silent = this.services.globalSettings.silentToolNotifications;
    const silentShell = this.services.globalSettings.silentShellNotifications;
    const tps = this.services.globalSettings.showTps;
    const text = [
      "⚙️ Bot 全局设置（仅影响之后的消息）",
      `工具调用消息静默通知：${silent ? "开" : "关"}`,
      `Shell 消息静默通知：${silentShell ? "开" : "关"}`,
      `执行总结显示 TPS：${tps ? "开" : "关"}`,
    ].join("\n");
    await this.services.safeSend(chatId, threadId, text, {
      replyMarkup: {
        inline_keyboard: [
          [{ text: `工具消息静默：${silent ? "开" : "关"}`, callback_data: "settings:silentToolNotifications" }],
          [{ text: `Shell 消息静默：${silentShell ? "开" : "关"}`, callback_data: "settings:silentShellNotifications" }],
          [{ text: `TPS 显示：${tps ? "开" : "关"}`, callback_data: "settings:showTps" }],
        ],
      },
    });
  }
}
