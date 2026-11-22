import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { AccountMenu } from "@open-workspace/client-core/AccountMenu";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { AppsLauncher, errorText, ProductIcon } from "@open-workspace/client-core/shell";
import {
  Archive, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, EllipsisVertical, File, Inbox, Mail, MarkUnread, Menu, Paperclip, Pencil, Plus, Refresh, Report, Search,
  Send, SlidersHorizontal, Star, StarFilled, Tag, Trash2, X,
} from "@open-workspace/client-core/ui/icons";
import { administers } from "@open-workspace/core/organization";
import type { Folder, MailboxView, MailQuery, ThreadPage, ThreadSummary } from "@open-workspace/mail-contracts";
import { capability, colorOf, initial, listDate, mailboxPath, shownName } from "./api";
import { AddMailbox, startBinding } from "./Bind";
import { Compose, type Draft } from "./Compose";
import { Reading } from "./Reading";
import "./mail.css";

/*
 * Web Mail, following Gmail (docs/ui/mail.md): the bar with the search and its options, the side column with Compose,
 * the folders and the labels, the list of conversations with its toolbar, the conversation in place of the list, and
 * the composer at the bottom right. The current mailbox is chosen from the menu of mailboxes at the top right, apart
 * from the workspace's account menu (MAIL-022). The address holds the mailbox, the view and the conversation:
 * `#/mail/<mailbox>/<view>/<conversation>`. Each mailbox's data is its own: what arrives late for another is dropped
 * (MAIL-023).
 */

type ViewKey = "inbox" | "starred" | "snoozed" | "sent" | "drafts" | "all" | "spam" | "trash" | `label-${string}` | `search-${string}`;
const mainViews = [
  { key: "inbox", icon: Inbox }, { key: "starred", icon: Star }, { key: "snoozed", icon: Clock3 }, { key: "sent", icon: Send }, { key: "drafts", icon: File },
] as const;
const moreViews = [{ key: "all", icon: Mail }, { key: "spam", icon: Report }, { key: "trash", icon: Trash2 }] as const;
const PAGE = 50;

