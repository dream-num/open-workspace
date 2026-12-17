import { CONVERSATION, chatRoute, searchMessageTypes, type ChatAuthor, type ChatMessage, type ChatPerson, type ConversationView, type SearchMessageType, type StarredMessageView } from "@open-workspace/chat-contracts";
import { snippet } from "@open-workspace/chat-contracts/text";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { LazyHairlineStage } from "@open-workspace/client-core/atmosphere";
import { useSession } from "@open-workspace/client-core/account";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { useOpenPanel, togglePanel } from "@open-workspace/client-core/panels";
import { capability, provideSurface } from "@open-workspace/client-core/surface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { formatActivity, formatWhen } from "@open-workspace/client-core/model";
import { errorText, Popover } from "@open-workspace/client-core/shell";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { AtSign, Clock3, EllipsisVertical, MarkChatRead, MarkChatUnread, MessageCircleReply, MessageSquare, Pin, Search, StarFilled } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChatLoading } from "./ChatLoading";
import { chatApi } from "./api";
import { nameOf } from "./Conversation";
import { ConversationAvatar } from "./GroupAvatar";
import { conversationHref, searchHref } from "./home-pane";
import { dayIn } from "./days";
import { useHomeThreads } from "./useHomeThreads";
import { threadTitle } from "./ThreadNavigation";
import { AuthorName, Avatar, External } from "./Message";

/*
 * Chat's lists, as Google Chat's Home, Mentions and Starred show them, browsing spaces, and search (CHAT-031,
 * CHAT-006, CHAT-070). A row of an unread conversation is bold, with its count; a mention and an unread followed
 * thread have badges of their own; a conversation with guests is marked External (CHAT-063).
 */

interface HomeEntry {
  view: ConversationView;
  thread?: ChatMessage;
  canReadAll?: boolean;
}

function homeTime({ view, thread }: HomeEntry) {
  return thread ? thread.replies?.lastAt ?? thread.sentAt : view.last?.sentAt ?? view.createdAt;
}

function PreviewAuthor({ author, me }: { author: ChatAuthor; me: string }) {
  const t = useT();
  if (author.kind === "app") return <AuthorName author={author}/>;
  if (author.id === me) return t("chat.you");
  return author.state === "erased" ? t("chat.deletedUser") : author.name.split(" ")[0];
}

function ThreadPreview({ thread, me, blocked }: { thread: ChatMessage; me: string; blocked?: string[] }) {
  const t = useT();
  const reply = thread.replies?.latestReply;
  return <>
    <span className="ch-row-last">
      <PreviewAuthor author={thread.sender} me={me}/>: {thread.unavailable ? t("chat.messageUnavailable") : threadTitle(thread, t, blocked)}
    </span>
    <span className="ch-row-last ch-row-reply">{reply?.state === "available"
      ? blocked?.includes(reply.sender.id) ? t("chat.dm.hiddenPost")
        : <><PreviewAuthor author={reply.sender} me={me}/>: {reply.text || (reply.kind === "voice" ? t("chat.voice.message")
        : reply.kind === "meeting" ? t("chat.meeting") : t("chat.attachment"))}</>
      : t("chat.messageUnavailable")}</span>
  </>;
}

interface HomeActions {
  options(view: ConversationView): ReactNode;
  save(work: Promise<unknown>): void;
  markUnread(conversation: string, message: string, thread?: string): void;
}

