import { createHash } from "node:crypto";
import { truncateText } from "./format.ts";
import type { GatewayServices } from "./gateway-services.ts";
import { t } from "./i18n.ts";
import { describeError } from "./telegram.ts";
import type { SessionRecord, TgInlineKeyboardMarkup } from "./types.ts";

export async function agentMenu(services: GatewayServices, owner: SessionRecord, input = "", messageId?: number) {
  const { opencode, telegram, safeSend, logger, store } = services;
  const { sessionID, chatId, threadId } = owner;
  const render = async (text: string, inline_keyboard: TgInlineKeyboardMarkup["inline_keyboard"]) => {
    if (messageId === undefined) return safeSend(chatId, threadId, text, { replyMarkup: { inline_keyboard } });
    try {
      await telegram.editMessageText(chatId, messageId, text, { inline_keyboard });
    } catch (error) {
      logger.warn("agent.edit_failed", { messageId, error: describeError(error) });
    }
  };
  const refresh = [[{ text: t("agent.refresh"), callback_data: "am:page:0" }]];
  const agents = await opencode.listAgents?.(owner.directory).catch(() => undefined);
  if (!agents || !opencode.switchAgent) return render(t("agent.unavailable"), refresh);
  if (!agents.length) return render(t("agent.none"), refresh);
  const token = (id: string) => createHash("sha256").update(JSON.stringify([sessionID, id])).digest("base64url").slice(0, 20);
  const query = input.trim().toLowerCase();
  const pageMatch = messageId !== undefined && /^am:page:(\d+)$/.exec(input);
  const size = 10;
  let page = pageMatch ? Number(pageMatch[1]) : 0;
  let notice = "";
  if (!pageMatch && (query || messageId !== undefined)) {
    const matches = messageId === undefined
      ? agents.filter(a => a.id.toLowerCase() === query || a.name.toLowerCase() === query)
      : agents.filter(a => input === `am:pick:${token(a.id)}`);
    const selected = matches.length === 1 ? matches[0] : undefined;
    if (!selected) notice = t("agent.invalid");
    else {
      page = Math.floor(agents.indexOf(selected) / size);
      try {
        await opencode.switchAgent(sessionID, selected.id);
        owner.agent = selected.id;
        owner.updatedAt = services.now();
        await store.saveSession(owner).catch(error => logger.warn("agent.save_failed", { error: describeError(error) }));
        notice = t("agent.success", truncateText(selected.name, 100));
      } catch (error) {
        logger.warn("agent.switch_failed", { sessionID, error: describeError(error) });
        notice = t("agent.failed");
      }
    }
  }
  const pages = Math.ceil(agents.length / size);
  if (page >= pages) page = 0;
  const rows = agents.slice(page * size, (page + 1) * size).map(a => [{
    text: `${a.id === owner.agent ? "✅ " : ""}${truncateText(a.name, 60)}`, callback_data: `am:pick:${token(a.id)}`,
  }]);
  const nav = [];
  if (page > 0) nav.push({ text: t("model.previous"), callback_data: `am:page:${page - 1}` });
  if (page + 1 < pages) nav.push({ text: t("model.next"), callback_data: `am:page:${page + 1}` });
  if (nav.length) rows.push(nav);
  const title = t("agent.title") + (pages > 1 ? ` (${page + 1}/${pages})` : "");
  return render([notice, title, owner.agent && t("common.agent", owner.agent)].filter(Boolean).join("\n"), rows);
}
