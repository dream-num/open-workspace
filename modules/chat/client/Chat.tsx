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
import { ArrowDown, ArrowUp, AtSign, Check, ChevronDown, ChevronRight, Clock3, EllipsisVertical, FolderInput, Headphones, House, Menu, MessageSquarePlus, Moon, Pencil, Pin, Plus, Settings, Star, Trash2 } from "@open-workspace/client-core/ui/icons";
import type { Availability } from "@open-workspace/core/capability";
import type { TranslationStatus } from "@open-workspace/core/translation";
import type { EventEnvelope } from "@open-workspace/core/event";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import "./chat.css";
import { ChatLoading } from "./ChatLoading";
import { useNotificationPause } from "./useNotificationPause";
import { chatApi, type AgentHomeSpace } from "./api";
import { chatStorage } from "./local";
import { conversationRefresh, type Activity } from "./conversation-refresh";
import { useChatCalls } from "./ChatCalls";
import { ChatSearch } from "./ChatSearch";
import { Conversation, nameOf } from "./Conversation";
import { FindChatDialog, NewConversationDialog, NewEphemeralDialog, NewSpaceDialog, SectionDialog } from "./Dialogs";
import { ThreadBranch, ThreadBrowser } from "./ThreadNavigation";
import { ConversationAvatar } from "./GroupAvatar";
import { ChatSettings } from "./Settings";
import { conversationHref, inHomePane, searchHref } from "./home-pane";
import { taskPlace, TaskView } from "./Task";
import { Avatar, External } from "./Message";
import { BrowseSpaces, EmptyPanel, HomeList, HomeSelection, MentionsList, SearchView, StarredView } from "./Views";

/*
 * Chat as Google Chat lays it out (docs/ui/chat.md): a bar with the product, the search field, the launcher and the
 * account; a drawer with New chat, the shortcuts Home, Mentions and Starred, then the agents (the person's own and the
 * organization's agents they may ask), the direct messages and the spaces;
 * and the panels: Home with its selected conversation, or a full conversation with its thread. Live events (K2)
 * update the lists, unread marks and browser notifications where the person allowed them (CHAT-033).
 */

const DIRECT_PREVIEW_SIZE = 5;

