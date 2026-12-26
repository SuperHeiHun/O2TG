import type { Logger } from "./logger.ts";
import { BotStore } from "./store.ts";
import type { BotConfig, OpenCodePort, SendTextOptions, TelegramPort } from "./types.ts";

export interface GatewayServices {
  config: BotConfig;
  telegram: TelegramPort;
  opencode: OpenCodePort;
  logger: Logger;
  store: BotStore;
  now: () => number;
  safeSend(chatId: number, threadId: number, text: string, options?: SendTextOptions): Promise<boolean>;
}

export interface GlobalBotSettings {
  tools: Record<string, import("./tool-settings.ts").ToolRule>;
  sendAll?: boolean;
  silentToolNotifications: boolean;
  silentShellNotifications: boolean;
  showTps: boolean;
}