export function ConversationRow({ view, thread, me, split, active, onUnread, home, canReadAll }: HomeEntry & {
  me: string; split?: boolean; active?: boolean; onUnread?(): void; home?: HomeActions;
}) {
  const t = useT();
  const locale = useLocale();
  const name = nameOf(view, me, t);
  const { unread: count, mentions } = thread?.replies ?? view;
  const threadUnread = home ? 0 : view.threadUnread;
  const unread = count > 0 || threadUnread > 0;
  const other = view.kind === "direct" || view.kind === "ephemeral" ? view.people.find((person) => person.id !== me) : undefined;
  const last = view.last?.expiresAt !== undefined && view.last.expiresAt <= Date.now() ? undefined : view.last;
  // A removed root needs a live reply target to open its thread (CHAT-044).
  const latest = thread?.replies?.latestReply;
  const message = thread?.removed && latest?.state === "available" ? latest.message : undefined;
  const target = thread ? (latest?.state === "available" ? latest.message : undefined) : last?.id;
  const toggle = unread ? () => home?.save(chatApi.read(view.id, thread?.id))
    : target ? () => home?.markUnread(view.id, target, thread?.id) : undefined;
  const label = t(unread ? "chat.markAsRead" : "chat.markAsUnread");
  const Icon = unread ? MarkChatRead : MarkChatUnread;
  return <li data-pinned={view.pinned ? "true" : undefined}>
    <a className={`ch-row ${unread ? "unread" : ""}`} data-kind={view.kind} aria-current={active || undefined} href={conversationHref({ conversation: view.id, thread: thread?.id, message }, split)}>
      <span className="ch-row-avatar">
        {view.kind === "space" || view.kind === "group"
          ? <ConversationAvatar conversation={view} size={40}/>
          : <Avatar person={other ?? view.people[0]} size={40}/>}
        {thread && <span className="ch-row-thread" role="img" aria-label={t("chat.thread")}><MessageCircleReply size={14}/></span>}
      </span>
      <span className="ch-row-text">
        <span className="ch-row-name"><span title={name}>{name}</span>
          {!thread && view.pinned && <span className="ch-pin-badge" title={t("chat.pinned")} aria-label={t("chat.pinned")}><Pin size={14} filled/></span>}
          {view.kind === "ephemeral" && <span className="ch-chip ch-ephemeral-badge"><Clock3 size={14} aria-hidden/>{t(view.ephemeral?.endedAt ? "chat.ephemeral.endedBadge" : "chat.ephemeral.badge")}</span>}
          {view.kind === "direct" && view.peerDeparted && <span className="ch-chip ch-former-badge">{t(view.peerState === "erased" ? "chat.deletedUser" : "chat.formerMember")}</span>}
          {view.external && <External/>}
        </span>
        {thread ? <ThreadPreview thread={thread} me={me} blocked={view.blockedSenders}/> : <span className="ch-row-last">{view.kind === "ephemeral"
          ? (view.ephemeral?.endedAt ? t("chat.ephemeral.endedPreview") : last ? t("chat.ephemeral.preview") : "")
          : last && <><PreviewAuthor author={last.sender} me={me}/>: {last.card
            ? (last.card.state === "ok"
              ? t("chat.preview.card", { kind: t(`chat.kind.${last.card.kind}`), title: last.card.name })
              : t("chat.preview.sharedFile"))
            : (last.snippet || (last.voice ? t("chat.voice.message") : t("chat.attachment")))}</>}</span>}
      </span>
      <span className="ch-row-end">
        <span className="ch-row-time">{home ? formatWhen(homeTime({ view, thread }), locale) : formatActivity(view.lastActivityAt, locale)}</span>
        <span className="ch-row-badges">
          {mentions > 0 && <span className="ch-badge mention" aria-label={t("chat.mentioned")}>@</span>}
          {threadUnread > 0 && <span className="ch-badge thread" aria-label={t("chat.unreadThreads", { count: threadUnread })}>{t("chat.threadBadge")}</span>}
          {count > 0 && <span className="ch-badge" aria-label={t("chat.unreadMessages", { count })}>{count}</span>}
        </span>
      </span>
    </a>
    {home && (!thread || toggle) && <div className="ch-home-actions">
      {onUnread && <button type="button" className="ch-icon-button" aria-label={t("chat.askUnread", { name })} title={t("chat.askUnread", { name })}
        onClick={onUnread}><AgentEntryMark size={20}/></button>}
      {toggle && <IconButton size="sm" icon={Icon} label={label} data-tooltip={label} onClick={toggle}/>}
      <Popover className="ch-nav-more" label={t("chat.sections.conversationActions", { name })} icon={<EllipsisVertical size={16}/>}>
        {toggle && <button type="button" onClick={toggle}><Icon size={20}/>{label}</button>}
        {!thread && home.options(view)}
        {canReadAll && <>
          <hr/>
          <button type="button" onClick={() => home.save(chatApi.readAll(view.id))}>
            <MarkChatRead size={20}/>{t("chat.markAllAsRead")}</button>
        </>}
      </Popover>
    </div>}
  </li>;
}

