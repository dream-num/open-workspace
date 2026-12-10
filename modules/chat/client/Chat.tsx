import { chatPlace, chatRoute, DEFAULT_QUICK_REACTIONS, type ChatInvitationView, type ChatPerson, type ConversationView, type EphemeralPolicy } from "@open-workspace/chat-contracts";
import { snippet } from "@open-workspace/chat-contracts/text";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { appById, appName, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { AppDisplayName, AppsLauncher, appPath, errorText, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { AtSign, Bell, BellOff, Clock3, House, Menu, MessageSquarePlus, Pin, Search, Settings, Star, Users, X } from "@open-workspace/client-core/ui/icons";
import type { TranslationStatus } from "@open-workspace/core/translation";
import type { EventEnvelope } from "@open-workspace/core/event";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import "./chat.css";
import { chatApi } from "./api";
import { chatStorage } from "./local";
import { Conversation, nameOf } from "./Conversation";
import { FindChatDialog, NewConversationDialog, NewEphemeralDialog, NewSpaceDialog } from "./Dialogs";
import { ChatSettings } from "./Settings";
import { taskPlace, TaskView } from "./Task";
import { Avatar, External } from "./Message";
import { BrowseSpaces, EmptyPanel, HomeList, MentionsList, SearchView, StarredView } from "./Views";

/*
 * Chat as Google Chat lays it out (docs/ui/chat.md): a bar with the product, the search field, the launcher and the
 * account; a drawer with New chat, the shortcuts Home, Mentions and Starred, then the direct messages and the spaces;
 * and the panels: the list, or an open conversation with its thread. Everything changes live as the server tells of
 * it (K2): the lists, the unread marks, and, where the person allowed them, the browser's notifications (CHAT-033).
 */

type Status = { configured: boolean; ready: boolean; reason?: string; ephemeral?: EphemeralPolicy; hasMailbox?: boolean; hasTasks?: boolean; quickReactions?: string[] } | { missing: string };

export default function Chat({ app, route, files }: AppPageProps) {
  const t = useT();
  const locale = useLocale();
  const who = useSession();
  const me = who?.principal?.user.id ?? "";
  const workspace = who?.principal?.workspace?.id;
  const storage = useMemo(() => workspace && me ? chatStorage(workspace, me) : undefined, [workspace, me]);
  const place = route.split("?")[0] === "/chat/agent" ? { view: "agent" as const } : taskPlace(route) ?? chatPlace(route);
  const agentApp = appById("agent");
  const AgentPage = agentApp && !turnedOff(agentApp, who?.servicesOff) ? agentApp.Page : undefined;
  const [status, setStatus] = useState<Status>();
  const [conversations, setConversations] = useState<ConversationView[]>();
  const [invitations, setInvitations] = useState<ChatInvitationView[]>([]);
  const [invitationError, setInvitationError] = useState("");
  const [drawer, setDrawer] = useState(() => window.matchMedia?.("(min-width: 900px)").matches ?? true);
  const [dialog, setDialog] = useState<"conversation" | "ephemeral" | "space" | "find">();
  const [ephemeralTarget, setEphemeralTarget] = useState<ChatPerson>();
  const [search, setSearch] = useState(place.view === "search" ? place.query : "");
  const routeSearchQuery = place.view === "search" ? place.query : undefined;
  useEffect(() => {
    if (routeSearchQuery !== undefined) setSearch(routeSearchQuery);
  }, [routeSearchQuery]);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const [permission, setPermission] = useState(() => typeof Notification === "undefined" ? "denied" : Notification.permission);
  const current = place.view === "conversation" || place.view === "task" ? place.conversation : undefined;
  const [membershipVersion, setMembershipVersion] = useState(0);
  const [starredVersion, setStarredVersion] = useState(0);
  const [quickReactions, setQuickReactions] = useState<string[]>([...DEFAULT_QUICK_REACTIONS]);
  const currentRef = useRef(current);
  currentRef.current = current;

  const refreshStatus = useCallback(() => {
    void chatApi.status().then((answer) => {
      setStatus(answer);
      if (answer.quickReactions?.length) setQuickReactions(answer.quickReactions.slice(0, 3));
    }, (failure) => setStatus({ missing: failure instanceof CapabilityRefusal && failure.code !== "not_found" ? failure.message : t("chat.notOnServer") }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { refreshStatus(); }, [refreshStatus]);
  const ready = status && "configured" in status && status.configured;
  const ephemeralPolicy = status && "configured" in status ? status.ephemeral : undefined;
  const hasMailbox = Boolean(status && "hasMailbox" in status && status.hasMailbox);
  const hasTasks = Boolean(status && "hasTasks" in status && status.hasTasks);
  const onQuickReactionUsed = useCallback((emoji: string) => {
    setQuickReactions((current) => [emoji, ...current.filter((item) => item !== emoji)].slice(0, 3));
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
  const load = useCallback(() => {
    void chatApi.conversations().then(setConversations, () => setConversations([]));
    void chatApi.invitations().then(setInvitations, () => setInvitations([]));
  }, []);
  useEffect(() => {
    if (ready) {
      load();
      void chatApi.preference({}).then((answer) => {
        setPausedUntil(answer.pausedUntil);
        if (answer.quickReactions?.length) setQuickReactions(answer.quickReactions.slice(0, 3));
      }, () => {});
    }
  }, [ready, load]);

  // Many events come together: the lists are read again once for them.
  const soon = useRef<number>(undefined);
  const reloadSoon = () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; load(); }, 150);
  };
  useEffect(() => () => window.clearTimeout(soon.current), []);
  useLiveEvents(ready ? ["chat.*"] : [], (event: EventEnvelope) => {
    reloadSoon();
    const type = event.type.slice(event.module.length + 1);
    if (type === "policy.changed") refreshStatus();
    if (type === "membership.changed" && (event.data as { conversation?: string }).conversation === currentRef.current) {
      // A rejoin can grant a different history window. Reopen with no state or requests from the old membership.
      setMembershipVersion((version) => version + 1);
    }
    if (type === "message.starred" || type === "preference.changed") {
      setStarredVersion((version) => version + 1);
    }
    if (type === "notification.created") void notify(event);
  }, () => {
    // Replay loss may hide a leave/rejoin and its updated history window. Reload the authorized view.
    setMembershipVersion((version) => version + 1);
    refreshStatus();
    reloadSoon();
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

  function submit(event: FormEvent) {
    event.preventDefault();
    const params = new URLSearchParams();
    if (search) params.set("q", search);
    if (place.view === "search" && place.type) params.set("type", place.type);
    location.hash = `#/chat/search?${params}`;
  }
  const pause = (minutes: number | null) => void chatApi.preference({ pausedUntil: minutes === null ? null : Date.now() + minutes * 60_000 }).then((answer) => setPausedUntil(answer.pausedUntil));
  const paused = pausedUntil !== null && pausedUntil > Date.now();

  const hasDrawer = Boolean(status && (ready || storage));
  const bar = <header className="ch-bar">
    <div className="ch-bar-start">
      <button type="button" className="ch-icon-button" aria-label={t("chat.mainMenu")} title={t("chat.mainMenu")} aria-expanded={hasDrawer ? drawer : false} disabled={!hasDrawer} onClick={() => setDrawer(!drawer)}><Menu size={24}/></button>
      <a className="ch-logo" href={appPath(app)}><ProductIcon kind={app.id} size={40}/><span>{appName(app, locale)}</span></a>
    </div>
    {ready ? <form className="ch-search-box" role="search" onSubmit={submit}>
      <button type="submit" aria-label={t("chat.search")} title={t("chat.search")}><Search size={22}/></button>
      <input type="search" aria-label={t("chat.searchInChat")} placeholder={t("chat.searchInChat")} value={search} onChange={(event) => setSearch(event.target.value)}/>
      {search && <button type="button" aria-label={t("chat.clearSearch")} title={t("chat.clearSearch")} onClick={() => setSearch("")}><X size={22}/></button>}
    </form> : <div/>}
    <div className="ch-bar-end">
      {ready && <Popover className="ch-menu" label={t("chat.notificationSettings")} icon={paused ? <BellOff size={22} filled/> : <Bell size={22}/>}>
        {paused ? <button type="button" onClick={() => pause(null)}>{t("chat.resumeNotifications")}</button> : <>
          <button type="button" onClick={() => pause(30)}>{t("chat.pauseFor", { minutes: 30 })}</button>
          <button type="button" onClick={() => pause(60)}>{t("chat.pauseFor", { minutes: 60 })}</button>
          <button type="button" onClick={() => pause(8 * 60)}>{t("chat.pauseHours", { hours: 8 })}</button>
        </>}
        {permission === "default" && <button type="button" onClick={() => void Notification.requestPermission().then(setPermission)}>{t("chat.allowBrowserNotifications")}</button>}
      </Popover>}
      {offered && <button type="button" className="ch-icon-button" aria-label={t("chat.settings.title")} title={t("chat.settings.title")} onClick={() => setSettingsOpen(true)}><Settings size={22}/></button>}
      <AppsLauncher current={app.id}/>
      <AccountMenu/>
    </div>
  </header>;

  const agentLink = AgentPage && agentApp && <a className="ch-nav-item" href="#/chat/agent" aria-current={place.view === "agent" ? "page" : undefined}>
    <ProductIcon kind={agentApp.id} size={24}/><span className="ch-nav-name"><AppDisplayName app={agentApp}/></span>
  </a>;
  const privateConversation = AgentPage && agentApp && storage && <AgentPage key={storage.scope} app={agentApp} route={route} files={files}/>;

  // The private agent uses its own conversation service, including on an installation without a Matrix server.
  if (status && !ready) {
    return <main className={`ch ${drawer ? "drawer-open" : ""}`}>
      {bar}
      <div className="ch-layout">
        <nav className="ch-drawer" aria-label={t("chat.navigation")}>
          <a className="ch-shortcut" href="#/chat" aria-current={place.view !== "agent" ? "page" : undefined}><House size={20} filled={place.view !== "agent"}/><span>{t("chat.home")}</span></a>
          {agentLink && <><h2>{t("chat.directMessages")}</h2>{agentLink}</>}
        </nav>
        {drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
        <div className={`ch-content ${place.view === "agent" && privateConversation ? "ch-agent-only" : ""}`}>
          {place.view === "agent" && privateConversation ? privateConversation : (
            <section className="ch-panel ch-blank ch-setup" aria-label={t("chat.notSetUp")}>
              <ProductIcon kind={app.id} size={96}/><h1>{t("chat.notSetUp")}</h1>
              <p>{"missing" in status ? status.missing : t("chat.notSetUpHint")}</p>
            </section>
          )}
        </div>
      </div>
    </main>;
  }

  if (!status || !storage) return <main className="ch"><>{bar}</><p className="ch-wait" role="status">{t("chat.loading")}</p></main>;

  const self = conversations?.find((view) => view.kind === "self");
  const direct = (conversations ?? []).filter((view) => view.kind !== "space" && view.kind !== "self");
  const spaces = (conversations ?? []).filter((view) => view.kind === "space");
  const people = [...new Map((conversations ?? []).flatMap((view) => view.people).map((person) => [person.id, person])).values()] as ChatPerson[];
  const navLink = (href: string, label: string, icon: React.ReactNode, active: boolean) =>
    <a className="ch-shortcut" href={href} aria-current={active ? "page" : undefined}>{icon}<span>{label}</span></a>;
  const conversationLink = (view: ConversationView) => {
    const name = nameOf(view, me, t);
    const unread = view.unread > 0 || view.threadUnread > 0;
    const other = view.people.find((person) => person.id !== me) ?? view.people[0];
    const peerDeparted = view.kind === "direct" && Boolean(view.peerDeparted || other?.state === "departed" || other?.state === "erased");
    const peerErased = view.peerState === "erased" || other?.state === "erased";
    return <a key={view.id} className={`ch-nav-item ${unread ? "unread" : ""}`} data-pinned={view.pinned ? "true" : undefined} data-kind={view.kind} href={`#${chatRoute({ conversation: view.id })}`} aria-current={current === view.id ? "page" : undefined}>
      {view.kind === "space" ? <span className="ch-avatar space small" aria-hidden>{name[0]?.toUpperCase()}</span>
        : view.kind === "group" ? <span className="ch-avatar small" aria-hidden><Users size={14}/></span>
        : <Avatar person={other} size={24}/>}
      <span className="ch-nav-name">{name}</span>
      {view.pinned && <span className="ch-pin-badge" title={t("chat.pinned")} aria-label={t("chat.pinned")}><Pin size={14} filled/></span>}
      {view.kind === "ephemeral" && <span className={`ch-chip ch-ephemeral-badge ch-ephemeral-nav ${view.ephemeral?.endedAt !== undefined ? "ended" : ""}`}
        aria-label={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}
        title={t(view.ephemeral?.endedAt !== undefined ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}><Clock3 size={12}/></span>}
      {peerDeparted && <span className="ch-nav-former">{t(peerErased ? "chat.deletedUser" : "chat.formerMember")}</span>}
      {view.mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
      {view.unread > 0 ? <span className="ch-badge" aria-label={t("chat.unreadMessages", { count: view.unread })}>{view.unread}</span>
        : view.threadUnread > 0 && <span className="ch-dot" aria-label={t("chat.unreadThreads", { count: view.threadUnread })}/>}
    </a>;
  };

  return <main className={`ch ${drawer ? "drawer-open" : ""}`}>
    {bar}
    <div className="ch-layout">
      <nav className="ch-drawer" aria-label={t("chat.navigation")}>
        <Popover className="ch-new" label={t("chat.newChat")} align="start" icon={<><MessageSquarePlus size={20}/><span>{t("chat.newChat")}</span></>}>
          <button type="button" onClick={() => setDialog("conversation")}>{t("chat.startConversation")}</button>
          {ephemeralPolicy?.enabled && <button type="button" onClick={() => { setEphemeralTarget(undefined); setDialog("ephemeral"); }}>{t("chat.ephemeral.start")}</button>}
          <button type="button" onClick={() => setDialog("find")}>{t("chat.find.open")}</button>
          <button type="button" onClick={() => void chatApi.self().then((view) => { load(); location.hash = `#${chatRoute({ conversation: view.id })}`; })}>{t("chat.self.open")}</button>
          <button type="button" onClick={() => setDialog("space")}>{t("chat.createSpace")}</button>
          <a href="#/chat/browse">{t("chat.browseSpaces")}</a>
        </Popover>
        {navLink("#/chat", t("chat.home"), <House size={20} filled={place.view === "home"}/>, place.view === "home")}
        {navLink("#/chat/mentions", t("chat.mentions"), <AtSign size={20}/>, place.view === "mentions")}
        {navLink("#/chat/starred", t("chat.starred"), <Star size={20} filled={place.view === "starred"}/>, place.view === "starred")}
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
        <h2>{t("chat.directMessages")}</h2>
        {self && conversationLink(self)}
        {agentLink}
        {direct.map(conversationLink)}
        {!self && !agentLink && direct.length === 0 && <p className="ch-nav-empty">{t("chat.noDirectMessages")}</p>}
        <h2>{t("chat.spaces")}</h2>
        {spaces.length ? spaces.map(conversationLink) : <p className="ch-nav-empty">{t("chat.noSpaces")}</p>}
        <h2>{t("chat.apps")}</h2>
        <p className="ch-nav-empty" title={t("chat.why.later")}>{t("chat.appsLater")}</p>
      </nav>
      {drawer && <div className="ch-scrim" onClick={() => setDrawer(false)}/>}
      <div className="ch-content">
        {place.view === "agent" ? privateConversation || <EmptyPanel text={t("chat.agentUnavailable")}/>
          : place.view === "task" ? <TaskView key={JSON.stringify([storage.scope, place.conversation, place.id, membershipVersion])} conversation={place.conversation} id={place.id} me={me}/>
          : place.view === "conversation" ? <Conversation key={JSON.stringify([storage.scope, place.conversation, membershipVersion])} storage={storage} id={place.conversation} thread={place.thread} message={place.message} ask={place.ask} me={me} catalog={files} translation={offered ? { automatic: offered.automatic.value } : undefined}
          ephemeralPolicy={ephemeralPolicy} onStartEphemeral={(person) => { setEphemeralTarget(person); setDialog("ephemeral"); }}
          quickReactions={quickReactions} onQuickReactionUsed={onQuickReactionUsed} hasMailbox={hasMailbox} hasTasks={hasTasks}
          onLeft={() => { load(); location.hash = "#/chat"; }} onChanged={load}/>
          : place.view === "mentions" ? <MentionsList conversations={conversations ?? []} me={me}/>
          : place.view === "starred" ? <StarredView conversations={conversations} me={me} refreshKey={starredVersion}/>
          : place.view === "browse" ? <BrowseSpaces onJoined={(id) => { load(); location.hash = `#${chatRoute({ conversation: id })}`; }}/>
          : place.view === "search" ? <SearchView key={route} place={place} conversations={conversations ?? []} me={me} people={people}/>
          : <><HomeList conversations={conversations} me={me} title={t("chat.home")}/><EmptyPanel text={t("chat.noConversationOpen")}/></>}
      </div>
    </div>
    {settingsOpen && offered && <ChatSettings automatic={offered.automatic} onClose={() => setSettingsOpen(false)}
      onChanged={(automatic) => setTranslation((current) => current && { ...current, status: { ...current.status, automatic } })}/>}
    {dialog === "conversation" && <NewConversationDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
    {dialog === "ephemeral" && ephemeralPolicy && <NewEphemeralDialog me={me} policy={ephemeralPolicy} initialPerson={ephemeralTarget} onClose={() => { setDialog(undefined); setEphemeralTarget(undefined); }} onMade={(view) => { setDialog(undefined); setEphemeralTarget(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
    {dialog === "find" && <FindChatDialog onClose={() => setDialog(undefined)} onFound={(id) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: id })}`; }}/>}
    {dialog === "space" && <NewSpaceDialog me={me} onClose={() => setDialog(undefined)} onMade={(view) => { setDialog(undefined); load(); location.hash = `#${chatRoute({ conversation: view.id })}`; }}/>}
  </main>;
}
