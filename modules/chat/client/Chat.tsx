import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { chatPlace, chatRoute, DEFAULT_QUICK_REACTIONS, normalizeQuickReactions, type ChatInvitationView, type ChatPerson, type ChatSectionView, type ConversationView, type EphemeralPolicy } from "@open-workspace/chat-contracts";
import { snippet } from "@open-workspace/chat-contracts/text";
import { CHAT_MESSAGE_PRESENTATION } from "@open-workspace/core/interface";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { useSidebarHeaderAction, registerPresentationOption, usePresentation } from "@open-workspace/client-core/interface";
import { AgentAvatar } from "@open-workspace/client-core/AgentAvatar";
import { appById, appName, turnedOff, type AppIdentity, type AppPageProps } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { ArrowDown, ArrowUp, AtSign, BellOff, Check, ChevronDown, ChevronRight, Clock3, EllipsisVertical, FolderInput, Headphones, House, Menu, MessageSquarePlus, Moon, Pencil, Pin, Plus, Settings, Star, Trash2, PictureInPicture, X, MarkChatRead, MarkChatUnread } from "@open-workspace/client-core/ui/icons";
import type { TranslationStatus } from "@open-workspace/core/translation";
import type { EventEnvelope } from "@open-workspace/core/event";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import "./chat.css";
import { DirectActions, DirectConfirmation, type DirectAction, type DirectRequest } from "./DirectActions";
import { DrawerSection } from "./DrawerSection";
import { ChatLoading } from "./ChatLoading";
import { DoNotDisturbDialog, DoNotDisturbEntry } from "./DoNotDisturb";
import { useNotificationPause } from "./useNotificationPause";
import { ConversationNotifications } from "./ConversationNotifications";
import { chatApi, type AgentHomeSpace } from "./api";
import { chatStorage } from "./local";
import { conversationRefresh, type Activity } from "./conversation-refresh";
import { useChatCalls } from "./ChatCalls";
import { ChatSearch } from "./ChatSearch";
import { Conversation, nameOf, type ComposerTool } from "./Conversation";
import { FindChatDialog, NewConversationDialog, NewEphemeralDialog, NewSpaceDialog, SectionDialog } from "./Dialogs";
import { ThreadBranch, ThreadBrowser } from "./ThreadNavigation";
import { ConversationAvatar } from "./GroupAvatar";
import { ChatSettings } from "./Settings";
import { conversationHref, HomePane, inHomePane, searchHref } from "./home-pane";
import { HomeColumn } from "./HomeColumn";
import { taskPlace, TaskView } from "./Task";
import { Avatar, External } from "./Message";
import { InboxSection, useInbox } from "./Inbox";
import { BrowseSpaces, ChatEmptyState, Found, EmptyPanel, HomeList, HomeSelection, MentionsList, SearchView, StarredView } from "./Views";

/*
 * Chat as Google Chat lays it out (docs/ui/chat.md): a bar with the product, the search field, the launcher and the
 * account; a drawer with New chat, the shortcuts Home, Mentions and Starred, then the agents (the person's own and the
 * organization's agents they may ask), the direct messages and the spaces;
 * and the panels: Home with its selected conversation, or a full conversation with its thread. Live events (K2)
 * update the lists, unread marks and browser notifications where the person allowed them (CHAT-033).
 */

interface BuiltinCollapsed { agents: boolean; direct: boolean; spaces: boolean }
const OPEN_SECTIONS: BuiltinCollapsed = { agents: false, direct: false, spaces: false };

// Presentation option declared by Chat (U8-5, AC7): default "bubble" or "flat" (flat message rows).
registerPresentationOption(CHAT_MESSAGE_PRESENTATION, ["bubble", "flat"], "bubble");

type Status = { configured: boolean; ready: boolean; reason?: string; notificationPauseMinutes?: number[]; ephemeral?: EphemeralPolicy; hasMailbox?: boolean; hasTasks?: boolean; quickReactions?: string[] } | { missing: string };

