import { createHash } from "node:crypto";
import { isEditToolName, isNetworkToolName, isReadToolName } from "./event-payload.ts";
import type { GlobalBotSettings } from "./gateway-services.ts";

export type ToolMode = "send" | "silent";
export interface ToolRule { send?: boolean; silent?: boolean }

export const builtins = ["shell", "bash", "powershell", "cmd", "websearch", "webfetch", "read", "edit", "write", "apply_patch",
  "patch", "multiedit", "multi_edit", "grep", "glob", "task", "skill", "todowrite", "question", "lsp"];

export function isShell(name: string) {
  return /^(shell|bash|powershell|cmd)$/i.test(name);
}

export function toolToken(name: string) {
  return createHash("sha256").update(name).digest("base64url").slice(0, 18);
}

export function toolRule(settings: GlobalBotSettings, name: string): Required<ToolRule> {
  const key = name.toLowerCase();
  const rule = Object.hasOwn(settings.tools, key) ? settings.tools[key] : undefined;
  return {
    send: rule?.send ?? settings.sendAll ?? (isShell(key) || isNetworkToolName(key) || isReadToolName(key) || isEditToolName(key)),
    silent: rule?.silent ?? (isShell(key) ? settings.silentShellNotifications : settings.silentToolNotifications),
  };
}