type Search = Pick<MailQuery, "from" | "to" | "subject" | "body" | "text" | "after" | "before" | "hasAttachment">;
const encodeSearch = (search: Search) => `search-${encodeURIComponent(JSON.stringify(search))}`;
function decodeSearch(view: string): Search | undefined {
  if (!view.startsWith("search-")) return undefined;
  try { return JSON.parse(decodeURIComponent(view.slice(7))) as Search; } catch { return undefined; }
}
/** What the search box shows for a search, in Gmail's words: `from:alice has:attachment plan`. */
function searchText(search: Search) {
  const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10).replaceAll("-", "/");
  return [search.from && `from:${quote(search.from)}`, search.to && `to:${quote(search.to)}`, search.subject && `subject:${quote(search.subject)}`,
    search.hasAttachment && "has:attachment", search.after !== undefined && `after:${day(search.after)}`, search.before !== undefined && `before:${day(search.before)}`,
    search.body, search.text].filter(Boolean).join(" ");
}
/** Gmail's operators typed in the search box, read back into conditions. */
export function parseSearch(text: string): Search {
  const search: Search = {};
  const words: string[] = [];
  for (const match of text.matchAll(/(\w+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/g)) {
    const [, operator, , quoted, phrase, word] = match;
    const value = quoted ?? match[2];
    if (operator === "from") search.from = value;
    else if (operator === "to") search.to = value;
    else if (operator === "subject") search.subject = value;
    else if (operator === "has" && value === "attachment") search.hasAttachment = true;
    else if ((operator === "after" || operator === "before") && !Number.isNaN(Date.parse(value.replaceAll("/", "-")))) search[operator] = Date.parse(value.replaceAll("/", "-"));
    else words.push(phrase ?? word ?? match[0]);
  }
  if (words.length) search.text = words.join(" ");
  return search;
}

/** Where a view takes its conversations from, in the mailbox's folders. */
function queryOf(view: string, folders: Folder[]): Omit<MailQuery, "mailbox"> | undefined {
  const role = (name: Folder["role"]) => folders.find((folder) => folder.role === name)?.id;
  switch (view) {
    case "inbox": return { folder: role("inbox") };
    case "starred": return { starred: true };
    case "sent": return { folder: role("sent") };
    case "drafts": return { folder: role("drafts") };
    case "all": return {};
    case "spam": return { folder: role("junk") };
    case "trash": return { folder: role("trash") };
    case "snoozed": return undefined;
    default:
      if (view.startsWith("label-")) return { folder: view.slice(6) };
      return decodeSearch(view);
  }
}

export default function WebMail({ route, files }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const [, , mailboxId, viewPart, threadId] = route.split("/").map((part) => (part ? decodeURIComponent(part) : part));
  const view = (viewPart || "inbox") as ViewKey;
  const [mailboxes, setMailboxes] = useState<MailboxView[]>();
  const [failure, setFailure] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const loadMailboxes = useCallback(() => {
    capability<MailboxView[]>("mail.mailbox.list").then((list) => { setMailboxes(list); setFailure(""); }).catch((error) => setFailure(errorText(error)));
  }, []);
  useEffect(loadMailboxes, [loadMailboxes]);
  const current = mailboxes?.find((mailbox) => mailbox.id === mailboxId);
  // The first mailbox opens by default: Alice's inbox after the local test (MAIL-011).
  useEffect(() => {
    if (mailboxes?.length && (!mailboxId || mailboxId === "binding-failed" && !viewPart)) location.replace(mailboxPath(mailboxes[0]));
  }, [mailboxes, mailboxId, viewPart]);
  const admin = Boolean(session?.principal?.scopes.includes("admin") || administers(session?.principal?.workspace?.role));
  const compose = (draft: Omit<Draft, "key">) => setDrafts((open) => [...open.filter((each) => each.mailbox.id === draft.mailbox.id), { ...draft, key: crypto.randomUUID() }].slice(-2));

  return <div className="ml-page">
    <MailBar current={current} mailboxes={mailboxes ?? []} view={view} onMenu={() => setCollapsed((value) => !value)}/>
    {failure && <p className="ml-failure" role="alert">{failure}</p>}
    {mailboxId === "binding-failed" && <div className="ml-empty" role="alert"><h1>{t("mail.bind.failed")}</h1><p>{viewPart}</p></div>}
    {mailboxes && !mailboxes.length && mailboxId !== "binding-failed" && <NoMailbox admin={admin} mailboxes={mailboxes}/>}
    {mailboxId && mailboxId !== "binding-failed" && mailboxes && !current && <div className="ml-empty" role="alert"><h1>{t("mail.notYours.title")}</h1><p>{t("mail.notYours.body")}</p></div>}
    {current && <div className={`ml-body ${collapsed ? "collapsed" : ""}`}>
      <Mailbox key={current.id} mailbox={current} view={view} threadId={threadId} files={files} collapsed={collapsed}
        onCompose={(draft) => compose({ ...draft, mailbox: current })}/>
    </div>}
    {drafts.map((draft) => <Compose key={draft.key} draft={draft} files={files} onClose={() => setDrafts((open) => open.filter((each) => each.key !== draft.key))}/>)}
  </div>;
}

/** The bar across the top: the menu, Mail's mark, the search with its options and chips, and the mailbox's picture. */
function MailBar({ current, mailboxes, view, onMenu }: { current?: MailboxView; mailboxes: MailboxView[]; view: string; onMenu: () => void }) {
  const t = useT();
  const searched = decodeSearch(view);
  const [text, setText] = useState(searched ? searchText(searched) : "");
  const [advanced, setAdvanced] = useState(false);
  useEffect(() => { setText(searched ? searchText(searched) : ""); }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = (search: Search) => {
    if (!current) return;
    const kept = Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined && value !== "" && value !== false)) as Search;
    location.hash = Object.keys(kept).length ? mailboxPath(current, encodeSearch(kept)) : mailboxPath(current);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); run(parseSearch(text)); };
  return <header className="ml-bar">
    <div className="ml-bar-start">
      <button type="button" className="ml-round" aria-label={t("mail.mainMenu")} title={t("mail.mainMenu")} onClick={onMenu}><Menu size={24}/></button>
      <a className="ml-logo" href={current ? mailboxPath(current) : "#/mail"}><ProductIcon kind="mail" size={40}/><span>{t("mail.product")}</span></a>
    </div>
    <form className="ml-search" role="search" onSubmit={submit}>
      <button type="submit" className="ml-round" aria-label={t("mail.search")} title={t("mail.search")}><Search size={24}/></button>
      <input type="search" value={text} onChange={(event) => setText(event.target.value)} placeholder={t("mail.searchMail")} aria-label={t("mail.searchMail")} disabled={!current}/>
      {searched && <button type="button" className="ml-round" aria-label={t("mail.clearSearch")} title={t("mail.clearSearch")} onClick={() => current && (location.hash = mailboxPath(current))}><X size={24}/></button>}
      <button type="button" className="ml-round" aria-label={t("mail.searchOptions")} title={t("mail.searchOptions")} aria-expanded={advanced} onClick={() => setAdvanced((open) => !open)} disabled={!current}><SlidersHorizontal size={24}/></button>
      {advanced && current && <AdvancedSearch mailbox={current} initial={searched ?? parseSearch(text)} onClose={() => setAdvanced(false)} onSearch={(search) => { setAdvanced(false); run(search); }}/>}
    </form>
    <div className="ml-bar-end">
      {current && <MailboxMenu current={current} mailboxes={mailboxes}/>}
      <AppsLauncher current="mail"/>
      <AccountMenu/>
    </div>
  </header>;
}

