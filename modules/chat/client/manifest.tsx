import type { AppManifest } from "@open-workspace/client-core/apps";
import { PlannedApp } from "@open-workspace/client-core/home";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { MessagesSquare } from "@open-workspace/client-core/ui/icons";

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Chat: Direct messages, group conversations and spaces.
 * Planned: the launcher shows it greyed and its page says what it will do, until its first work package writes
 * the app's page and removes `state`.
 */
export const chat: AppManifest = {
  id: "chat",
  name: "Chat",
  color: "#188038",
  icon: MessagesSquare,
  state: "planned",
  description: "Direct messages, group conversations and spaces.",
  Page: PlannedApp,
};
