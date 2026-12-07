import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { MessagesSquare } from "@open-workspace/client-core/ui/icons";

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

/**
 * Chat: direct messages, group conversations and spaces, laid out as Google Chat (docs/ui/chat.md). The page and
 * everything it needs load when Chat is opened (CHAT-123); the launcher's count asks the server on its own.
 */
export const chat: AppManifest = {
  id: "chat",
  name: "Chat",
  color: "#188038",
  icon: MessagesSquare,
  description: "Direct messages, group conversations and spaces.",
  Page: lazy(() => import("./Chat")),
  voiceRecorder: lazy(() => import("./VoiceRecorder")),
  companyHome: lazy(() => import("./CompanyAgents")),
  prepareChatDraft: async input => (await import("./local")).prepareChatDraft(input),
  title: (route, _files, t) => {
    const view = route.split("?")[0].split("/")[2];
    return view === "agent" ? t("chat.privateAgent") : view === "mentions" ? t("chat.mentions") : view === "starred" ? t("chat.starred") : view === "search" ? t("chat.searchResults")
      : view === "browse" ? t("chat.browseSpaces") : undefined;
  },
  // Conversations with something unread, each once, muted ones not (CHAT-031, CAT-14).
  count: async () => {
    const capability = (id: string) => id;
    const unreadId = capability("chat.unread.get");
    const { routes } = await import("@open-workspace/core/api");
    const catalog = await fetch(routes.capabilities, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() as Promise<{ id: string; availability?: { state?: string } }[]> : []))
      .catch(() => []);
    const unread = catalog.find((entry) => entry.id === unreadId);
    if (unread && unread.availability?.state !== "ready") return 0;
    const { callCapability } = await import("@open-workspace/client-core/capabilities");
    return (await callCapability<{ conversations: number }>(unreadId)).conversations;
  },
};