export default function Chat({ app, route, files }: AppPageProps) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const locale = useLocale();
  const messagePresentation = usePresentation(CHAT_MESSAGE_PRESENTATION, "bubble");
  const who = useSession();
  const me = who?.principal?.user.id ?? "";
  const workspace = who?.principal?.workspace?.id;
  const storage = useMemo(() => workspace && me ? chatStorage(workspace, me) : undefined, [workspace, me]);
  useEffect(() => { storage?.timelines.prune(); }, [storage]);
  const place = route.split("?")[0] === "/chat/agent" ? { view: "agent" as const } : taskPlace(route) ?? chatPlace(route);
  const inbox = useInbox(who?.servicesOff, storage?.scope);
  const Stream = inbox.Stream;
  const activeFeed = place.view === "app" ? inbox.feeds.find(item => item.id === place.id) : undefined;
  const agentApp = appById("agent");
  const AgentPage = agentApp && !turnedOff(agentApp, who?.servicesOff) ? agentApp.Page : undefined;
  const [status, setStatus] = useState<Status>();
  const [conversations, setConversations] = useState<ConversationView[]>();
  const [sections, setSections] = useState<ChatSectionView[]>([]);
  const [popup, setPopup] = useState<{ id: string; scope: string; minimized: boolean }>();
  // Carry a single click across expansion, including when the pop-up unmounts. Back should only restore the conversation.
  const [pendingTool, setPendingTool] = useState<{ id: string; scope: string; tool: ComposerTool }>();
  useEffect(() => { setPendingTool(undefined); }, [route, storage?.scope]);
  const [navError, setNavError] = useState("");
  const [builtinCollapsed, setBuiltinCollapsed] = useState<BuiltinCollapsed>(OPEN_SECTIONS);
  const [agentHome, setAgentHome] = useState<{ scope: string; spaces: AgentHomeSpace[] }>();
  const [directRequest, setDirectRequest] = useState<DirectRequest>();
  const [sectionDialog, setSectionDialog] = useState<{ section?: ChatSectionView; assignConversation?: string }>();
  const [dragging, setDragging] = useState(false);
  const [groups, setGroups] = useState(storage?.sections.overrides);
  const [positions, setPositions] = useState(storage?.sections.positions);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const draggingRef = useRef<{ id: string; section: string } | null>(null);
  const [invitations, setInvitations] = useState<ChatInvitationView[]>([]);
  const [invitationError, setInvitationError] = useState("");
  const [threadBrowser, setThreadBrowser] = useState<{ room: string; fromDrawer: boolean; unreadFollowed?: boolean }>();
  const threadRoom = threadBrowser?.room;
  const browsingFromDrawer = threadBrowser?.fromDrawer === true;
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 899px)").matches);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [overlayOpen, setOverlayOpen] = useState(false);
  const drawer = narrow ? overlayOpen : sidebarOpen;
  const setDrawer = narrow ? setOverlayOpen : setSidebarOpen;
  useEffect(() => {
    const media = window.matchMedia("(max-width: 899px)");
    const changed = () => {
      // Keep the dialog's launcher available on dismissal without covering an ordinary conversation.
      setOverlayOpen(media.matches && browsingFromDrawer);
      setNarrow(media.matches);
    };
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, [browsingFromDrawer]);
  const [dialog, setDialog] = useState<"conversation" | "ephemeral" | "space" | "find" | "quiet">();
  useEffect(() => {
    const [path, query] = route.split("?");
    const create = new URLSearchParams(query).get("create");
    if (create !== "conversation" && create !== "space") return;
    setDialog(create);
    window.history.replaceState(null, "", "#" + path);
  }, [route]);
  const [ephemeralTarget, setEphemeralTarget] = useState<ChatPerson>();
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const paused = useNotificationPause(pausedUntil);
  const [preferenceVersion, setPreferenceVersion] = useState(0);
  const current = place.view === "conversation" || place.view === "task" ? place.conversation : undefined;
  const [splitPane, setSplitPane] = useState(() => storage?.splitPane.get() ?? true);
  const inHome = (place.view === "conversation" || place.view === "task" || place.view === "search") && inHomePane(route);
  const showHome = place.view === "home" || place.view === "threads" || inHome;
  const split = !narrow && (inHome || splitPane);
  const searchInHome = inHome || (showHome && split);
  function changeSplitPane(enabled: boolean) {
    storage?.splitPane.set(enabled);
    setSplitPane(enabled);
    if (!enabled && inHome) location.hash = "#/chat";
  }
  useEffect(() => {
    if (current) setPopup(previous => previous?.id === current ? undefined : previous);
  }, [current]);
  const [membershipVersion, setMembershipVersion] = useState(0);
  const calls = useChatCalls(JSON.stringify([storage?.scope, current, membershipVersion]));
  const [starredVersion, setStarredVersion] = useState(0);
  const [quickReactions, setQuickReactions] = useState<string[]>([...DEFAULT_QUICK_REACTIONS]);
  const currentRef = useRef(current);
  currentRef.current = current;

  const refreshStatus = useCallback(() => {
    void chatApi.status().then((answer) => {
      setStatus(answer);
      setQuickReactions(normalizeQuickReactions(answer.quickReactions));
    }, (failure) => setStatus({ missing: failure instanceof CapabilityRefusal && failure.code !== "not_found" ? failure.message : t("chat.notOnServer") }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { refreshStatus(); }, [refreshStatus]);
  const ready = status && "configured" in status && status.configured;
  const ephemeralPolicy = status && "configured" in status ? status.ephemeral : undefined;
  const hasMailbox = Boolean(status && "hasMailbox" in status && status.hasMailbox);
  const hasTasks = Boolean(status && "hasTasks" in status && status.hasTasks);
  const onQuickReactionUsed = useCallback((emoji: string) => {
    setQuickReactions((current) => normalizeQuickReactions([emoji, ...current]));
  }, []);
  const onQuickReactionUnavailable = useCallback((emoji: string) => {
    setQuickReactions(current => current.includes(emoji) ? normalizeQuickReactions(current.filter(item => item !== emoji)) : current);
  }, []);
  // Translation is offered only where a translator serves Chat (CAT-46); the answer belongs to the account it was read for.
  const [translation, setTranslation] = useState<{ scope: string; status: TranslationStatus }>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    if (!ready || !storage) return;
    let live = true;
    void chatApi.translation().then((status) => { if (live) setTranslation({ scope: storage.scope, status }); }, () => { if (live) setTranslation(undefined); });
    return () => { live = false; };
  }, [ready, storage]);
  const offered = translation && translation.scope === storage?.scope && translation.status.message.state === "ready" ? translation.status : undefined;
  const scope = storage?.scope;
  const inConversation = place.view === "conversation";
  const feed = useRef<ReturnType<typeof conversationRefresh<ConversationView>>>(undefined);
  const load = useCallback(() => feed.current?.reload(), []);
  useEffect(() => {
    setDirectRequest(undefined);
    setConversations(undefined);
    setThreadBrowser(undefined);
    if (!ready) return;
    let live = true;
    const current = conversationRefresh<ConversationView>({
      list: chatApi.conversations,
      index: chatApi.conversationIds,
      activity: chatApi.activity,
      show: setConversations,
      reloadExtras() {
        if (scope) void chatApi.agentHome().then(({ spaces }) => {
          if (live) setAgentHome({ scope, spaces });
        }, () => { if (live) setAgentHome(undefined); });
        void chatApi.sections().then(rows => { if (live) setSections(rows); }, () => undefined);
        void chatApi.invitations().then(rows => { if (live) setInvitations(rows); }, () => undefined);
      },
    });
    feed.current = current;
    current.reload();
    return () => {
      live = false;
      current.stop();
      feed.current = undefined;
    };
  }, [ready, scope]);
  useEffect(() => {
    if (!storage) return;
    setPopup(undefined);
    setPositions(storage.sections.positions());
    setGroups(storage.sections.overrides());
    setSplitPane(storage.splitPane.get());
    try {
      const raw = window.localStorage.getItem(`ow.chat.sections.builtin:${storage.scope}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<BuiltinCollapsed>;
        setBuiltinCollapsed({ agents: Boolean(parsed.agents), direct: Boolean(parsed.direct), spaces: Boolean(parsed.spaces) });
      } else {
        setBuiltinCollapsed(OPEN_SECTIONS);
      }
    } catch {
      setBuiltinCollapsed(OPEN_SECTIONS);
    }
  }, [storage]);
  const toggleBuiltinCollapsed = (key: keyof BuiltinCollapsed) => {
    setBuiltinCollapsed((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      if (storage) {
        try { window.localStorage.setItem(`ow.chat.sections.builtin:${storage.scope}`, JSON.stringify(next)); } catch { /* ignore */ }
      }
      return next;
    });
  };
  const toggleCustomCollapsed = (section: ChatSectionView) => {
    const previous = sections;
    const nextCollapsed = !section.collapsed;
    setSections((prev) => prev.map((entry) => entry.id === section.id ? { ...entry, collapsed: nextCollapsed } : entry));
    void chatApi.updateSection(section.id, { collapsed: nextCollapsed }).catch(() => setSections(previous));
  };
  const moveSectionOrder = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sections.length) return;
    const previous = sections;
    const next = [...sections];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    setSections(next.map((entry, idx) => ({ ...entry, position: idx })));
    void chatApi.reorderSections(next.map((entry) => entry.id)).then(setSections, () => setSections(previous));
  };
  const removeSection = (section: ChatSectionView) => {
    const previous = sections;
    setSections((prev) => prev.filter((entry) => entry.id !== section.id));
    void chatApi.deleteSection(section.id).catch(() => setSections(previous));
  };
  const assignConversation = (conversationId: string, targetSectionId: string | null, group?: "direct" | "spaces") => {
    // Built-in sections are local presentation choices. Moving a DM never changes its type or audience.
    const updateGroup = (next: typeof groups) => {
      setGroups(next);
      storage?.sections.group(next ?? {});
    };
    const next = { ...groups };
    if (group) next[conversationId] = group;
    else delete next[conversationId];
    updateGroup(next);
    if (!targetSectionId && !sections.some(section => section.conversations.includes(conversationId))) return;
    const previous = sections;
    setSections((prev) => prev.map((entry) => {
      const filtered = entry.conversations.filter((id) => id !== conversationId);
      return entry.id === targetSectionId ? { ...entry, conversations: [...filtered, conversationId] } : { ...entry, conversations: filtered };
    }));
    void chatApi.assignSection(conversationId, targetSectionId).catch(failure => {
      setSections(previous);
      updateGroup(groups);
      setNavError(errorText(failure));
    });
  };
  useEffect(() => {
    if (!ready || !scope) return;
    let live = true;
    void chatApi.preference({}).then(answer => {
      if (!live) return;
      setPausedUntil(answer.pausedUntil);
      setQuickReactions(normalizeQuickReactions(answer.quickReactions));
    }, () => {});
    return () => { live = false; };
  }, [ready, scope, preferenceVersion]);

  useLiveEvents(ready ? ["chat.*"] : [], (event: EventEnvelope, detail) => {
    const type = event.type.slice(event.module.length + 1);
    const room = (event.data as { conversation?: string }).conversation;
    if (room && type !== "read.changed" && type !== "notification.created") {
      if (type.startsWith("message.") || type === "reaction.changed") storage?.timelines.changed(room);
      else storage?.timelines.forget(room);
    }
    if (type === "policy.changed") storage?.timelines.clear();
    const targeted = type.startsWith("message.") || type === "read.changed" || type === "notification.created"
      || type === "reaction.changed" || type === "conversation.cleared";
    const activity = (detail as { activity?: Activity } | undefined)?.activity;
    if (type !== "message.created" || !activity || activity.id !== event.subject || !feed.current?.apply(activity)) {
      feed.current?.changed(targeted ? room : undefined);
    }
    if (type === "policy.changed") refreshStatus();
    if (type === "preference.changed" && !room) setPreferenceVersion(version => version + 1);
    if ((type === "membership.changed" || type === "conversation.cleared") && (room === currentRef.current || room === popup?.id)) {
      // Reopen without pending pages from the previous history grant.
      setMembershipVersion((version) => version + 1);
    }
    if (type === "message.starred" || type === "preference.changed") {
      setStarredVersion((version) => version + 1);
    }
    if (type === "notification.created") void notify(event);
  }, reason => {
    if (reason === "subscribed") return;
    // Replay loss may hide a leave/rejoin and its updated history window. Reload the authorized view.
    setMembershipVersion((version) => version + 1);
    refreshStatus();
    setPreferenceVersion(version => version + 1);
    feed.current?.changed();
  });

  /**
   * The browser's notification, where the person allowed them and is not reading that conversation now (CHAT-033).
   * One per message: a mention's own alert comes after the organization's delay (MN1) and takes the place of what was
   * shown of the message before, instead of standing beside it.
   */
  async function notify(event: EventEnvelope) {
    const data = event.data as { conversation: string; thread: string | null; message: string; reason: string };
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    if (data.conversation === currentRef.current && document.visibilityState === "visible") return;
    const view = (conversations ?? []).find((entry) => entry.id === data.conversation) ?? await chatApi.conversation(data.conversation).catch(() => undefined);
    if (!view) return;
    // Ephemeral notifications are strictly content-free and never fetch message text (CHAT-161).
    if (view.kind === "ephemeral") {
      const shown = new Notification(nameOf(view, me, t), { body: t("chat.ephemeral.notificationBody"), tag: `chat:${data.message}` });
      shown.onclick = () => {
        window.focus();
        location.hash = `#${chatRoute({ conversation: data.conversation })}`;
        shown.close();
      };
      return;
    }
    const message = await chatApi.message(data.conversation, data.message).catch(() => undefined);
    if (!message || view.blockedSenders?.includes(message.sender.id)) return;
    const sender = message.sender.kind === "app" && !message.sender.platform && !message.sender.personalAgent ? `${message.sender.name} (${t(message.sender.organizationAgent ? "chat.organizationAgent" : "chat.appLabel")})` : message.sender.name;
    const firstCard = message.files[0]?.card ?? message.links?.[0];
    const hasCard = message.files.length > 0 || (message.links?.length ?? 0) > 0;
    const cardBody = hasCard
      ? (firstCard?.state === "ok"
        ? t("chat.preview.card", { kind: t(`chat.kind.${firstCard.kind}`), title: firstCard.name })
        : message.files[0]?.state === "ok" && message.files[0].name
          ? t("chat.preview.card", { kind: t(`chat.kind.${message.files[0].kind ?? "upload"}`), title: message.files[0].name })
          : t("chat.preview.sharedFile"))
      : undefined;
    const shown = new Notification(view.kind === "space" ? `${sender} · ${nameOf(view, me, t)}` : sender, {
      body: cardBody ?? (snippet(message.text) || (message.voice ? t("chat.voice.message") : t("chat.attachment"))), tag: `chat:${data.message}`,
    });
    shown.onclick = () => {
      window.focus();
      location.hash = `#${chatRoute({ conversation: data.conversation, ...(data.thread ? { thread: data.thread } : {}), message: data.message })}`;
      shown.close();
    };
  }

  function found(id: string, inPane = false) {
    setDialog(undefined);
    setOverlayOpen(false);
    load();
    location.hash = conversationHref({ conversation: id }, inPane);
  }
  const conversationSearch = place.view === "conversation" && (!inHome || narrow)
    && conversations?.find(view => view.id === current)?.kind !== "ephemeral";
  const searchScope = place.view === "search" ? place.conversation : conversationSearch ? current : undefined;
  function submit(search: string, conversation?: string) {
    setOverlayOpen(false);
    const params = new URLSearchParams();
    if (search) params.set("q", search);
    if (conversation) params.set("conversation", conversation);
    if (place.view === "search") {
      for (const key of ["type", "sender", "after", "before"] as const) if (place[key]) params.set(key, place[key]);
    }
    location.hash = searchHref(params, searchInHome);
  }
  const hasDrawer = Boolean(status && (ready || storage));
  const surfaceBase = {
    mode: "workspace" as const,
    app,
    title: appName(app, locale),
    barLeading: <button type="button" className="ch-icon-button" aria-label={t("chat.mainMenu")} title={t("chat.mainMenu")} aria-expanded={hasDrawer ? drawer : false} disabled={!hasDrawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>,
    barSearch: ready ? <ChatSearch key={JSON.stringify([storage?.scope, route])} initial={place.view === "search" ? place.query : ""}
      scope={searchScope}
      conversations={conversations} current={current} me={me} onFound={id => found(id, searchInHome)} onSearch={submit}/> : undefined,
    barActions: ready && <IconButton icon={Settings} label={t("chat.settings.title")} onClick={() => setSettingsOpen(true)}/>,
    accountStatus: ready && paused ? { label: t("chat.doNotDisturbOn"), icon: <span className="ch-account-moon" aria-hidden><Moon size={14} filled/></span> } : undefined,
    accountItems: ready && <DoNotDisturbEntry until={paused ? pausedUntil : null} onOpen={() => setDialog("quiet")}/>,
  };
  const chatChrome = {
    as: "main" as const,
    barClassName: "ch-bar",
    bodyClassName: "ch-layout",
    barStartClassName: "ch-bar-start",
    barEndClassName: "ch-bar-end",
    logoClassName: "ch-logo",
    logoText: appName(app, locale),
    appPanels: "inside" as const,
  };

  // The person's own agent: its face drawn bare at the size of a person's picture in the drawer, without the app tile
  // ProductIcon puts around a mark (docs/ui/chat.md, "Agents in the drawer and agent avatars").
  const AgentMark = agentApp?.Mark;
  const organizationAgents = agentHome && agentHome.scope === storage?.scope ? agentHome.spaces : [];
  /*
   * The Agents section (Google Chat's "Agents", docs/ui/chat.md): the person's own agent first, shown only once it
   * exists, then one row for each organization agent and space they may ask it in, which opens that space with the
   * agent chosen. With no row the section is left out.
   */
  const agentsSection = (identity: AppIdentity | undefined) => {
    // This link opens a conversation, so use the agent's name without the task page label.
    const personal = identity && agentApp && <a className="ch-nav-item" href="#/chat/agent" aria-current={place.view === "agent" ? "page" : undefined} data-agent="personal">
      {AgentMark ? <span className="ch-agent-face" aria-hidden><AgentMark size={24}/></span> : <ProductIcon kind={agentApp.id} size={24}/>}
      <span className="ch-nav-name">{identity.name}</span>
    </a>;
    if (!personal && !organizationAgents.length) return null;
    return <section className="ch-section" data-section="agents" aria-label={t("chat.agents")}>
      <div className="ch-section-head">
        <h2 className="ch-section-heading">
          <button type="button" className="ch-section-toggle" aria-expanded={!builtinCollapsed.agents} onClick={() => toggleBuiltinCollapsed("agents")}>
            {builtinCollapsed.agents ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
            <span className="ch-section-title">{t("chat.agents")}</span>
          </button>
        </h2>
      </div>
      {!builtinCollapsed.agents && <>
        {personal}
        {organizationAgents.map((agent) => <a key={agent.address + "\u0000" + agent.conversation} className="ch-nav-item ch-agent-row" data-agent="organization"
          href={"#" + chatRoute({ conversation: agent.conversation, ask: agent.address })} title={`${agent.name} \u00b7 ${agent.space}`}
          aria-current={place.view === "conversation" && place.conversation === agent.conversation && place.ask === agent.address ? "page" : undefined}>
          <span className="ch-agent-avatar" aria-hidden><AgentAvatar agentId={agent.address} agentName={agent.name} face={agent.face} size={24} owner={{ kind: "organization" }}/></span>
          <span className="ch-nav-name ch-agent-name"><span>{agent.name}</span><span className="ch-agent-space">{agent.space}</span></span>
        </a>)}
      </>}
    </section>;
  };
  const AgentIdentity = AgentPage ? agentApp?.Identity : undefined;
  const agentsNav = AgentIdentity ? <AgentIdentity>{agentsSection}</AgentIdentity> : agentsSection(undefined);
  const privateConversation = AgentPage && agentApp && storage && <AgentPage key={storage.scope} app={agentApp} route={route} files={files}/>;

  const history = useCallback(async (before?: number) => {
    const messages = await chatApi.mentions(before);
    return {
      rows: messages.map(message => ({
        id: message.id, at: message.sentAt, unread: Boolean(message.unreadMention),
        content: <Found message={message} conversations={conversations ?? []} me={me}/>,
      })),
      next: messages.length === 30 ? messages.at(-1)?.position : undefined,
    };
  }, [conversations, me]);

  // The private agent uses its own conversation service, including on an installation without a Matrix server.
  if (status && !ready) {
    return <PageSurface
      {...surfaceBase}
      className={`ch ${drawer ? "drawer-open" : ""}`}
      chrome={chatChrome}
      sidebar={<nav className="ch-drawer" aria-label={t("chat.navigation")}>
        <a className="ch-shortcut" href="#/chat" aria-current={place.view !== "agent" && !activeFeed ? "page" : undefined}><House size={20} filled={place.view !== "agent"}/><span>{t("chat.home")}</span></a>
        {agentsNav}
        <InboxSection inbox={inbox} current={activeFeed?.id}/>
      </nav>}
      overlays={drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
    >
      <div className={`ch-content ${place.view === "agent" && privateConversation ? "ch-agent-only" : ""}`}>
        {Stream && activeFeed ? <Stream key={activeFeed.id} title={appName(activeFeed, locale)} appId={activeFeed.id}/>
          : place.view === "agent" && privateConversation ? privateConversation : (
          <section className="ch-panel ch-blank ch-setup" aria-label={t("chat.notSetUp")}>
            <ProductIcon kind={app.id} size={96}/><h1>{t("chat.notSetUp")}</h1>
            <p>{"missing" in status ? status.missing : t("chat.notSetUpHint")}</p>
          </section>
        )}
      </div>
    </PageSurface>;
  }

  if (!status || !storage) return <PageSurface {...surfaceBase} className={`ch ${drawer ? "drawer-open" : ""}`} chrome={chatChrome}
    sidebar={drawer && <div className="ch-drawer" aria-hidden/>}>
    <div className="ch-content"><div className="ch-panel"><ChatLoading/></div></div>
  </PageSurface>;

  const sectionByConversation = new Map<string, string>();
  for (const sec of sections) {
    for (const convId of sec.conversations) sectionByConversation.set(convId, sec.id);
  }
  const allConversations = conversations ?? [];
  const browse = threadRoom && allConversations.find(view => view.id === threadRoom);
  const floatingRoom = popup?.scope === storage.scope && popup.id !== current && allConversations.find(view => view.id === popup.id);
  const openPopup = (id: string) => {
    if (current === id) location.hash = "#/chat";
    setPopup({ id, scope: storage.scope, minimized: false });
    if (narrow) setDrawer(false);
  };
  function saveRow(work: Promise<unknown>) {
    setNavError("");
    void work.then(load, failure => setNavError(errorText(failure)));
  }
  function directChanged(id: string, action: DirectAction) {
    if (action === "hide" || action === "delete") {
      if (action === "delete") storage?.timelines.forget(id);
      if (currentRef.current === id) location.hash = "#/chat";
      setPopup(previous => previous?.id === id ? undefined : previous);
      setThreadBrowser(previous => previous?.room === id ? undefined : previous);
    } else {
      // A block also changes shared spaces that are already open.
      setMembershipVersion(version => version + 1);
    }
    load();
  }
  function directAction(view: ConversationView, action: DirectAction) {
    if (action === "block" || action === "delete") {
      setDirectRequest({ view, action });
      return;
    }
    setNavError("");
    const change = action === "hide" ? { hidden: true } : { blocked: false };
    void chatApi.preference({ conversation: view.id, ...change })
      .then(() => directChanged(view.id, action), failure => setNavError(errorText(failure)));
  }
  function markUnread(id: string, message: string, thread?: string) {
    if (current === id && (!thread || (place.view === "conversation" && place.thread === thread))) location.hash = "#/chat";
    if (popup?.id === id && !thread) setPopup(undefined);
    saveRow(chatApi.markUnread(id, message, thread));
  }
  const closeNarrowDrawer = () => { if (narrow) setDrawer(false); };
  const groupOf = (view: ConversationView) => groups?.[view.id] ?? (view.kind === "space" ? "spaces" : "direct");
  const unassigned = allConversations.filter(view => !sectionByConversation.has(view.id));
  const directMessages = unassigned.filter(view => groupOf(view) === "direct")
    .sort((a, b) => Number(b.kind === "self") - Number(a.kind === "self"));
  const spaces = unassigned.filter(view => groupOf(view) === "spaces");
  const people = [...new Map(allConversations.flatMap((view) => view.people).map((person) => [person.id, person])).values()] as ChatPerson[];
  const navLink = (href: string, label: string, icon: React.ReactNode, active: boolean, count = 0) =>
    <a className="ch-shortcut" href={href} aria-current={active ? "page" : undefined}>{icon}<span>{label}</span>{count > 0 && <span className="ch-badge" aria-label={t("chat.unreadCount", { count })}>{count}</span>}</a>;
  const DRAG_MIME = "application/x-ow-chat-conversation";
  const onSectionDragOver = (targetKey: string) => (event: DragEvent<HTMLElement>) => {
    if (!draggingRef.current || draggingRef.current.section === targetKey) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dropTarget !== targetKey) setDropTarget(targetKey);
  };
  const onSectionDragLeave = (targetKey: string) => (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === targetKey) {
      setDropTarget(null);
    }
  };
  const onSectionDrop = (targetKey: string, targetSectionId: string | null) => (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropTarget(null);
    const dragged = draggingRef.current;
    setDragging(false);
    const convId = dragged?.id;
    draggingRef.current = null;
    if (!convId) return;
    if (dragged.section === targetKey) return;
    const group = targetKey === "default:direct" ? "direct" : targetKey === "default:spaces" ? "spaces" : undefined;
    assignConversation(convId, targetSectionId, group);
  };
  const unreadSummary = (items: ConversationView[], showDot = true) => {
    let unread = 0;
    let threads = 0;
    let mentions = 0;
    for (const item of items) {
      mentions += item.mentions;
      if (item.muted) continue;
      unread += item.unread;
      threads += item.threadUnread;
    }
    if (!unread && !threads && !mentions) return null;
    return <>
      {mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
      {unread > 0 ? <span className="ch-badge" aria-label={t("chat.unreadMessages", { count: unread })}>{unread}</span>
        : showDot && threads > 0 && <span className="ch-dot" data-tooltip={t("chat.unreadThreads", { count: threads })} aria-label={t("chat.unreadThreads", { count: threads })}/>}
    </>;
  };
  function conversationOptions(view: ConversationView, home: boolean) {
    const assignedSectionId = sectionByConversation.get(view.id);
    const section = assignedSectionId ?? "default:" + groupOf(view);
    return <>
      {home && !narrow && <Button icon={PictureInPicture} onClick={() => openPopup(view.id)}>{t("chat.popup.open")}</Button>}
      {!home && view.kind !== "self" && <button type="button" onClick={() => saveRow(chatApi.preference({ conversation: view.id, pinned: !view.pinned }))}>
        <Pin size={20} filled={view.pinned}/>{t(view.pinned ? "chat.unpinConversation" : "chat.pin")}</button>}
      <ConversationNotifications conversation={view} menu durations={status && "configured" in status ? status.notificationPauseMinutes : undefined} onSaved={changes => {
        setConversations(rows => rows?.map(row => row.id === view.id ? { ...row, ...changes } : row));
        load();
      }}/>
      <details>
        <summary><FolderInput size={20}/>{t("chat.sections.moveTo")}</summary>
        {sections.map((sec) => {
          const active = assignedSectionId === sec.id;
          return <button key={sec.id} type="button" disabled={active} onClick={() => assignConversation(view.id, sec.id)}>
            {active ? <Check size={16}/> : <FolderInput size={16}/>}<span>{sec.name}</span>
          </button>;
        })}
        {(["direct", "spaces"] as const).map(group => section !== "default:" + group && (
          <button key={group} type="button" onClick={() => assignConversation(view.id, null, group)}>
            <FolderInput size={16}/><span>{t(group === "direct" ? "chat.directMessages" : "chat.spaces")}</span>
          </button>
        ))}
        <button type="button" onClick={() => setSectionDialog({ assignConversation: view.id })}>
          <Plus size={16}/><span>{t("chat.sections.moveToNew")}</span>
        </button>
      </details>
      {view.kind === "direct" && <><hr/><DirectActions view={view} home={home} onAction={directAction}/></>}
    </>;
  }
  const conversationLink = (view: ConversationView) => {
    const name = nameOf(view, me, t);
    const unread = !view.muted && (view.unread > 0 || view.threadUnread > 0);
    const dot = unread && view.unread === 0 ? t("chat.unreadThreads", { count: view.threadUnread }) : undefined;
    const other = view.people.find((person) => person.id !== me) ?? view.people[0];
    const peerDeparted = view.kind === "direct" && Boolean(view.peerDeparted || other?.state === "departed" || other?.state === "erased");
    const peerErased = view.peerState === "erased" || other?.state === "erased";
    const section = sectionByConversation.get(view.id) ?? "default:" + groupOf(view);
    const row = <div
      key={view.id}
      className="ch-nav-row"
      onContextMenu={event => {
        event.preventDefault();
        event.currentTarget.querySelector<HTMLButtonElement>(".ch-nav-more .popover-trigger")?.click();
      }}
      draggable
      onDragStart={(event) => {
        setDragging(true);
        draggingRef.current = { id: view.id, section };
        event.dataTransfer.setData(DRAG_MIME, view.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={() => { setDragging(false); draggingRef.current = null; setDropTarget(null); }}
    >
      <a draggable={false} className={`ch-nav-item ${unread ? "unread" : ""}`} data-ignored={view.muted || undefined} data-pinned={view.pinned ? "true" : undefined} data-kind={view.kind} href={`#${chatRoute({ conversation: view.id })}`} aria-current={!inHome && current === view.id ? "page" : undefined}>
        {view.kind === "space" || view.kind === "group"
          ? <ConversationAvatar conversation={view} size={24}/>
          : <Avatar person={other} size={24}/>}
        <span className="ch-nav-name">{name}</span>
        {view.pinned && <span className="ch-pin-badge" title={t("chat.pinned")} aria-label={t("chat.pinned")}><Pin size={14} filled/></span>}
        {view.kind === "ephemeral" && <span className={`ch-chip ch-ephemeral-badge ch-ephemeral-nav ${view.ephemeral?.endedAt !== undefined ? "ended" : ""}`}
          aria-label={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}
          title={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}><Clock3 size={14}/></span>}
        {peerDeparted && <span className="ch-nav-former">{t(peerErased ? "chat.deletedUser" : "chat.formerMember")}</span>}
        {view.muted && <span className="ch-ignored-icon" role="img" title={t("chat.notify.ignored")} aria-label={t("chat.notify.ignored")}><BellOff size={16}/></span>}
        {unreadSummary([view], false)}
      </a>
      {dot && <Button className="ch-thread-dot" aria-label={dot} data-tooltip={dot}
        onClick={() => setThreadBrowser({ room: view.id, fromDrawer: true, unreadFollowed: true })}>
        <span className="ch-dot"/>
      </Button>}
      {view.huddle && calls.ready && view.may.call.allowed && <IconButton className="ch-nav-huddle" size="sm"
        icon={Headphones} label={t("chat.huddle.joinIn", { name })}
        onClick={() => { closeNarrowDrawer(); calls.open(view.huddle!); }}/>}
      {!narrow && <button type="button" className="ch-row-popup" title={t("chat.popup.open")} aria-label={t("chat.popup.open")} onClick={() => openPopup(view.id)}><PictureInPicture size={18}/></button>}
      <Popover className="ch-nav-more" label={t("chat.sections.conversationActions", { name })} icon={<EllipsisVertical size={16}/>}>
        {view.unread || view.threadUnread || view.mentions ? <button type="button" onClick={() => saveRow(chatApi.readAll(view.id))}>
          <MarkChatRead size={20}/>{t("chat.markAllAsRead")}</button>
          : view.last && <button type="button" onClick={() => markUnread(view.id, view.last!.id)}>
            <MarkChatUnread size={20}/>{t("chat.markAsUnread")}</button>}
        {conversationOptions(view, false)}
      </Popover>
    </div>;
    if (!view.hasThreads || (view.kind !== "space" && view.kind !== "group")) return row;
    return <ThreadBranch key={JSON.stringify([scope, view.id])} view={view} name={name}
      onBrowse={() => setThreadBrowser({ room: view.id, fromDrawer: true })} onNavigate={closeNarrowDrawer}
      active={place.view === "conversation" && current === view.id ? place.thread : undefined}>{row}</ThreadBranch>;
  };

  const newChatMenuItems = (
    <>
      <button type="button" onClick={() => setDialog("conversation")}>{t("chat.startConversation")}</button>
      {ephemeralPolicy?.enabled && <button type="button" onClick={() => { setEphemeralTarget(undefined); setDialog("ephemeral"); }}>{t("chat.ephemeral.start")}</button>}
      <button type="button" onClick={() => setDialog("find")}>{t("chat.find.open")}</button>
      <button type="button" onClick={() => void chatApi.self().then((view) => { load(); location.hash = `#${chatRoute({ conversation: view.id })}`; })}>{t("chat.self.open")}</button>
      <button type="button" onClick={() => setDialog("space")}>{t("chat.createSpace")}</button>
      <a href="#/chat/browse">{t("chat.browseSpaces")}</a>
      <button type="button" onClick={() => setSectionDialog({})}>{t("chat.sections.create")}</button>
    </>
  );

  // Packs with a sidebar header hide that slot on phones. Keep the Chat drawer in the overlay layer there.
  const floating = headerAction && narrow;
  const renderConversation = (id: string, floating: boolean) => {
    const target = !floating && place.view === "conversation" ? place : undefined;
    return <Conversation onDirectAction={directAction} calls={calls} narrow={narrow} key={JSON.stringify([storage.scope, id, membershipVersion])} storage={storage} id={id} thread={target?.thread} message={target?.message} ask={target?.ask} me={me} catalog={files} translation={offered ? { automatic: offered.automatic.value } : undefined}
      manageMembers={new URLSearchParams(route.split("?")[1]).get("manage") === "members" && current === id}
          requestedTool={target && !inHome && !target.thread && pendingTool?.scope === storage.scope && pendingTool.id === id ? pendingTool.tool : undefined}
          onExpandTool={tool => {
            setPendingTool({ id, scope: storage.scope, tool });
            location.hash = conversationHref({ conversation: id });
          }}
          initialView={conversations?.find(row => row.id === id && row.people[0]?.id === me)}
          ephemeralPolicy={ephemeralPolicy} onStartEphemeral={(person) => { setEphemeralTarget(person); setDialog("ephemeral"); }}
          quickReactions={quickReactions} onQuickReactionUsed={onQuickReactionUsed} onQuickReactionUnavailable={onQuickReactionUnavailable} hasMailbox={hasMailbox} hasTasks={hasTasks}
          popup={floating ? { minimize: () => setPopup(previous => previous && { ...previous, minimized: true }), close: () => setPopup(undefined) } : undefined}
          onPopup={!floating && !inHome && !narrow ? () => openPopup(id) : undefined}
          onLeft={() => { load(); if (floating) setPopup(undefined); else location.hash = "#/chat"; }} onChanged={load} onBrowseThreads={room => setThreadBrowser({ room, fromDrawer: false })}/>;
  };
  // The server orders custom sections. Insert the two device-local built-ins into that order.
  const order = sections.map(section => section.id);
  const slots = positions ?? { direct: 0, spaces: 1 };
  for (const [key, position] of Object.entries(slots).sort((a, b) => a[1] - b[1])) order.splice(position, 0, key);
  const moveSection = (source: string, target: string) => {
    if (source === target || !order.includes(source)) return;
    const next = order.filter(key => key !== source);
    next.splice(order.indexOf(target), 0, source);
    const direct = next.indexOf("direct");
    const spaces = next.indexOf("spaces");
    setPositions({ direct, spaces });
    storage.sections.place(direct, spaces);
    const custom = next.filter(key => key !== "direct" && key !== "spaces");
    if (custom.some((key, index) => key !== sections[index]?.id)) {
      const previous = sections;
      setSections(custom.map(key => sections.find(section => section.id === key)!));
      void chatApi.reorderSections(custom).then(setSections, failure => {
        setSections(previous);
        setPositions(slots);
        storage.sections.place(slots.direct, slots.spaces);
        setNavError(errorText(failure));
      });
    }
  };
  const navigation = (
      <nav className="ch-drawer" data-dragging={dragging} aria-label={t("chat.navigation")}>
        {(!headerAction || floating) && (
          <Popover className="ch-new" label={t("chat.newChat")} align="start" icon={<><MessageSquarePlus size={20}/><span>{t("chat.newChat")}</span></>}>
            {newChatMenuItems}
          </Popover>
        )}
        {navLink("#/chat", t("chat.home"), <House size={20} filled={showHome}/>, showHome)}
        {navLink("#/chat/mentions", t("chat.mentions"), <AtSign size={20}/>, place.view === "mentions", inbox.mentions + allConversations.reduce((sum, view) => sum + view.mentions, 0))}
        {navLink("#/chat/starred", t("chat.starred"), <Star size={20} filled={place.view === "starred"}/>, place.view === "starred")}
        {navError && <p role="alert" className="ch-error">{navError}</p>}
        {dragging && <div className="ch-create-drop" onDragOver={event => event.preventDefault()} onDrop={event => {
          event.preventDefault();
          if (draggingRef.current) setSectionDialog({ assignConversation: draggingRef.current.id });
          draggingRef.current = null;
          setDropTarget(null);
          setDragging(false);
        }}><FolderInput size={20}/>{t("chat.sections.drop")}</div>}
        {agentsNav}
        {invitations.length > 0 && <section className="ch-invitations" aria-label={t("chat.invitations.title")}>
          <h2>{t("chat.invitations.title")}</h2>
          {invitationError && <p className="ch-error" role="alert">{invitationError}</p>}
          <ul className="ch-invitation-list">
            {invitations.map((inv) => <li key={inv.id} className="ch-invitation-item">
              <div className="ch-invitation-meta">
                <strong>{inv.conversationName || inv.invitedBy.name}</strong>
                {inv.external && <External/>}
                <small>{t("chat.invitations.from", { name: inv.invitedBy.name })}</small>
              </div>
              <div className="ch-invitation-actions">
                <button type="button" className="text-button" onClick={() => {
                  setInvitationError("");
                  void chatApi.respondInvitation(inv.id, true)
                    .then((res) => { load(); location.hash = `#${chatRoute({ conversation: res.conversation })}`; })
                    .catch((failure) => setInvitationError(errorText(failure)));
                }}>{t("chat.invitations.accept")}</button>
                <button type="button" className="text-button" onClick={() => {
                  setInvitationError("");
                  void chatApi.respondInvitation(inv.id, false)
                    .then(load)
                    .catch((failure) => setInvitationError(errorText(failure)));
                }}>{t("chat.invitations.decline")}</button>
              </div>
            </li>)}
          </ul>
        </section>}
        {order.map(key => {
          const index = sections.findIndex(section => section.id === key);
          const sec = sections[index];
          const builtin = key === "direct" ? "direct" : "spaces";
          const items = sec ? allConversations.filter(view => sectionByConversation.get(view.id) === key) : key === "direct" ? directMessages : spaces;
          const target = sec?.id ?? "default:" + key;
          return <DrawerSection key={storage.scope + key} id={key} storage={storage} me={me} items={items} current={current ?? threadRoom}
            name={sec?.name ?? t(key === "direct" ? "chat.directMessages" : "chat.spaces")}
            empty={t(sec ? "chat.sections.empty" : key === "direct" ? "chat.noDirectMessages" : "chat.noSpaces")}
            collapsed={sec?.collapsed ?? builtinCollapsed[builtin]} toggle={() => sec ? toggleCustomCollapsed(sec) : toggleBuiltinCollapsed(builtin)}
            row={conversationLink} badges={unreadSummary} highlight={dropTarget === target} move={source => moveSection(source, key)}
            onDragOver={onSectionDragOver(target)} onDragLeave={onSectionDragLeave(target)} onDrop={onSectionDrop(target, sec?.id ?? null)}
            actions={sec && <>
                <button type="button" onClick={() => setSectionDialog({ section: sec })}><Pencil size={16}/><span>{t("chat.sections.rename")}</span></button>
                <button type="button" disabled={index === 0} onClick={() => moveSectionOrder(index, -1)}><ArrowUp size={16}/><span>{t("chat.sections.moveUp")}</span></button>
                <button type="button" disabled={index === sections.length - 1} onClick={() => moveSectionOrder(index, 1)}><ArrowDown size={16}/><span>{t("chat.sections.moveDown")}</span></button>
                <button type="button" className="ch-danger" onClick={() => removeSection(sec)}><Trash2 size={16}/><span>{t("chat.sections.delete")}</span></button>
            </>}/>;
        })}
        <InboxSection inbox={inbox} current={activeFeed?.id}/>
        <button type="button" className="ch-new-section" onClick={() => setSectionDialog({})}>
          <Plus size={16}/><span>{t("chat.sections.create")}</span>
        </button>
      </nav>
  );

  return <PageSurface
    {...surfaceBase}
    className={`ch ${drawer ? "drawer-open" : ""}`}
    chrome={chatChrome}
    sidebarAction={headerAction ? (
      <Popover label={t("chat.newChat")} align="start" icon={<MessageSquarePlus size={18}/>}>
        {newChatMenuItems}
      </Popover>
    ) : undefined}
    sidebar={floating ? undefined : navigation}
    overlays={<>
      {floating && navigation}
      {floatingRoom && popup && <section className="ch-popup ch-content" aria-label={t("chat.popup.title")} data-presentation-message={messagePresentation}>
        {popup.minimized ? <div className="ch-popup-bar">
          <button type="button" title={t("chat.popup.restore")} onClick={() => setPopup({ ...popup, minimized: false })}>
            <PictureInPicture size={18}/><strong>{nameOf(floatingRoom, me, t)}</strong>{unreadSummary([floatingRoom])}</button>
          <IconButton icon={X} label={t("chat.closeConversation")} onClick={() => setPopup(undefined)}/>
        </div> : renderConversation(floatingRoom.id, true)}
      </section>}
      {drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
      {browse && <ThreadBrowser blocked={browse.blockedSenders} unreadFollowed={threadBrowser?.unreadFollowed} inHome={inHome && !browsingFromDrawer} key={JSON.stringify([scope, browse.id, membershipVersion])} conversation={browse.id} name={nameOf(browse, me, t)} onClose={() => setThreadBrowser(undefined)} onNavigate={closeNarrowDrawer}/>}
      {settingsOpen && ready && <ChatSettings splitPane={splitPane} onSplitPane={changeSplitPane} automatic={offered?.automatic} onClose={() => setSettingsOpen(false)}
        onChanged={(automatic) => setTranslation((current) => current && { ...current, status: { ...current.status, automatic } })}/>}
      {directRequest && <DirectConfirmation request={directRequest} me={me} onClose={() => setDirectRequest(undefined)}
        onDone={() => { directChanged(directRequest.view.id, directRequest.action); setDirectRequest(undefined); }}/>}
      {dialog === "quiet" && "configured" in status && <DoNotDisturbDialog until={paused ? pausedUntil : null}
        durations={status.notificationPauseMinutes} onClose={() => setDialog(undefined)}
        onSaved={until => { setPausedUntil(until); setDialog(undefined); }}/>}
      {dialog === "conversation" && <NewConversationDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {dialog === "ephemeral" && ephemeralPolicy && <NewEphemeralDialog me={me} policy={ephemeralPolicy} initialPerson={ephemeralTarget} onClose={() => { setDialog(undefined); setEphemeralTarget(undefined); }} onMade={(view) => { setDialog(undefined); setEphemeralTarget(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {dialog === "find" && <FindChatDialog onClose={() => setDialog(undefined)} onFound={found}/>}
      {dialog === "space" && <NewSpaceDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {sectionDialog && <SectionDialog section={sectionDialog.section} assignConversation={sectionDialog.assignConversation} onClose={() => setSectionDialog(undefined)} onSaved={() => { setSectionDialog(undefined); load(); }}/>}
    </>}
  >
      <HomePane value={inHome}><div className="ch-content" data-presentation-message={messagePresentation} data-home={showHome ? (inHome ? "reading" : "list") : undefined}>
        {!inConversation && calls.placement}
        {showHome && <HomeColumn key={storage.scope} storage={storage} split={split}>
          <HomeList conversations={conversations} me={me} current={place.view === "search" ? place.conversation : current}
            currentThread={place.view === "conversation" ? place.thread : undefined} split={split}
            actions={{ save: saveRow, markUnread, options: view => conversationOptions(view, true) }}/>
        </HomeColumn>}
        {place.view === "agent" ? privateConversation || <EmptyPanel text={t("chat.agentUnavailable")}/>
          : place.view === "task" ? <TaskView key={JSON.stringify([storage.scope, place.conversation, place.id, membershipVersion])} conversation={place.conversation} id={place.id} me={me}/>
          : place.view === "conversation" ? renderConversation(place.conversation, false)
          : place.view === "app" ? Stream && activeFeed
            ? <Stream key={storage.scope + activeFeed.id} title={appName(activeFeed, locale)} appId={activeFeed.id}/>
            : <EmptyPanel text={t("chat.feedUnavailable")}/>
          : place.view === "mentions" && Stream ? <Stream key={storage.scope} title={t("chat.mentions")} historyApp={app.id} mentions={history} emptyHistory={<ChatEmptyState mentions/>}/>
          : place.view === "mentions" ? <MentionsList conversations={conversations ?? []} me={me}/>
          : place.view === "starred" ? <StarredView conversations={conversations} me={me} refreshKey={starredVersion}/>
          : place.view === "browse" ? <BrowseSpaces onJoined={(id) => { load(); location.hash = `#${chatRoute({ conversation: id })}`; }}/>
          : place.view === "search" ? <SearchView key={route} inHome={inHome} place={place} conversations={conversations ?? []} me={me} people={people}/>
          : split && <HomeSelection/>}
      </div></HomePane>
  </PageSurface>;
}