/** Gmail's advanced search, under the search box: every condition, together (MAIL-027). */
function AdvancedSearch({ mailbox, initial: given, onClose, onSearch }: { mailbox: MailboxView; initial: Search; onClose: () => void; onSearch: (search: Search) => void }) {
  const t = useT();
  const [search, setSearch] = useState<Search>(given);
  const day = (at?: number) => (at === undefined ? "" : new Date(at).toISOString().slice(0, 10));
  const field = (key: "from" | "to" | "subject" | "text", label: string) => {
    const off = !mailbox.abilities.search.includes(key);
    return <label className="ml-adv-row">
      <span>{label}</span>
      <input value={search[key] ?? ""} onChange={(event) => setSearch({ ...search, [key]: event.target.value })} disabled={off}
        title={off ? mailbox.abilities.unsupported[key] : undefined}/>
    </label>;
  };
  const attachmentsOff = !mailbox.abilities.search.includes("hasAttachment");
  return <div className="ml-advanced" role="dialog" aria-label={t("mail.advancedSearch")}>
    {field("from", t("mail.search.from"))}
    {field("to", t("mail.search.to"))}
    {field("subject", t("mail.search.subject"))}
    {/* Gmail's "Has the words" are words anywhere in the message, as words typed in the search box are. */}
    {field("text", t("mail.search.hasWords"))}
    <label className="ml-adv-row"><span>{t("mail.search.after")}</span>
      <input type="date" value={day(search.after)} onChange={(event) => setSearch({ ...search, after: event.target.value ? Date.parse(event.target.value) : undefined })}/></label>
    <label className="ml-adv-row"><span>{t("mail.search.before")}</span>
      <input type="date" value={day(search.before)} onChange={(event) => setSearch({ ...search, before: event.target.value ? Date.parse(event.target.value) + 86_400_000 : undefined })}/></label>
    <label className="ml-adv-check" title={attachmentsOff ? mailbox.abilities.unsupported.hasAttachment : undefined}>
      <input type="checkbox" checked={Boolean(search.hasAttachment)} disabled={attachmentsOff} onChange={(event) => setSearch({ ...search, hasAttachment: event.target.checked || undefined })}/>
      {t("mail.search.hasAttachment")}
    </label>
    {attachmentsOff && <p className="ml-hint">{mailbox.abilities.unsupported.hasAttachment}</p>}
    <div className="ml-adv-actions">
      <button type="button" className="ml-text" onClick={onClose}>{t("mail.cancel")}</button>
      <button type="button" className="ml-filled" onClick={() => onSearch(search)}>{t("mail.search")}</button>
    </div>
  </div>;
}

