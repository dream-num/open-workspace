import { lazy } from "react";
import type { AppManifest } from "@open-workspace/client-core/apps";
import { registerEmojiProvider } from "@open-workspace/client-core/emoji";
import { registerMessages } from "@open-workspace/client-core/i18n";
import { registerPersonAction } from "@open-workspace/client-core/people/actions";
import { MessagesSquare } from "@open-workspace/client-core/ui/icons";

registerEmojiProvider({
  service: "chat",
  loadPicker: async () => (await import("./Emoji")).EmojiPicker,
  loadGlyph: async () => (await import("./AnimatedEmoji")).EmojiGlyph,
});

registerMessages("chat", { "en-US": () => import("./messages"), "zh-CN": () => import("./messages.zh-CN") });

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
const CAPABILITY_CACHE_TTL_MS = 20_000;

let unreadReadyCache: { ready: boolean; expiresAt: number } | null = null;
let unreadReadyInFlight: Promise<boolean> | null = null;

async function isUnreadReady(): Promise<boolean> {
  const now = Date.now();
  if (unreadReadyCache && now < unreadReadyCache.expiresAt) return unreadReadyCache.ready;
  if (unreadReadyInFlight) return unreadReadyInFlight;
  const pending = (async () => {
    const { routes } = await import("@open-workspace/core/api");
    const res = await fetch(routes.capabilities, { cache: "no-store" });
    if (!res.ok) {
      unreadReadyCache = null;
      return false;
    }
    const catalog: unknown = await res.json();
    if (!Array.isArray(catalog)) {
      unreadReadyCache = null;
      return false;
    }
    const unread = catalog.find(
      (entry): entry is { id: string; availability?: { state?: string } } =>
        Boolean(entry && typeof entry === "object" && (entry as { id?: unknown }).id === UNREAD_CAPABILITY),
    );
    const ready = unread?.availability?.state === "ready";
    unreadReadyCache = { ready, expiresAt: Date.now() + CAPABILITY_CACHE_TTL_MS };
    return ready;
  })()
    .catch(() => {
      unreadReadyCache = null;
      return false;
    })
    .finally(() => {
      if (unreadReadyInFlight === pending) unreadReadyInFlight = null;
    });
  unreadReadyInFlight = pending;
  return pending;
}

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
  title: (route, _files, t) => {
    const view = route.split("?")[0].split("/")[2];
    return view === "agent" ? t("chat.privateAgent") : view === "mentions" ? t("chat.mentions") : view === "starred" ? t("chat.starred") : view === "search" ? t("chat.searchResults")
      : view === "browse" ? t("chat.browseSpaces") : undefined;
  },
  // Conversations with something unread, each once, muted ones not (CHAT-031, CAT-14).
  count: async () => {
    if (!(await isUnreadReady())) return 0;
    try {
      const { callCapability } = await import("@open-workspace/client-core/capabilities");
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