export function HomeList({ conversations, me, current, currentThread, split, actions }: {
  actions: HomeActions;
  conversations: ConversationView[] | undefined; me: string; current?: string; currentThread?: string; split: boolean;
}) {
  const t = useT();
  const title = t("chat.home");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [threadsOnly, setThreadsOnly] = useState(false);
  const zone = displayTimeZone();
  const day = useMemo(() => dayIn(zone), [zone]);
  const [today, setToday] = useState(() => day(Date.now()));
  useEffect(() => {
    const refresh = () => setToday(day(Date.now()));
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [day]);
  const session = useSession();
  const workspace = session?.principal?.workspace?.id;
  const panel = useOpenPanel();
  const assistant = appById("copilot");
  const offered = assistant?.sidePanel && assistant.state !== "planned" && !turnedOff(assistant, session?.servicesOff);
  const [selected, setSelected] = useState<string>();
  const eligible = (view: ConversationView) => !view.muted && !view.encrypted && view.kind !== "ephemeral" && (view.unread > 0 || view.threadUnread > 0);
  const selectedView = offered ? conversations?.find(view => view.id === selected && eligible(view)) : undefined;
  const source = selectedView?.id;
  const conversationName = selectedView && nameOf(selectedView, me, t);
  useEffect(() => {
    if (!source || !workspace || panel !== "copilot") return;
    const resource = { workspace, type: CONVERSATION, id: source };
    return provideSurface(() => ({ moduleId: "chat", surfaceId: "chat:home", providerId: "chat.unread", resources: [resource], viewState: { conversationName },
      contentRefs: [{ resource, ...capability("chat.message.list", { conversation: source, unreadOnly: true, forAssistant: true }, "the selected conversation's unread messages") }] }), "editor");
  }, [panel, source, workspace, conversationName]);
  useEffect(() => { if (panel !== "copilot") setSelected(undefined); }, [panel]);
  function askUnread(id: string) {
    setSelected(id);
    if (panel !== "copilot") togglePanel("copilot");
  }
  const { results, error, more, hasMore, loadMore, loading: loadingThreads } = useHomeThreads(conversations);
  // A new read marker invalidates the room's pages. Restore the offset when the fresh rows arrive.
  const feed = useRef<HTMLDivElement>(null);
  const offset = useRef(0);
  const pending = !conversations || conversations.some(view => view.hasThreads && !results?.has(view));
  useLayoutEffect(() => {
    if (!pending && feed.current) feed.current.scrollTop = offset.current;
  }, [pending]);
  useLayoutEffect(() => {
    offset.current = 0;
    if (feed.current) feed.current.scrollTop = 0;
  }, [threadsOnly, unreadOnly]);
  const recent: HomeEntry[] = [];
  const earlier: HomeEntry[] = [];
  function add(entry: HomeEntry) {
    const group = day(homeTime(entry)) === today ? recent : earlier;
    group.push(entry);
  }
  for (const view of conversations ?? []) {
    const threads = results?.get(view) ?? [];
    if (!view.muted && !threadsOnly && (!unreadOnly || view.unread)) {
      // Mentions in replies belong to their own rows. Starred and the drawer keep the combined count.
      const inThreads = threads.reduce((sum, root) => sum + (root.replies?.mentions ?? 0), 0);
      const canReadAll = view.unread > 0 || view.threadUnread > 0 || view.mentions > 0 || threads.some(root => root.replies?.unread);
      add({ view: inThreads ? { ...view, mentions: Math.max(0, view.mentions - inThreads) } : view, canReadAll });
    }
    for (const thread of threads) {
      if (view.muted && !thread.replies?.following) continue;
      if (!unreadOnly || thread.replies?.unread) add({ view, thread });
    }
  }
  function rows(entries: HomeEntry[], label: string) {
    const pinnedAt = (entry: HomeEntry) => entry.thread ? 0 : entry.view.pinnedAt ?? 0;
    entries.sort((a, b) => pinnedAt(b) - pinnedAt(a) || homeTime(b) - homeTime(a));
    return <ul className="ch-rows" aria-label={label}>{entries.map(({ view, thread, canReadAll }) =>
      <ConversationRow key={thread?.id ?? view.id} home={actions} canReadAll={canReadAll} view={view} thread={thread} me={me} split={split}
        active={current === view.id && currentThread === thread?.id}
        onUnread={!thread && offered && eligible(view) ? () => askUnread(view.id) : undefined}/>)}</ul>;
  }
  const empty = !recent.length && !earlier.length;
  const loading = pending || loadingThreads;
  return <section className="ch-panel ch-list ch-home" aria-label={title}>
    <header className="ch-list-head">
      <h1>{t("chat.home.today")}</h1>
      <label className="ch-switch"><span>{t("chat.unreadOnly")}</span>
        <input type="checkbox" role="switch" checked={unreadOnly} onChange={(event) => setUnreadOnly(event.target.checked)}/></label>
      <button type="button" className="ch-thread-filter" aria-pressed={threadsOnly} onClick={() => setThreadsOnly(!threadsOnly)}>
        <MessageCircleReply size={16}/>{t("chat.thread")}
      </button>
    </header>
    <div className="ch-home-feed" ref={feed} onScroll={event => { if (!pending) offset.current = event.currentTarget.scrollTop; }}>
      {error && <p role="alert" className="ch-error">{error}</p>}
      {empty && !hasMore && (loading ? <ChatLoading/> : <p className="ch-empty">{unreadOnly ? t("chat.allRead")
        : threadsOnly ? t("chat.noThreads") : t("chat.noConversations")}</p>)}
      {recent.length > 0 && rows(recent, title)}
      {earlier.length > 0 && <>
        <h2>{t("chat.home.earlier")}</h2>
        {rows(earlier, t("chat.home.earlier"))}
      </>}
      {hasMore && <button ref={more} type="button" className="text-button ch-older" disabled={loading} onClick={loadMore}>{t("chat.moreResults")}</button>}
    </div>
  </section>;
}

/** A message found elsewhere, with where it is, opening it in its thread (Mentions, search). */
export function Found({ message, conversations, me, inHome }: { message: ChatMessage; conversations: ConversationView[]; me: string; inHome?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const view = conversations.find((entry) => entry.id === message.conversation);
  const fileNames = message.files.filter((card) => card.state === "ok" && card.name).map((card) => card.name).join(", ");
  const preview = view?.blockedSenders?.includes(message.sender.id) ? t("chat.dm.hiddenPost")
    : snippet(message.text, 240) || fileNames || (message.files.length ? t("chat.attachment") : "");
  return <li>
    <a className="ch-found" href={conversationHref({ conversation: message.conversation, ...(message.thread ? { thread: message.thread } : {}), message: message.id }, inHome)}>
      <Avatar person={message.sender} size={32}/>
      <span>
        <span className="ch-found-where">{view ? nameOf(view, me, t) : t("chat.conversation")}{message.thread ? ` · ${t("chat.inThread")}` : ""}</span>
        <strong><AuthorName author={message.sender}/></strong> <time>{formatActivity(message.sentAt, locale)}</time>
        <span className="ch-found-text">{preview}</span>
      </span>
    </a>
  </li>;
}

export function StarredView({ conversations, me, refreshKey }: { conversations: ConversationView[] | undefined; me: string; refreshKey: number }) {
  const t = useT();
  const locale = useLocale();
  const [starredMessages, setStarredMessages] = useState<StarredMessageView[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void chatApi.starredMessages({ limit: 50 }).then(
      (page) => { if (live) { setStarredMessages(page.messages); setError(""); } },
      (failure) => { if (live) { setStarredMessages([]); setError(errorText(failure)); } },
    );
    return () => { live = false; };
  }, [refreshKey, conversations?.length]);
  const blocked = new Map(conversations?.map(view => [view.id, view.blockedSenders]));
  const starredConversations = (conversations ?? []).filter((view) => view.starred);
  function unstar(entry: StarredMessageView) {
    setStarredMessages((current) => current?.filter((item) => item.message.id !== entry.message.id));
    void chatApi.unstarMessage(entry.conversation, entry.message.id).catch((failure) => setError(errorText(failure)));
  }
  return <section className="ch-panel ch-list ch-starred-view" aria-label={t("chat.starred")}>
    <header className="ch-list-head"><h1>{t("chat.starred")}</h1></header>
    {error && <p className="ch-error" role="alert">{error}</p>}
    <div className="ch-starred-section" data-testid="chat-starred-messages">
      <h2 className="ch-section-title">{t("chat.starredMessages")}</h2>
      {!starredMessages ? <ChatLoading/>
        : !starredMessages.length ? <p className="ch-empty">{t("chat.noStarredMessages")}</p>
        : <ul className="ch-rows" aria-label={t("chat.starredMessages")}>
          {starredMessages.map((entry) => <li key={entry.message.id} className="ch-starred-msg-row">
            <a className="ch-found" href={`#${chatRoute({ conversation: entry.conversation, ...(entry.message.thread ? { thread: entry.message.thread } : {}), message: entry.message.id })}`}>
              <Avatar person={entry.message.sender} size={32}/>
              <span>
                <span className="ch-found-where">{entry.conversationName}{entry.message.thread ? ` · ${t("chat.inThread")}` : ""}</span>
                <strong><AuthorName author={entry.message.sender}/></strong> <time>{formatActivity(entry.message.sentAt, locale)}</time>
                <span className="ch-found-text">{blocked.get(entry.conversation)?.includes(entry.message.sender.id)
                  ? t("chat.dm.hiddenPost") : snippet(entry.message.text, 240)}</span>
              </span>
            </a>
            <button type="button" className="ch-icon-button ch-unstar-btn" aria-label={t("chat.message.unstar")} title={t("chat.message.unstar")}
              onClick={() => unstar(entry)}><StarFilled size={18}/></button>
          </li>)}
        </ul>}
    </div>
    <div className="ch-starred-section" data-testid="chat-starred-conversations">
      <h2 className="ch-section-title">{t("chat.starredConversations")}</h2>
      {!conversations ? <ChatLoading/>
        : !starredConversations.length ? <p className="ch-empty">{t("chat.noStarred")}</p>
        : <ul className="ch-rows" aria-label={t("chat.starredConversations")}>{starredConversations.map((view) => <ConversationRow key={view.id} view={view} me={me}/>)}</ul>}
    </div>
  </section>;
}

export function MentionsList({ conversations, me }: { conversations: ConversationView[]; me: string }) {
  const t = useT();
  const [found, setFound] = useState<ChatMessage[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void chatApi.mentions().then(
      (messages) => { if (live) { setFound(messages); setError(""); } },
      (failure) => { if (live) setError(errorText(failure)); },
    );
    return () => { live = false; };
  }, [conversations.length]);
  return <section className="ch-panel ch-list" aria-label={t("chat.mentions")}>
    <header className="ch-list-head"><h1>{t("chat.mentions")}</h1></header>
    {error ? <p className="ch-error" role="alert">{error}</p> : !found ? <ChatLoading/> : !found.length ? <ChatEmptyState mentions/>
      : <ul className="ch-rows">{found.map((message) => <Found key={message.id} message={message} conversations={conversations} me={me}/>)}</ul>}
  </section>;
}