/** The menu of mailboxes behind the mailbox's picture and address (MAIL-022). */
function MailboxMenu({ current, mailboxes }: { current: MailboxView; mailboxes: MailboxView[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div className="ml-mailboxes" ref={holder}>
    <button type="button" className="ml-current" aria-haspopup="menu" aria-expanded={open} aria-label={t("mail.mailboxMenu", { address: current.address })}
      title={t("mail.mailboxMenu", { address: current.address })} onClick={() => setOpen((value) => !value)}>
      <span className="ml-address">{current.address}</span>
      <span className="ml-avatar" style={{ background: colorOf(current.address) }}>{initial(current.name || current.address)}</span>
    </button>
    {open && <div className="ml-menu" role="menu" aria-label={t("mail.mailboxes")}>
      <p className="ml-menu-head">{t("mail.mailboxes")}</p>
      {mailboxes.map((mailbox) => <a key={mailbox.id} role="menuitemradio" aria-checked={mailbox.id === current.id} href={mailboxPath(mailbox)}
        className={mailbox.id === current.id ? "current" : ""} onClick={(event) => {
          setOpen(false);
          // A mailbox its provider no longer lets in is bound again, at the provider.
          if (mailbox.state === "reconnect" && (mailbox.provider === "gmail" || mailbox.provider === "microsoft")) { event.preventDefault(); void startBinding(mailbox.provider); }
        }}>
        <span className="ml-avatar" style={{ background: colorOf(mailbox.address) }}>{initial(mailbox.name || mailbox.address)}</span>
        <span className="ml-who"><strong>{mailbox.name}</strong><span>{mailbox.address}</span>
          <span className="ml-kind">{t(`mail.kind.${mailbox.kind}`)}{mailbox.state === "reconnect" ? ` · ${t("mail.reconnect")}` : ""}{!mailbox.rights.sendAs ? ` · ${t("mail.readOnly")}` : ""}</span></span>
        {mailbox.id === current.id && <Check size={20}/>}
      </a>)}
      <button type="button" role="menuitem" className="ml-menu-action" onClick={() => { setOpen(false); setAdding(true); }}><Plus size={20}/>{t("mail.bind.addAnother")}</button>
      {current.provider !== "stalwart" && current.rights.manage && <button type="button" role="menuitem" className="ml-menu-action" onClick={() => {
        void capability("mail.binding.remove", { mailbox: current.id }).then(() => { location.assign("#/mail"); location.reload(); });
      }}><X size={20}/>{t("mail.bind.remove", { address: current.address })}</button>}
    </div>}
    {adding && <AddMailbox mailboxes={mailboxes} onClose={() => setAdding(false)}/>}
  </div>;
}

function NoMailbox({ admin, mailboxes }: { admin: boolean; mailboxes: MailboxView[] }) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  return <div className="ml-empty">
    <h1>{t("mail.none.title")}</h1>
    <p>{admin ? t("mail.none.admin") : t("mail.none.member")}</p>
    <div className="ml-actions centered">
      {admin && <a className="ml-filled" href="#/admin/p/mail.admin">{t("mail.none.setUp")}</a>}
      <button type="button" className="ml-outlined" onClick={() => setAdding(true)}>{t("mail.bind.addAnother")}</button>
    </div>
    {adding && <AddMailbox mailboxes={mailboxes} onClose={() => setAdding(false)}/>}
  </div>;
}

/** One mailbox: its side column and what the view shows. Everything here is keyed by the mailbox and goes with it. */
function Mailbox({ mailbox, view, threadId, files, collapsed, onCompose }: {
  mailbox: MailboxView; view: ViewKey; threadId?: string; files: AppPageProps["files"]; collapsed: boolean; onCompose: (draft: Omit<Draft, "key" | "mailbox">) => void;
}) {
  const t = useT();
  const [folders, setFolders] = useState<Folder[]>();
  const [failure, setFailure] = useState("");
  const loadFolders = useCallback(() => {
    capability<Folder[]>("mail.folder.list", { mailbox: mailbox.id }).then(setFolders).catch((error) => setFailure(errorText(error)));
  }, [mailbox.id]);
  useEffect(loadFolders, [loadFolders]);
  const [more, setMore] = useState(false);
  const count = (role: Folder["role"]) => folders?.find((folder) => folder.role === role)?.unread ?? 0;
  const labels = (folders ?? []).filter((folder) => !folder.role);
  const entry = (key: string, Icon: typeof Inbox, unread = 0) => {
    const off = key === "snoozed";
    const label = t(`mail.view.${key}`);
    return off
      ? <span key={key} className="ml-nav-item off" aria-disabled="true" title={t("mail.snoozedLater")}><Icon size={20}/><span>{label}</span></span>
      : <a key={key} className={`ml-nav-item ${view === key ? "current" : ""}`} href={mailboxPath(mailbox, key)} aria-current={view === key ? "page" : undefined}>
        <Icon size={20}/><span>{label}</span>{unread > 0 && <b>{unread}</b>}
      </a>;
  };
  const canWrite = mailbox.rights.sendAs;
  return <>
    <nav className="ml-side" aria-label={t("mail.product")}>
      <button type="button" className="ml-compose" onClick={() => onCompose({})} disabled={!canWrite} title={canWrite ? undefined : t("mail.cannotSend", { address: mailbox.address })}>
        <Pencil size={24}/><span>{t("mail.compose")}</span>
      </button>
      {!collapsed && <>
        {mainViews.map(({ key, icon }) => entry(key, icon, key === "inbox" ? count("inbox") : key === "drafts" ? folders?.find((folder) => folder.role === "drafts")?.total ?? 0 : 0))}
        <button type="button" className="ml-nav-item" aria-expanded={more} onClick={() => setMore((value) => !value)}>
          <ChevronDown size={20} className={more ? "ml-up" : ""}/><span>{more ? t("mail.less") : t("mail.more")}</span>
        </button>
        {more && moreViews.map(({ key, icon }) => entry(key, icon, key === "spam" ? count("junk") : 0))}
        <div className="ml-labels">
          <h2>{t("mail.labels")}</h2>
          <button type="button" className="ml-round small" aria-label={t("mail.createLabel")} title={t("mail.labelsLater")} disabled><Plus size={20}/></button>
        </div>
        {labels.map((folder) => <a key={folder.id} className={`ml-nav-item ${view === `label-${folder.id}` ? "current" : ""}`} href={mailboxPath(mailbox, `label-${folder.id}`)}>
          <Tag size={20}/><span>{folder.name}</span>{folder.unread > 0 && <b>{folder.unread}</b>}
        </a>)}
      </>}
    </nav>
    <main className="ml-main" aria-label={t("mail.list")}>
      {failure && <p className="ml-failure" role="alert">{failure}</p>}
      {folders && (threadId
        ? <Reading key={`${mailbox.id}/${threadId}`} mailbox={mailbox} threadId={threadId} back={mailboxPath(mailbox, view)} folders={folders} files={files}
          onCompose={onCompose} onChanged={loadFolders}/>
        : <ThreadList key={`${mailbox.id}/${view}`} mailbox={mailbox} view={view} folders={folders} onChanged={loadFolders}/>)}
    </main>
  </>;
}

/** The list of conversations, with its toolbar and its pages (docs/ui/mail.md, The inbox). */
function ThreadList({ mailbox, view, folders, onChanged }: { mailbox: MailboxView; view: ViewKey; folders: Folder[]; onChanged: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [page, setPage] = useState<ThreadPage>();
  const [position, setPosition] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [failure, setFailure] = useState("");
  const asked = useRef(0);
  const query = useMemo(() => queryOf(view, folders), [view, folders]);
  const load = useCallback(() => {
    if (!query) return;
    const pass = ++asked.current;
    capability<ThreadPage>("mail.thread.list", { mailbox: mailbox.id, ...query, position, limit: PAGE })
      // An answer for another mailbox or an earlier question is dropped (MAIL-023).
      .then((answer) => { if (pass === asked.current && answer.mailbox === mailbox.id) { setPage(answer); setFailure(""); } })
      .catch((error) => { if (pass === asked.current) setFailure(errorText(error)); });
  }, [mailbox.id, query, position]);
  useEffect(load, [load]);
  const searched = decodeSearch(view);
  const chosen = page?.threads.filter((thread) => selected.has(thread.id)) ?? [];
  const change = async (input: object, threads = chosen) => {
    if (!threads.length) return;
    try {
      await capability("mail.message.update", { mailbox: mailbox.id, messages: threads.map((thread) => thread.id), ...input });
      setSelected(new Set());
      load();
      onChanged();
    } catch (error) { setFailure(errorText(error)); }
  };
  if (!query) return <div className="ml-empty"><p>{t("mail.snoozedLater")}</p></div>;
  const all = Boolean(page?.threads.length) && chosen.length === page?.threads.length;
  return <section className="ml-list">
    <div className="ml-toolbar" role="toolbar" aria-label={t("mail.listActions")}>
      <input type="checkbox" className="ml-check" aria-label={t("mail.selectAll")} checked={all} onChange={() => setSelected(all ? new Set() : new Set(page?.threads.map((thread) => thread.id)))}/>
      <button type="button" className="ml-round small" aria-label={t("mail.refresh")} title={t("mail.refresh")} onClick={() => { load(); onChanged(); }}><Refresh size={20}/></button>
      {chosen.length > 0 && <>
        <button type="button" className="ml-round small" aria-label={t("mail.archive")} title={t("mail.archive")}
          disabled={!folders.some((folder) => folder.role === "archive") || !mailbox.rights.sendAs}
          onClick={() => change({ folder: folders.find((folder) => folder.role === "archive")?.id })}><Archive size={20}/></button>
        <button type="button" className="ml-round small" aria-label={t("mail.delete")} title={t("mail.delete")} disabled={!mailbox.rights.sendAs} onClick={() => change({ trash: true })}><Trash2 size={20}/></button>
        <button type="button" className="ml-round small" aria-label={t("mail.markUnread")} title={t("mail.markUnread")} onClick={() => change({ unread: true })}><MarkUnread size={20}/></button>
      </>}
      <button type="button" className="ml-round small" aria-label={t("mail.moreActions")} title={t("mail.moreActions")} disabled><EllipsisVertical size={20}/></button>
      <span className="ml-range">{page && page.total > 0 ? t("mail.range", { first: page.position + 1, last: page.position + page.threads.length, total: page.total }) : ""}</span>
      <button type="button" className="ml-round small" aria-label={t("mail.newer")} title={t("mail.newer")} disabled={position === 0} onClick={() => setPosition(Math.max(0, position - PAGE))}><ChevronLeft size={20}/></button>
      <button type="button" className="ml-round small" aria-label={t("mail.older")} title={t("mail.older")} disabled={!page || position + PAGE >= page.total} onClick={() => setPosition(position + PAGE)}><ChevronRight size={20}/></button>
    </div>
    {searched && <div className="ml-chips" aria-label={t("mail.searchChips")}>
      {(["from", "to"] as const).map((key) => <span key={key} className={`ml-chip ${searched[key] ? "on" : ""}`}>{searched[key] ? `${t(`mail.search.${key}`)} ${searched[key]}` : t(`mail.search.${key}`)}</span>)}
      <span className={`ml-chip ${searched.after !== undefined || searched.before !== undefined ? "on" : ""}`}>{searched.after !== undefined || searched.before !== undefined ? t("mail.chip.dates") : t("mail.chip.anyTime")}</span>
      <span className={`ml-chip ${searched.hasAttachment ? "on" : ""}`}>{t("mail.search.hasAttachment")}</span>
    </div>}
    {failure && <p className="ml-failure" role="alert">{failure}</p>}
    {page && !page.threads.length && <p className="ml-nothing">{searched ? t("mail.noResults") : t(`mail.emptyView.${view.startsWith("label-") ? "label" : view}`)}</p>}
    <table className="ml-rows" aria-label={t("mail.conversations")}>
      <tbody>
        {page?.threads.map((thread) => <Row key={thread.id} thread={thread} mailbox={mailbox} view={view} locale={locale} selected={selected.has(thread.id)}
          onSelect={(on) => setSelected((before) => { const next = new Set(before); if (on) next.add(thread.id); else next.delete(thread.id); return next; })}
          onStar={() => change({ starred: !thread.starred }, [thread])}/>)}
      </tbody>
    </table>
  </section>;
}

function Row({ thread, mailbox, view, locale, selected, onSelect, onStar }: {
  thread: ThreadSummary; mailbox: MailboxView; view: string; locale: string; selected: boolean; onSelect: (on: boolean) => void; onStar: () => void;
}) {
  const t = useT();
  const own = (email: string) => email.toLowerCase() === mailbox.address.toLowerCase();
  const sender = thread.participants.map((who) => (own(who.email) ? t("mail.me") : shownName(who))).join(", ") || t("mail.noSender");
  const open = () => { location.hash = `${mailboxPath(mailbox, view)}/${encodeURIComponent(thread.threadId)}`; };
  return <tr className={`ml-row ${thread.unread ? "unread" : "read"} ${selected ? "selected" : ""}`} onClick={(event) => { if (!(event.target as HTMLElement).closest("input, button")) open(); }}
    tabIndex={0} onKeyDown={(event) => { if (event.key === "Enter") open(); }} aria-label={`${sender}, ${thread.subject || t("mail.noSubject")}`}>
    <td className="ml-cell-check"><input type="checkbox" className="ml-check" checked={selected} aria-label={t("mail.select", { subject: thread.subject || t("mail.noSubject") })} onChange={(event) => onSelect(event.target.checked)}/></td>
    <td className="ml-cell-star"><button type="button" className={`ml-star ${thread.starred ? "on" : ""}`} aria-pressed={thread.starred} aria-label={thread.starred ? t("mail.starred") : t("mail.notStarred")}
      title={thread.starred ? t("mail.starred") : t("mail.notStarred")} onClick={onStar}>{thread.starred ? <StarFilled size={20}/> : <Star size={20}/>}</button></td>
    <td className="ml-cell-sender">{sender}{thread.count > 1 && <span className="ml-count">{thread.count}</span>}</td>
    <td className="ml-cell-text"><span className="ml-subject">{thread.subject || t("mail.noSubject")}</span><span className="ml-snippet"> - {thread.preview}</span></td>
    <td className="ml-cell-clip">{thread.hasAttachment && <Paperclip size={18} className="ml-clip" aria-label={t("mail.hasAttachment")}/>}</td>
    <td className="ml-cell-date">{listDate(thread.receivedAt, locale)}</td>
  </tr>;
}
