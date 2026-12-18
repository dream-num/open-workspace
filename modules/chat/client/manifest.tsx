import { lazy } from "react";
import { currentSession, sessionScope, subscribeSession } from "@open-workspace/client-core/account";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerEmojiProvider } from "@open-workspace/client-core/emoji";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { registerConversationAvatar, registerPersonAction, registerPersonSection } from "@open-workspace/client-core/people/actions";
import { MessagesSquare } from "@open-workspace/client-core/ui/icons";
import { changeTimelineScope } from "./timeline-session";

// Sign-out reloads the shell, which may never mount Chat again.
function syncTimelineScope() {
  const session = currentSession();
  if (!session) return;
  const discarded = changeTimelineScope(sessionScope(session));
  if (discarded.length) void import("./timeline-cache").then(({ clearTimelines }) => {
    for (const scope of discarded) clearTimelines(scope);
  }).catch(() => {});
}
subscribeSession(syncTimelineScope);
syncTimelineScope();

registerEmojiProvider({
  service: "chat",
  loadPicker: async () => (await import("./Emoji")).EmojiPicker,
  loadGlyph: async () => (await import("./AnimatedEmoji")).EmojiGlyph,
});

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

registerConversationAvatar(async () => (await import("./GroupAvatar")).ConversationAvatar);

registerPersonSection({
  id: "common-conversations",
  service: "chat",
  detail: {
    title: "chat.personAction.common", action: "chat.personAction.viewCommon",
    load: async () => (await import("./CommonChats")).default,
  },
});

registerPersonAction({
  id: ["chat", "message"].join("."),
  service: "chat",
  order: 10,
  label: "chat.personAction.message",
  icon: MessagesSquare,
  applies: (entry) => entry.kind === "person",
  run: async (entry) => {
    try {
      const [{ callCapability }, { conversationRoute }] = await Promise.all([
        import("@open-workspace/client-core/capabilities"),
        import("@open-workspace/core/navigation"),
      ]);
      const created = await callCapability<{ id: string }>("chat.conversation.create", { kind: "direct", people: [entry.id] });
      window.location.hash = `#${conversationRoute(created.id)}`;
    } catch {
      window.location.hash = "#/chat";
    }
  },
});

registerPersonAction({
  id: ["chat", "history"].join("."),
  service: "chat",
  order: 15,
  label: "chat.personAction.viewHistory",
  icon: MessagesSquare,
  allowDeparted: true,
  applies: (entry) => entry.kind === "person" && (entry.memberState === "departed" || entry.memberState === "erased"),
  available: async (entry) => {
    try {
      const { callCapability } = await import("@open-workspace/client-core/capabilities");
      const found = await callCapability<{ conversation?: string }>("chat.direct.find", { user: entry.id });
      return Boolean(found.conversation);
    } catch {
      return false;
    }
  },
  run: async (entry) => {
    try {
      const [{ callCapability }, { conversationRoute }] = await Promise.all([
        import("@open-workspace/client-core/capabilities"),
        import("@open-workspace/core/navigation"),
      ]);
      const found = await callCapability<{ conversation?: string }>("chat.direct.find", { user: entry.id });
      if (found.conversation) window.location.hash = `#${conversationRoute(found.conversation)}`;
    } catch {
      /* Never create a new conversation for a departed member. */
    }
  },
});

const capability = (id: string) => id;
const CHAT_MESSAGE_TYPE = ["chat", "message"].join(".");
const CHAT_THREAD_TYPE = ["chat", "thread"].join(".");
const UNREAD_CAPABILITY = capability("chat.unread.get");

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
  startPage: true,
  Page: lazy(() => import("./Chat")),
  recentShortcuts: lazy(() => import("./RecentConversations")),
  voiceRecorder: lazy(() => import("./VoiceRecorder")),
  companyHome: lazy(() => import("./CompanyAgents")),
  prepareChatDraft: async input => (await import("./local")).prepareChatDraft(input),
  conversationPicker: lazy(async () => ({ default: (await import("./Dialogs")).FindChatDialog })),
  title: (route, _files, t) => {
    const view = route.split("?")[0].split("/")[2];
    return view === "apps" ? t("chat.apps") : view === "agent" ? t("chat.privateAgent") : view === "mentions" ? t("chat.mentions") : view === "starred" ? t("chat.starred") : view === "search" ? t("chat.searchResults")
      : view === "browse" ? t("chat.browseSpaces") : undefined;
  },
  // Conversations with something unread, each once, muted ones not (CHAT-031, CAT-14).
  count: async () => {
    try {
      const { callCapability, capabilityAvailability } = await import("@open-workspace/client-core/capabilities");
      if ((await capabilityAvailability(UNREAD_CAPABILITY))?.state !== "ready") return 0;
      return (await callCapability<{ conversations: number }>(UNREAD_CAPABILITY)).conversations;
    } catch {
      return 0;
    }
  },
  resourceLinks: [
    {
      module: "chat",
      patterns: [
        "#/chat/c/:conversation/t/:thread/m/:message",
        "#/chat/c/:conversation/m/:message",
        "#/chat/c/:conversation/t/:thread",
      ],
      types: [CHAT_MESSAGE_TYPE, CHAT_THREAD_TYPE],
      patternTypes: {
        "#/chat/c/:conversation/t/:thread/m/:message": CHAT_MESSAGE_TYPE,
        "#/chat/c/:conversation/m/:message": CHAT_MESSAGE_TYPE,
        "#/chat/c/:conversation/t/:thread": CHAT_THREAD_TYPE,
      },
    },
  ],
};