export function BrowseSpaces({ onJoined }: { onJoined: (id: string) => void }) {
  const t = useT();
  const [spaces, setSpaces] = useState<Awaited<ReturnType<typeof chatApi.browse>>>();
  const [requested, setRequested] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  useEffect(() => { void chatApi.browse().then(setSpaces, (failure) => { setSpaces([]); setError(errorText(failure)); }); }, []);
  return <section className="ch-panel ch-list" aria-label={t("chat.browseSpaces")}>
    <header className="ch-list-head"><h1>{t("chat.browseSpaces")}</h1></header>
    {error && <p className="ch-error" role="alert">{error}</p>}
    {!spaces ? <ChatLoading/> : !spaces.length ? <p className="ch-empty">{t("chat.noSpacesToBrowse")}</p>
      : <ul className="ch-rows">{spaces.map((space) => <li key={space.id} className="ch-row">
        <ConversationAvatar conversation={{ id: space.id, kind: "space", name: space.name, avatarUrl: space.avatarUrl, avatarPeople: space.avatarPeople }} size={40}/>
        <span className="ch-row-text"><span className="ch-row-name"><span title={space.name}>{space.name}</span></span><span className="ch-row-last">{space.description ?? t("chat.memberCount", { count: space.memberCount })}</span></span>
        {space.joined ? <a className="text-button" href={`#${chatRoute({ conversation: space.id })}`}>{t("chat.open")}</a>
          : space.joinApproval ? (requested.has(space.id) ? <span className="ch-chip" role="status">{t("chat.joinRequested")}</span>
            : <button type="button" className="text-button" onClick={() => void chatApi.requestJoin(space.id).then((res) => res.admitted ? onJoined(space.id) : setRequested((prev) => new Set([...prev, space.id])), (failure) => setError(errorText(failure)))}>{t("chat.requestToJoin")}</button>)
          : <button type="button" className="text-button" onClick={() => void chatApi.join(space.id).then(() => onJoined(space.id), (failure) => setError(errorText(failure)))}>{t("chat.join")}</button>}
      </li>)}</ul>}
  </section>;
}

