import type { ChatMessage, ConversationView, ThreadFilters } from "@open-workspace/chat-contracts";
import { snippet } from "@open-workspace/chat-contracts/text";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { ChevronDown, ChevronRight, MessageSquare, Search, Star, X } from "@open-workspace/client-core/ui/icons";
import { useEffect, useId, useState, type ReactNode } from "react";
import { conversationHref } from "./home-pane";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";
import { AuthorName, Avatar } from "./Message";

export const threadTitle = (root: ChatMessage, t: ReturnType<typeof useT>, blocked?: string[]) =>
  blocked?.includes(root.sender.id) ? t("chat.dm.hiddenPost")
    : root.removed ? t("chat.messageRemoved") : snippet(root.text, 120) || root.files[0]?.name || t("chat.thread");

const visibilityEvents = ["message.removed", "message.edited", "conversation.cleared", "membership.changed", "thread.resolved"].map(type => "chat." + type);

function useThreadRevision(conversation: string, enabled: boolean) {
  const [revision, setRevision] = useState(0);
  const reset = () => setRevision(value => value + 1);
  useLiveEvents(enabled ? visibilityEvents : [], event => {
    if ((event.data as { conversation?: string }).conversation === conversation) reset();
  }, reset);
  return revision;
}

function threadLink(root: ChatMessage, inHome = false) {
  const latest = root.replies?.latestReply;
  const message = root.threadMatch?.id ?? (root.removed && latest?.state === "available" ? latest.message : undefined);
  return conversationHref({ conversation: root.conversation, thread: root.id, message }, inHome);
}

export function FollowedStar() {
  const t = useT();
  return <span className="ch-thread-star" role="img" title={t("chat.thread.followed")} aria-label={t("chat.thread.followed")}><Star size={16} filled/></span>;
}

export function ThreadBranch({ view, name, active, children, onBrowse, onNavigate }: {
  view: ConversationView; name: string; active?: string; children: ReactNode; onBrowse(): void; onNavigate(): void;
}) {
  const t = useT();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const revision = useThreadRevision(view.id, expanded);
  const [preview, setPreview] = useState<ChatMessage[]>();
  const [error, setError] = useState("");
  useEffect(() => { setPreview(undefined); setError(""); }, [expanded, revision]);
  useEffect(() => {
    if (!expanded) return;
    let current = true;
    void chatApi.threads({ conversation: view.id, resolution: "open", followedFirst: true, limit: 5 }).then(rows => {
      if (current) { setPreview(rows); setError(""); }
    }, failure => { if (current) setError(errorText(failure)); });
    return () => { current = false; };
  }, [view, expanded, revision]);

  return <div className="ch-thread-branch">
    <IconButton size="sm" className="ch-thread-toggle" icon={expanded ? ChevronDown : ChevronRight}
      label={t("chat.thread.inRoom", { name })} aria-expanded={expanded}
      aria-controls={expanded ? id : undefined} onClick={() => setExpanded(value => !value)}/>
    {children}
    {expanded && <div className="ch-thread-tree" id={id}>
      {error ? <span role="alert">{error}</span> : !preview ? <LoadingBar label={t("chat.loading")}/>
        : !preview.length ? <span>{t("chat.thread.noOpen")}</span> : preview.map(root =>
          <a key={root.id} href={threadLink(root)} onClick={onNavigate} aria-current={active === root.id ? "page" : undefined} title={threadTitle(root, t, view.blockedSenders)}>
            {root.replies?.following ? <FollowedStar/> : <MessageSquare size={14}/>}
            <span className="ch-nav-name">{threadTitle(root, t, view.blockedSenders)}</span>
            {!!root.replies?.unread && <span className="ch-badge" aria-label={t("chat.unreadCount", { count: root.replies.unread })}>{root.replies.unread}</span>}
          </a>)}
      <Button size="sm" icon={Search} onClick={onBrowse}>{t("chat.thread.viewAll")}</Button>
    </div>}
  </div>;
}