/** Keep the existing activity order, reserving space for the open conversation and explicit pins. */
function directPreview(items: ConversationView[], current?: string) {
  const visible = new Set(items.filter(view => view.kind === "self" || view.pinned || view.id === current).map(view => view.id));
  for (const view of items) {
    if (visible.size >= DIRECT_PREVIEW_SIZE) break;
    visible.add(view.id);
  }
  return { preview: items.filter(view => visible.has(view.id)), hidden: items.filter(view => !visible.has(view.id)) };
}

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
  const agentApp = appById("agent");
  const AgentPage = agentApp && !turnedOff(agentApp, who?.servicesOff) ? agentApp.Page : undefined;
  const [status, setStatus] = useState<Status>();
  const [conversations, setConversations] = useState<ConversationView[]>();
  const [sections, setSections] = useState<ChatSectionView[]>([]);
  const [showAllDirect, setShowAllDirect] = useState(false);
  const [builtinCollapsed, setBuiltinCollapsed] = useState<BuiltinCollapsed>(OPEN_SECTIONS);
  const [agentHome, setAgentHome] = useState<{ scope: string; spaces: AgentHomeSpace[] }>();
  const [sectionDialog, setSectionDialog] = useState<{ section?: ChatSectionView; assignConversation?: string }>();
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const draggingRef = useRef<{ id: string; kind: ConversationView["kind"]; section: string | null } | null>(null);
  const [invitations, setInvitations] = useState<ChatInvitationView[]>([]);
  const [invitationError, setInvitationError] = useState("");
  const [threadBrowser, setThreadBrowser] = useState<{ room: string; fromDrawer: boolean }>();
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
  const [dialog, setDialog] = useState<"conversation" | "ephemeral" | "space" | "find">();
  const [ephemeralTarget, setEphemeralTarget] = useState<ChatPerson>();
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const paused = useNotificationPause(pausedUntil);
  const [permission, setPermission] = useState(() => typeof Notification === "undefined" ? "denied" : Notification.permission);
  const current = place.view === "conversation" || place.view === "task" ? place.conversation : undefined;
  const [splitPane, setSplitPane] = useState(() => storage?.splitPane.get() ?? true);
  const inHome = (place.view === "conversation" || place.view === "search") && inHomePane(route);
  const showHome = place.view === "home" || place.view === "threads" || inHome;
  const split = !narrow && (inHome || splitPane);
  const searchInHome = inHome || (showHome && split);
  function toggleSplitPane() {
    storage?.splitPane.set(!split);
    setSplitPane(!split);
    if (inHome) location.hash = "#/chat";
  }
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
  // Recheck on entry. The shared availability cache coalesces nearby switches.
  const inConversation = place.view === "conversation";
  const [summary, setSummary] = useState<{ scope: string; availability?: Availability }>();
  useEffect(() => {
    if (!ready || !scope || !inConversation) return;
    let live = true;
    void chatApi.summaryAvailability().then(availability => {
      if (live) setSummary(previous => previous?.scope === scope && previous.availability === availability ? previous : { scope, availability });
    }, () => { if (live) setSummary(undefined); });
    return () => { live = false; };
  }, [ready, scope, status, inConversation, current, who]);
  const feed = useRef<ReturnType<typeof conversationRefresh<ConversationView>>>(undefined);
  const load = useCallback(() => feed.current?.reload(), []);
  useEffect(() => {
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
    setShowAllDirect(false);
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
  const assignConversation = (conversationId: string, targetSectionId: string | null) => {
    const previous = sections;
    setSections((prev) => prev.map((entry) => {
      const filtered = entry.conversations.filter((id) => id !== conversationId);
      return entry.id === targetSectionId ? { ...entry, conversations: [...filtered, conversationId] } : { ...entry, conversations: filtered };
    }));
    void chatApi.assignSection(conversationId, targetSectionId).catch(() => setSections(previous));
  };
  useEffect(() => {
    if (ready) {
      void chatApi.preference({}).then((answer) => {
        setPausedUntil(answer.pausedUntil);
        setQuickReactions(normalizeQuickReactions(answer.quickReactions));
      }, () => {});
    }
  }, [ready, scope]);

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
    if ((type === "membership.changed" || type === "conversation.cleared") && room === currentRef.current) {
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
    if (!message) return;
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
  function submit(search: string) {
    setOverlayOpen(false);
    const params = new URLSearchParams();
    if (search) params.set("q", search);
    if (place.view === "search" && place.type) params.set("type", place.type);
    location.hash = searchHref(params, searchInHome);
  }
  const pause = (minutes: number | null) => void chatApi.preference({ pausedUntil: minutes === null ? null : Date.now() + minutes * 60_000 }).then((answer) => setPausedUntil(answer.pausedUntil));
  const quietLabel = t(paused ? "chat.doNotDisturbOn" : "chat.doNotDisturb");
  const quietMenu = ready && <details className="account-card ch-quiet-menu">
    <summary className="account-row">
      <Moon size={18} filled={paused}/>
      <span className="account-row-label">{quietLabel}</span>
      <ChevronRight size={16} className="account-chevron"/>
    </summary>
    {paused ? <button type="button" onClick={() => pause(null)}>{t("chat.resumeNotifications")}</button> : <>
      <button type="button" onClick={() => pause(30)}>{t("chat.pauseFor", { minutes: 30 })}</button>
      <button type="button" onClick={() => pause(60)}>{t("chat.pauseFor", { minutes: 60 })}</button>
      <button type="button" onClick={() => pause(8 * 60)}>{t("chat.pauseHours", { hours: 8 })}</button>
    </>}
    {permission === "default" && <button type="button" onClick={() => void Notification.requestPermission().then(setPermission)}>{t("chat.allowBrowserNotifications")}</button>}
  </details>;

  const hasDrawer = Boolean(status && (ready || storage));
  const surfaceBase = {
    mode: "workspace" as const,
    app,
    title: appName(app, locale),
    barLeading: <button type="button" className="ch-icon-button" aria-label={t("chat.mainMenu")} title={t("chat.mainMenu")} aria-expanded={hasDrawer ? drawer : false} disabled={!hasDrawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>,
    barSearch: ready ? <ChatSearch key={JSON.stringify([storage?.scope, route])} initial={place.view === "search" ? place.query : ""}
      conversations={conversations} current={current} me={me} onFound={id => found(id, searchInHome)} onSearch={submit}/> : undefined,
    barActions: ready && <IconButton icon={Settings} label={t("chat.settings.title")} onClick={() => setSettingsOpen(true)}/>,
    accountStatus: ready && paused ? { label: quietLabel, icon: <span className="ch-account-moon" aria-hidden><Moon size={14} filled/></span> } : undefined,
    accountItems: quietMenu,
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

  // The private agent uses its own conversation service, including on an installation without a Matrix server.
  if (status && !ready) {
    return <PageSurface
      {...surfaceBase}
      className={`ch ${drawer ? "drawer-open" : ""}`}
      chrome={chatChrome}
      sidebar={<nav className="ch-drawer" aria-label={t("chat.navigation")}>
        <a className="ch-shortcut" href="#/chat" aria-current={place.view !== "agent" ? "page" : undefined}><House size={20} filled={place.view !== "agent"}/><span>{t("chat.home")}</span></a>
        {agentsNav}
      </nav>}
      overlays={drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
    >
      <div className={`ch-content ${place.view === "agent" && privateConversation ? "ch-agent-only" : ""}`}>
        {place.view === "agent" && privateConversation ? privateConversation : (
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
  const closeNarrowDrawer = () => { if (narrow) setDrawer(false); };
  const self = allConversations.find((view) => view.kind === "self");
  const unassignedSelf = self && !sectionByConversation.has(self.id) ? self : undefined;
  const direct = allConversations.filter((view) => view.kind !== "space" && view.kind !== "self" && !sectionByConversation.has(view.id));
  const directMessages = unassignedSelf ? [unassignedSelf, ...direct] : direct;
  const { preview, hidden } = directPreview(directMessages, current ?? threadRoom);
  const spaces = allConversations.filter((view) => view.kind === "space" && !sectionByConversation.has(view.id));
  const people = [...new Map(allConversations.flatMap((view) => view.people).map((person) => [person.id, person])).values()] as ChatPerson[];
  const navLink = (href: string, label: string, icon: React.ReactNode, active: boolean) =>
    <a className="ch-shortcut" href={href} aria-current={active ? "page" : undefined}>{icon}<span>{label}</span></a>;
  const DRAG_MIME = "application/x-ow-chat-conversation";
  const canDropInto = (targetKey: string, targetSectionId: string | null): boolean => {
    const dragged = draggingRef.current;
    if (!dragged) return false;
    if (dragged.section === targetSectionId) return false;
    if (targetKey === "default:direct") return dragged.kind !== "space" && dragged.section !== null;
    if (targetKey === "default:spaces") return dragged.kind === "space" && dragged.section !== null;
    return true;
  };
  const onSectionDragOver = (targetKey: string, targetSectionId: string | null) => (event: DragEvent<HTMLElement>) => {
    if (!canDropInto(targetKey, targetSectionId) && !(draggingRef.current === null && event.dataTransfer.types.includes(DRAG_MIME))) return;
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
    const convId = event.dataTransfer.getData(DRAG_MIME) || dragged?.id;
    draggingRef.current = null;
    if (!convId) return;
    const item = allConversations.find((entry) => entry.id === convId);
    const currentSection = sectionByConversation.get(convId) ?? null;
    if (currentSection === targetSectionId) return;
    if (targetKey === "default:direct" && item?.kind === "space") return;
    if (targetKey === "default:spaces" && item && item.kind !== "space") return;
    assignConversation(convId, targetSectionId);
  };
  const unreadSummary = (items: ConversationView[]) => {
    let unread = 0;
    let threads = 0;
    let mentions = 0;
    for (const item of items) {
      unread += item.unread;
      threads += item.threadUnread;
      mentions += item.mentions;
    }
    if (!unread && !threads && !mentions) return null;
    return <>
      {mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
      {unread > 0 ? <span className="ch-badge" aria-label={t("chat.unreadMessages", { count: unread })}>{unread}</span>
        : threads > 0 && <span className="ch-dot" aria-label={t("chat.unreadThreads", { count: threads })}/>}
    </>;
  };
  const conversationLink = (view: ConversationView) => {
    const name = nameOf(view, me, t);
    const unread = view.unread > 0 || view.threadUnread > 0;
    const other = view.people.find((person) => person.id !== me) ?? view.people[0];
    const peerDeparted = view.kind === "direct" && Boolean(view.peerDeparted || other?.state === "departed" || other?.state === "erased");
    const peerErased = view.peerState === "erased" || other?.state === "erased";
    const assignedSectionId = sectionByConversation.get(view.id) ?? null;
    const defaultSectionLabel = t(view.kind === "space" ? "chat.spaces" : "chat.directMessages");
    const row = <div
      key={view.id}
      className="ch-nav-row"
      draggable
      onDragStart={(event) => {
        draggingRef.current = { id: view.id, kind: view.kind, section: assignedSectionId };
        event.dataTransfer.setData(DRAG_MIME, view.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragEnd={() => { draggingRef.current = null; setDropTarget(null); }}
    >
      <a className={`ch-nav-item ${unread ? "unread" : ""}`} data-pinned={view.pinned ? "true" : undefined} data-kind={view.kind} href={`#${chatRoute({ conversation: view.id })}`} aria-current={!inHome && current === view.id ? "page" : undefined}>
        {view.kind === "space" || view.kind === "group"
          ? <ConversationAvatar conversation={view} size={24}/>
          : <Avatar person={other} size={24}/>}
        <span className="ch-nav-name">{name}</span>
        {view.pinned && <span className="ch-pin-badge" title={t("chat.pinned")} aria-label={t("chat.pinned")}><Pin size={14} filled/></span>}
        {view.kind === "ephemeral" && <span className={`ch-chip ch-ephemeral-badge ch-ephemeral-nav ${view.ephemeral?.endedAt !== undefined ? "ended" : ""}`}
          aria-label={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}
          title={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}><Clock3 size={14}/></span>}
        {peerDeparted && <span className="ch-nav-former">{t(peerErased ? "chat.deletedUser" : "chat.formerMember")}</span>}
        {view.mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
        {view.unread > 0 ? <span className="ch-badge" aria-label={t("chat.unreadMessages", { count: view.unread })}>{view.unread}</span>
          : view.threadUnread > 0 && <span className="ch-dot" aria-label={t("chat.unreadThreads", { count: view.threadUnread })}/>}
      </a>
      {view.huddle && calls.ready && view.may.call.allowed && <button type="button" className="ch-nav-huddle"
        title={t("chat.huddle.joinIn", { name })} aria-label={t("chat.huddle.joinIn", { name })}
        onClick={() => { closeNarrowDrawer(); calls.open(view.huddle!); }}><Headphones size={18}/></button>}
      <Popover className="ch-nav-more" label={t("chat.sections.conversationActions", { name })} icon={<EllipsisVertical size={16}/>}>
        <p className="ch-menu-label">{t("chat.sections.moveTo")}</p>
        {sections.map((sec) => {
          const active = assignedSectionId === sec.id;
          return <button key={sec.id} type="button" disabled={active} onClick={() => assignConversation(view.id, sec.id)}>
            {active ? <Check size={16}/> : <FolderInput size={16}/>}<span>{sec.name}</span>
          </button>;
        })}
        {assignedSectionId !== null && <button type="button" onClick={() => assignConversation(view.id, null)}>
          <FolderInput size={16}/><span>{t("chat.sections.moveToDefault", { section: defaultSectionLabel })}</span>
        </button>}
        <button type="button" onClick={() => setSectionDialog({ assignConversation: view.id })}>
          <Plus size={16}/><span>{t("chat.sections.moveToNew")}</span>
        </button>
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
  const navigation = (
      <nav className="ch-drawer" aria-label={t("chat.navigation")}>
        {(!headerAction || floating) && (
          <Popover className="ch-new" label={t("chat.newChat")} align="start" icon={<><MessageSquarePlus size={20}/><span>{t("chat.newChat")}</span></>}>
            {newChatMenuItems}
          </Popover>
        )}
        {navLink("#/chat", t("chat.home"), <House size={20} filled={showHome}/>, showHome)}
        {navLink("#/chat/mentions", t("chat.mentions"), <AtSign size={20}/>, place.view === "mentions")}
        {navLink("#/chat/starred", t("chat.starred"), <Star size={20} filled={place.view === "starred"}/>, place.view === "starred")}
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
        <section
          className={`ch-section ${dropTarget === "default:direct" ? "drop-target" : ""}`}
          data-section="direct"
          aria-label={t("chat.directMessages")}
          onDragOver={onSectionDragOver("default:direct", null)}
          onDragLeave={onSectionDragLeave("default:direct")}
          onDrop={onSectionDrop("default:direct", null)}
        >
          <div className="ch-section-head">
            <h2 className="ch-section-heading">
              <button type="button" className="ch-section-toggle" aria-expanded={!builtinCollapsed.direct} onClick={() => toggleBuiltinCollapsed("direct")}>
                {builtinCollapsed.direct ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
                <span className="ch-section-title">{t("chat.directMessages")}</span>
                {builtinCollapsed.direct && unreadSummary(directMessages)}
              </button>
            </h2>
          </div>
          {!builtinCollapsed.direct && <>
            {(showAllDirect ? directMessages : preview).map(conversationLink)}
            {hidden.length > 0 && <button type="button" className="ch-direct-toggle" aria-expanded={showAllDirect} onClick={event => {
              if (showAllDirect) event.currentTarget.closest("nav")?.firstElementChild?.scrollIntoView({ block: "start" });
              setShowAllDirect(!showAllDirect);
            }}>
              <span>{showAllDirect ? t("chat.directLess") : t("chat.directMore", { count: hidden.length })}</span>
              {!showAllDirect && unreadSummary(hidden)}
            </button>}
            {directMessages.length === 0 && <p className="ch-nav-empty">{t("chat.noDirectMessages")}</p>}
          </>}
        </section>
        <section
          className={`ch-section ${dropTarget === "default:spaces" ? "drop-target" : ""}`}
          data-section="spaces"
          aria-label={t("chat.spaces")}
          onDragOver={onSectionDragOver("default:spaces", null)}
          onDragLeave={onSectionDragLeave("default:spaces")}
          onDrop={onSectionDrop("default:spaces", null)}
        >
          <div className="ch-section-head">
            <h2 className="ch-section-heading">
              <button type="button" className="ch-section-toggle" aria-expanded={!builtinCollapsed.spaces} onClick={() => toggleBuiltinCollapsed("spaces")}>
                {builtinCollapsed.spaces ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
                <span className="ch-section-title">{t("chat.spaces")}</span>
                {builtinCollapsed.spaces && unreadSummary(spaces)}
              </button>
            </h2>
          </div>
          {!builtinCollapsed.spaces && (spaces.length ? spaces.map(conversationLink) : <p className="ch-nav-empty">{t("chat.noSpaces")}</p>)}
        </section>
        {sections.map((sec, index) => {
          const items = allConversations.filter((view) => sectionByConversation.get(view.id) === sec.id);
          return <section
            key={sec.id}
            className={`ch-section ch-section-custom ${dropTarget === sec.id ? "drop-target" : ""}`}
            data-section={sec.id}
            aria-label={sec.name}
            onDragOver={onSectionDragOver(sec.id, sec.id)}
            onDragLeave={onSectionDragLeave(sec.id)}
            onDrop={onSectionDrop(sec.id, sec.id)}
          >
            <div className="ch-section-head">
              <h2 className="ch-section-heading">
                <button type="button" className="ch-section-toggle" aria-expanded={!sec.collapsed} onClick={() => toggleCustomCollapsed(sec)}>
                  {sec.collapsed ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
                  <span className="ch-section-title">{sec.name}</span>
                  {sec.collapsed && unreadSummary(items)}
                </button>
              </h2>
              <Popover className="ch-section-menu" label={t("chat.sections.options", { name: sec.name })} icon={<EllipsisVertical size={16}/>}>
                <button type="button" onClick={() => setSectionDialog({ section: sec })}><Pencil size={16}/><span>{t("chat.sections.rename")}</span></button>
                <button type="button" disabled={index === 0} onClick={() => moveSectionOrder(index, -1)}><ArrowUp size={16}/><span>{t("chat.sections.moveUp")}</span></button>
                <button type="button" disabled={index === sections.length - 1} onClick={() => moveSectionOrder(index, 1)}><ArrowDown size={16}/><span>{t("chat.sections.moveDown")}</span></button>
                <button type="button" className="ch-danger" onClick={() => removeSection(sec)}><Trash2 size={16}/><span>{t("chat.sections.delete")}</span></button>
              </Popover>
            </div>
            {!sec.collapsed && (items.length ? items.map(conversationLink) : <p className="ch-nav-empty">{t("chat.sections.empty")}</p>)}
          </section>;
        })}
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
      {drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
      {browse && <ThreadBrowser inHome={inHome && !browsingFromDrawer} key={JSON.stringify([scope, browse.id, membershipVersion])} conversation={browse.id} name={nameOf(browse, me, t)} onClose={() => setThreadBrowser(undefined)} onNavigate={closeNarrowDrawer}/>}
      {settingsOpen && ready && <ChatSettings automatic={offered?.automatic} onClose={() => setSettingsOpen(false)}
        onChanged={(automatic) => setTranslation((current) => current && { ...current, status: { ...current.status, automatic } })}/>}
      {dialog === "conversation" && <NewConversationDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {dialog === "ephemeral" && ephemeralPolicy && <NewEphemeralDialog me={me} policy={ephemeralPolicy} initialPerson={ephemeralTarget} onClose={() => { setDialog(undefined); setEphemeralTarget(undefined); }} onMade={(view) => { setDialog(undefined); setEphemeralTarget(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {dialog === "find" && <FindChatDialog onClose={() => setDialog(undefined)} onFound={found}/>}
      {dialog === "space" && <NewSpaceDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
      {sectionDialog && <SectionDialog section={sectionDialog.section} assignConversation={sectionDialog.assignConversation} onClose={() => setSectionDialog(undefined)} onSaved={() => { setSectionDialog(undefined); load(); }}/>}
    </>}
  >
      <div className="ch-content" data-presentation-message={messagePresentation} data-home={showHome ? (inHome ? "reading" : "list") : undefined}>
        {!inConversation && calls.placement}
        {showHome && <HomeList conversations={conversations} me={me} current={place.view === "search" ? place.conversation : current} split={split} onToggleSplit={narrow ? undefined : toggleSplitPane}/>}
        {place.view === "agent" ? privateConversation || <EmptyPanel text={t("chat.agentUnavailable")}/>
          : place.view === "task" ? <TaskView key={JSON.stringify([storage.scope, place.conversation, place.id, membershipVersion])} conversation={place.conversation} id={place.id} me={me}/>
          : place.view === "conversation" ? <Conversation calls={calls} inHome={inHome} key={JSON.stringify([storage.scope, place.conversation, membershipVersion])} storage={storage} id={place.conversation} thread={place.thread} message={place.message} ask={place.ask} me={me} catalog={files} translation={offered ? { automatic: offered.automatic.value } : undefined}
          initialView={conversations?.find(row => row.id === place.conversation && row.people[0]?.id === me)}
          summaryAvail={summary?.scope === storage.scope ? summary.availability : undefined}
          pauseDurations={status && "configured" in status ? status.notificationPauseMinutes : undefined} ephemeralPolicy={ephemeralPolicy} onStartEphemeral={(person) => { setEphemeralTarget(person); setDialog("ephemeral"); }}
          quickReactions={quickReactions} onQuickReactionUsed={onQuickReactionUsed} onQuickReactionUnavailable={onQuickReactionUnavailable} hasMailbox={hasMailbox} hasTasks={hasTasks}
          onLeft={() => { load(); location.hash = "#/chat"; }} onChanged={load} onBrowseThreads={room => setThreadBrowser({ room, fromDrawer: false })}/>
          : place.view === "mentions" ? <MentionsList conversations={conversations ?? []} me={me}/>
          : place.view === "starred" ? <StarredView conversations={conversations} me={me} refreshKey={starredVersion}/>
          : place.view === "browse" ? <BrowseSpaces onJoined={(id) => { load(); location.hash = `#${chatRoute({ conversation: id })}`; }}/>
          : place.view === "search" ? <SearchView key={route} inHome={inHome} place={place} conversations={conversations ?? []} me={me} people={people}/>
          : split && <HomeSelection/>}
      </div>
  </PageSurface>;
}
