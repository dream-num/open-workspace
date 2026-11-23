import { lazy } from "react";
import type { AdminPage } from "@open-workspace/client-core/admin";
import { registerMessages } from "@open-workspace/client-core/i18n";

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/*
 * Chat in the Admin console, under Apps as Google Chat is (CHAT-072): whether the message server runs, the
 * conversations and their members without their messages, and the few changes an administrator makes. Chat's settings
 * are drawn by the console from their definitions beside it.
 */
export const chatPages: AdminPage[] = [
  { id: "chat.overview", section: "apps", name: "Google Chat", messages: "chat", order: 40, Page: lazy(() => import("./AdminChat")) },
];