export function ThreadBrowser({ conversation, blocked, name, onClose, onNavigate, inHome, unreadFollowed = false }: {
  blocked?: string[]; unreadFollowed?: boolean; inHome: boolean; conversation: string; name: string; onClose(): void; onNavigate?(): void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [resolution, setResolution] = useState<ThreadFilters["resolution"]>();
  const [followedOnly, setFollowedOnly] = useState(unreadFollowed);
  const [unreadOnly, setUnreadOnly] = useState(unreadFollowed);
  const revision = useThreadRevision(conversation, true);
  const filters = { conversation, query: query.trim(), resolution, followedOnly, unreadOnly };
  return <Dialog wide className="ch-thread-browser" title={t("chat.thread.inRoom", { name })} onClose={onClose}>
    <IconButton size="sm" className="ch-icon-button ch-thread-dismiss" icon={X} label={t("chat.close")} onClick={onClose}/>
    <label className="ch-thread-query"><Search size={20}/>
      <TextField type="search" autoFocus aria-label={t("chat.thread.search")} placeholder={t("chat.thread.search")} value={query} onChange={event => setQuery(event.target.value)}/>
    </label>
    <div className="ch-thread-options" role="group" aria-label={t("chat.threadFilter")}>
      <div className="ch-filters">
        {([undefined, "open", "resolved"] as const).map(state => <Button size="sm" key={state ?? "all"} aria-pressed={resolution === state}
          onClick={() => setResolution(state)}>{t(state === "open" ? "chat.thread.open" : state ? "chat.thread.resolved" : "chat.threadFilter.all")}</Button>)}
      </div>
      <Button size="sm" className="ch-search-chip" aria-pressed={followedOnly} onClick={() => setFollowedOnly(!followedOnly)}>
        <Star size={16} filled={followedOnly}/>{t("chat.following")}
      </Button>
      <Button size="sm" className="ch-search-chip" aria-pressed={unreadOnly} onClick={() => setUnreadOnly(!unreadOnly)}>{t("chat.unreadOnly")}</Button>
    </div>
    <ThreadResults blocked={blocked} inHome={inHome} key={JSON.stringify([filters, revision])} {...filters} onClose={() => { onClose(); onNavigate?.(); }}/>
  </Dialog>;
}

// The search service pages matches, while the room list pages roots. A reply on another
// page can belong to a thread already shown. Keep the first match and its destination.
const PAGE = 30;
function ThreadResults({ conversation, blocked, query, resolution, followedOnly, unreadOnly, onClose, inHome }: ThreadFilters & {
  blocked?: string[]; inHome: boolean; conversation: string; query: string; onClose(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const [results, setResults] = useState<ChatMessage[]>([]);
  const [next, setNext] = useState<string | number>();
  const [page, setPage] = useState<string | number>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const filters = { conversation, resolution, followedOnly, unreadOnly };
    async function load() {
      let roots: ChatMessage[];
      let more: string | number | undefined;
      if (query) {
        const found = await chatApi.search({ ...filters, query, groupBy: "thread", cursor: typeof page === "string" ? page : undefined, limit: PAGE });
        roots = found.results;
        more = found.cursor;
      } else {
        const found = await chatApi.threads({ ...filters, includeLatestReply: unreadOnly, before: typeof page === "number" ? page : undefined, limit: PAGE + 1 });
        roots = found.slice(0, PAGE);
        if (found.length > PAGE) more = roots.at(-1)?.replies?.lastPosition;
      }
      if (!current) return;
      setResults(previous => {
        const seen = new Set(previous.map(root => root.id));
        return previous.concat(roots.filter(root => !seen.has(root.id)));
      });
      setNext(more);
      setBusy(false);
    }
    const timer = setTimeout(() => void load().catch(failure => {
      if (current) { setBusy(false); setError(errorText(failure)); }
    }), query && !page ? 200 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [conversation, query, resolution, followedOnly, unreadOnly, page]);

  return <div className="ch-thread-results" aria-busy={busy}>
    {results.map(root => <a key={root.id} href={threadLink(root, inHome)} onClick={onClose}>
      <Avatar person={root.sender} size={32}/>
      <span className="ch-thread-info">
        <strong>{root.replies?.following && <FollowedStar/>}<span className="ch-nav-name">{threadTitle(root, t, blocked)}</span></strong>
        {root.threadMatch && <span className="ch-nav-name">{root.threadMatch.sender && blocked?.includes(root.threadMatch.sender)
          ? t("chat.dm.hiddenPost") : snippet(root.threadMatch.text, 160)}</span>}
        <small><AuthorName author={root.sender}/> · {t("chat.replies", { count: root.replies?.replies ?? 0 })}
          {root.replies?.resolved && <span className="ch-chip ch-resolved">{t("chat.thread.resolved")}</span>}
        </small>
      </span>
      <span className="ch-thread-activity">
        {displayDate(root.replies?.lastAt ?? root.sentAt, locale, { month: "short", day: "numeric" })}
        {!!root.replies?.unread && <span className="ch-badge">{t("chat.unreadCount", { count: root.replies.unread })}</span>}
      </span>
    </a>)}
    {error ? <p role="alert">{error}</p> : busy ? <LoadingBar label={t("chat.loading")}/>
      : next ? <Button size="sm" className="text-button" onClick={() => { setBusy(true); setPage(next); }}>{t("chat.moreResults")}</Button>
        : !results.length && <p className="ch-empty">{t("chat.thread.noMatches")}</p>}
  </div>;
}