/**
 * Search under the workspace's control (decision 0039, CHAT-070, CHAT-153): by words and/or content type
 * (`text`, `image`, `video`, `link`, `file`), in one conversation or all, by sender and dates.
 * The query and filters are in the address, so Back from a result finds them again.
 */
export function SearchView({ place, conversations, me, people, inHome }: {
  inHome: boolean;
  place: { query: string; type?: SearchMessageType; conversation?: string; sender?: string; after?: string; before?: string }; conversations: ConversationView[]; me: string; people: ChatPerson[];
}) {
  const t = useT();
  const [query, setQuery] = useState(place.query);
  const [conversation, setConversation] = useState(place.conversation ?? "");
  const [sender, setSender] = useState(place.sender ?? "");
  const [after, setAfter] = useState(place.after ?? "");
  const [before, setBefore] = useState(place.before ?? "");
  const [results, setResults] = useState<ChatMessage[]>();
  const [cursor, setCursor] = useState<string>();
  const [error, setError] = useState("");
  const day = (value: string) => value ? new Date(`${value}T00:00:00`).getTime() : undefined;
  const trimmedQuery = place.query.trim();
  const hasSearch = Boolean(trimmedQuery || place.type);
  const input = {
    ...(trimmedQuery ? { query: place.query } : {}),
    ...(place.type ? { type: place.type } : {}),
    ...(place.conversation ? { conversation: place.conversation } : {}),
    ...(place.sender ? { sender: place.sender } : {}),
    ...(place.after ? { after: day(place.after) } : {}),
    ...(place.before ? { before: (day(place.before) ?? 0) + 86_400_000 } : {}),
  };
  useEffect(() => {
    setResults(undefined);
    setCursor(undefined);
    setError("");
    if (!hasSearch) { setResults([]); return; }
    void chatApi.search(input).then((found) => { setResults(found.results); setCursor(found.cursor); }, (failure) => { setResults([]); setError(errorText(failure)); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place.query, place.type, place.conversation, place.sender, place.after, place.before]);
  function navigate(nextType: SearchMessageType | undefined) {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (nextType) params.set("type", nextType);
    if (conversation) params.set("conversation", conversation);
    if (sender) params.set("sender", sender);
    if (after) params.set("after", after);
    if (before) params.set("before", before);
    location.hash = searchHref(params, inHome);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    navigate(place.type);
  }
  const typeChoices: (SearchMessageType | undefined)[] = [undefined, ...searchMessageTypes];
  return <section className="ch-panel ch-list ch-search" aria-label={t("chat.searchResults")}>
    <header className="ch-list-head"><h1>{t("chat.searchResults")}</h1></header>
    <div className="ch-search-chips" role="group" aria-label={t("chat.searchType.label")}>
      {typeChoices.map((choice) => {
        const active = place.type === choice;
        const label = choice ? t(`chat.searchType.${choice}`) : t("chat.searchType.all");
        return <button
          key={choice ?? "all"}
          type="button"
          className={`ch-search-chip ${active ? "active" : ""}`}
          aria-pressed={active}
          onClick={() => navigate(choice)}
        >{label}</button>;
      })}
    </div>
    <form className="ch-search-form" role="search" onSubmit={submit}>
      <input aria-label={t("chat.searchWords")} placeholder={t("chat.searchWords")} value={query} onChange={(event) => setQuery(event.target.value)}/>
      <SelectControl aria-label={t("chat.searchIn")} value={conversation} onChange={(event) => setConversation(event.target.value)}>
        <option value="">{t("chat.allConversations")}</option>
        {conversations.filter((view) => view.kind !== "ephemeral").map((view) => <option key={view.id} value={view.id}>{nameOf(view, me, t)}</option>)}
      </SelectControl>
      <SelectControl aria-label={t("chat.searchFrom")} value={sender} onChange={(event) => setSender(event.target.value)}>
        <option value="">{t("chat.anyone")}</option>
        {people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
      </SelectControl>
      <label>{t("chat.searchAfter")}<input type="date" value={after} onChange={(event) => setAfter(event.target.value)}/></label>
      <label>{t("chat.searchBefore")}<input type="date" value={before} onChange={(event) => setBefore(event.target.value)}/></label>
      <button className="text-button" aria-label={t("chat.search")}><Search size={16}/>{t("chat.search")}</button>
    </form>
    {error && <p className="ch-error" role="alert">{error}</p>}
    {!results ? <ChatLoading/> : !results.length ? <p className="ch-empty">{hasSearch ? t("chat.noResults") : t("chat.searchHint")}</p>
      : <ul className="ch-rows" aria-label={t("chat.searchResults")}>{results.map((message) => <Found key={message.id} message={message} conversations={conversations} me={me} inHome={inHome}/>)}</ul>}
    {cursor && <button type="button" className="text-button" onClick={() => void chatApi.search({ ...input, cursor }).then((found) => {
      setResults([...(results ?? []), ...found.results]);
      setCursor(found.cursor);
    }, (failure) => setError(errorText(failure)))}>{t("chat.moreResults")}</button>}
  </section>;
}

export function ChatEmptyState({ mentions = false }: { mentions?: boolean }) {
  const t = useT();
  return <div className="ch-empty-state">
    <div className="ch-empty-scene" aria-hidden="true">
      <LazyHairlineStage variant={mentions ? "models" : "starter"} frameless alive/>
      <span>{mentions ? <AtSign size={24}/> : <MessageSquare size={24}/>}</span>
    </div>
    <h2>{mentions ? t("chat.noMentions") : t("chat.noConversationOpen")}</h2>
    <p>{mentions ? t("chat.noMentionsHint") : t("chat.noConversationHint")}</p>
  </div>;
}

export function EmptyPanel({ text }: { text: string }) {
  return <section className="ch-panel ch-blank" aria-label={text}><span className="ch-blank-emblem" aria-hidden><MessageSquare size={48}/></span><p>{text}</p></section>;
}

export function HomeSelection() {
  const t = useT();
  return <section className="ch-panel ch-selection" aria-label={t("chat.noConversationOpen")}><ChatEmptyState/></section>;
}
