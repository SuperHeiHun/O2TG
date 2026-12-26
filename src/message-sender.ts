import { t } from "./i18n.ts";
import { truncateText } from "./format.ts";
import type { Logger } from "./logger.ts";
import { describeError } from "./telegram.ts";
import type { SendTextOptions, ShellInfo, TelegramPort, TgMessageEntity } from "./types.ts";
import type { GlobalBotSettings } from "./gateway-services.ts";
import { toolRule } from "./tool-settings.ts";

interface Services {
  telegram: TelegramPort;
  logger: Logger;
  globalSettings: GlobalBotSettings;
}

export class MessageSender {
  private readonly services: Services;

  constructor(services: Services) {
    this.services = services;
  }

  async safeSend(chatId: number, threadId: number, text: string, options?: SendTextOptions): Promise<boolean> {
    try {
      await this.services.telegram.sendText(chatId, threadId, text, options);
      return true;
    } catch (error) {
      this.services.logger.warn("telegram.send.failed", { chatId, threadId, error: describeError(error) });
      return false;
    }
  }

  async safeSendShell(chatId: number, threadId: number, text: string, shell: ShellInfo, name = "shell"): Promise<void> {
    const rule = toolRule(this.services.globalSettings, name);
    if (!rule.send) return;
    text = text.replace(/\r\n/g, "\n");
    const entities: TgMessageEntity[] = [];
    const command = truncateText(shell.command?.trim() ?? "", 1200).replace(/\r\n/g, "\n");
    const commandMarker = "\n" + t("shell.command", "");
    const commandIndex = command ? text.indexOf(commandMarker + command) : -1;
    let end = 0;
    if (commandIndex >= 0) {
      const start = commandIndex + commandMarker.length;
      end = start + command.length;
      entities.push({ type: "pre", offset: start, length: command.length });
    }
    const outputMarker = "\n" + t("shell.output", "", "");
    const outputIndex = text.indexOf(outputMarker, end);
    if (outputIndex >= 0) {
      const start = outputIndex + outputMarker.length;
      if (start < text.length) entities.push({ type: "expandable_blockquote", offset: start, length: text.length - start });
    }
    try {
      await this.services.telegram.sendText(chatId, threadId, text, {
        silent: rule.silent,
        ...(entities.length > 0 ? { entities } : {}),
      });
    } catch (error) {
      this.services.logger.warn("telegram.send_shell.failed", { chatId, threadId, error: describeError(error) });
    }
  }

  async safeSendRich(chatId: number, threadId: number, markdown: string): Promise<void> {
    try {
      await this.services.telegram.sendRichMarkdown(chatId, threadId, markdown);
    } catch (error) {
      this.services.logger.warn("telegram.send_rich.failed", { chatId, threadId, error: describeError(error) });
    }
  }
}
