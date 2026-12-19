import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { activityCalendar } from "@open-workspace/client-core/model";
import { UndoSend, pendingSends, type PendingSend } from "./UndoSend";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { currentPack, useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { useSession } from "@open-workspace/client-core/account";
import { appById, appName, turnedOff, type AppPageProps } from "@open-workspace/client-core/apps";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import {
  hasProjectCommunicationPicker,
  openProjectCommunicationPicker,
  subscribeProjectCommunicationPicker,
} from "@open-workspace/client-core/project-communication";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { GENERAL_CONTEXT } from "@open-workspace/core/surface";
import { extractMailMessageParagraphs, isSelfHostedProvider, isTestAddress, MAILBOX_RESOURCE } from "@open-workspace/mail-contracts";
import { download, errorText, Modal, Popover } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Select } from "@open-workspace/client-core/ui/Select";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import {
  ArrowLeft, ArrowRight, AtSign, Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight, Download, Eye, Archive, FileCode, FileText, Globe, Mail, MoveToInbox, Settings, Menu, Paperclip, Pencil, Plus, Reply, RefreshCw,
  Search, Send, ShieldCheck, SlidersHorizontal, Star, Tag, Trash2, TriangleAlert, Undo2, UserMinus, X,
} from "@open-workspace/client-core/ui/icons";
import type { AnchorResolutionResult } from "@open-workspace/core/anchors";
import type { Availability } from "@open-workspace/core/capability";
import type { Mailbox, MailFolder, MailFolderList, MailLabel, MailMessage, MailMove, MailPartAnchor, MailStatus, MailSummary } from "@open-workspace/mail-contracts";
import { AddMailbox } from "./AddMailbox";
import { detectMailBrand } from "./provider-brands";
import { MailProviderMark } from "./ProviderMark";
import { mailApi, blobOf, PAGE_SIZE, type MailPageAnswer, type ThreadAnswer } from "./api";
import { takeFileDraft } from "@open-workspace/client-core/files/draft";
import { Composer, driveCard, type ComposerHandle } from "./Composer";
import { parseMailPartAnchorQuery, resolveMailPartTarget } from "./knowledge-navigation";
import { MailAiPanel } from "./MailAiPanel";
import { ThreadAiTools } from "./MailAiWidgets";
import { CalendarInviteCard, Delivery, FileCard, MailAttachmentName, MessageBody, MessagePreview, Original, type MailAnchorHighlight } from "./Reading";
import { buildMailParagraphEvidenceTarget } from "./evidence-anchor";
import { addressList, attachmentSize, draftsOf, reopenDraftBody, type Draft } from "./drafts";
import { mailboxAnswers } from "./scope";
import { fullTime, sentText, whenText } from "./when";
import { asksSomething, parseSearch, searchText, type SearchQuery } from "./search";
import { ListFiles } from "./ListFiles";
import { MeetDialog, MeetPanel, useMeetDialog, useSchedule } from "./MailMeet";
import { MailSidebar } from "./MailSidebar";
import { ListActions, rowActions, type ListAction } from "./ListActions";
import AttachmentPreview, { type AttachmentTarget } from "./AttachmentPreview";
import "./mail.css";
import "./list.css";
import "./inline.css";

const UndoPreferenceDialog = lazy(() => import("./UndoPreferenceDialog.tsx"));
const SignatureDialog = lazy(() => import("./SignatureDialog.tsx"));
const VacationDialog = lazy(() => import("./VacationDialog.tsx"));
const PersonalImportDialog = lazy(() => import("./PersonalImportDialog.tsx"));
const BlockedSendersDialog = lazy(() => import("./BlockedSendersDialog.tsx"));
const ClientAccessDialog = lazy(() => import("./ClientAccessDialog.tsx"));
const AliasesDialog = lazy(() => import("./AliasesDialog.tsx"));

/*
 * Web Mail (E2; MAIL-020 to MAIL-023, MAIL-027), after Gmail as measured on 2026-11-20 and 2026-11-23
 * (docs/ui/mail.md): the bar with the search field and, at its end, the menu of mailboxes beside the account; the
 * navigation with Compose; the list on a white panel; a conversation in its place; the composer at the bottom right.
 * Addresses: #/mail/<mailbox>/<inbox|sent|drafts|all>[/<message>] and #/mail/<mailbox>/search/<query>[/<message>].
 * Each mailbox is apart: an answer that comes for another mailbox than the one in use is dropped (scope.ts).
 *
 * E2's second part: each folder's and label's counts in the navigation (unread for the inbox and labels, all of them
 * for drafts, as Gmail shows them), the labels with Create new label, Archive, Delete and Move to Inbox and the
 * Labels menu above a conversation, the Trash, drafts opened again from the Drafts, and new mail shown as it arrives:
 * the page keeps its mailbox watched (mail.mailbox.watch) and reads again when the live channel tells of a change.
 * Label views: #/mail/<mailbox>/label/<label>[/<message>].
 */

type View = MailFolder | "search" | "label";
interface Place {
  mailbox?: string;
  view: View;
  query: string;
  label?: string;
  message?: string;
  anchor?: MailPartAnchor;
  anchorRevision?: string;
  anchorPassageId?: string;
}
interface AnchorBanner {
  kind: "moved" | "unavailable";
  reason?: string;
  text: string;
}
const views: View[] = ["inbox", "sent", "drafts", "all", "spam", "trash", "search", "label"];
const PHONE_DRAWER = "(max-width: 720px)";
const NAVIGATION: MailFolder[] = ["inbox", "sent", "drafts", "all", "spam", "trash"];
/** The changes to a mailbox the open page reads again for: any of Mail's events about it (new mail, moves, labels, marks, sends, drafts). */
const LIVE_TYPES = ["mail.*"];
/** How often the page asks again to keep its mailbox watched: before the server's five minutes run out. */
const WATCH_AGAIN_MS = 4 * 60_000;
const LAST_MAILBOX = "ow-mail.lastMailbox";
const ALL_INBOXES = "__all__";
type ListedMessage = MailSummary & { mailbox?: string };

function splitRouteQuery(route: string): [string, string] {
  const q = route.indexOf("?");
  return q < 0 ? [route, ""] : [route.slice(0, q), route.slice(q + 1)];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function placeOf(route: string): Place {
  const [rawPath, rawQuery] = splitRouteQuery(route);
  const [, , mailbox, view, ...rest] = rawPath.split("/");
  if (mailbox === "message" && view) {
    const messageId = safeDecode(view);
    const parsed = parseMailPartAnchorQuery(rawQuery, { messageId });
    const explicitMailbox = parsed.anchor?.mailboxId || new URLSearchParams(rawQuery).get("mailbox")?.trim() || undefined;
    return {
      mailbox: explicitMailbox,
      view: "all",
      query: "",
      message: messageId,
      ...(parsed.anchor ? { anchor: parsed.anchor } : {}),
      ...(parsed.revision ? { anchorRevision: parsed.revision } : {}),
      ...(parsed.passageId ? { anchorPassageId: parsed.passageId } : {}),
    };
  }
  const known = views.includes(view as View) ? view as View : "inbox";
  const decodedMailbox = mailbox ? safeDecode(mailbox) : undefined;
  const attachAnchor = (base: Place): Place => {
    if (!base.message || !rawQuery) return base;
    const parsed = parseMailPartAnchorQuery(rawQuery, { mailboxId: base.mailbox, messageId: base.message });
    return {
      ...base,
      ...(parsed.anchor ? { anchor: parsed.anchor } : {}),
      ...(parsed.revision ? { anchorRevision: parsed.revision } : {}),
      ...(parsed.passageId ? { anchorPassageId: parsed.passageId } : {}),
    };
  };
  if (known === "search") return attachAnchor({ mailbox: decodedMailbox, view: known, query: safeDecode(rest[0] ?? ""), ...(rest[1] ? { message: safeDecode(rest[1]) } : {}) });
  if (known === "label") return attachAnchor({ mailbox: decodedMailbox, view: known, query: "", label: safeDecode(rest[0] ?? ""), ...(rest[1] ? { message: safeDecode(rest[1]) } : {}) });
  return attachAnchor({ mailbox: decodedMailbox, view: known, query: "", ...(rest[0] ? { message: safeDecode(rest[0]) } : {}) });
}
export function routeOf(place: Place): string {
  const base = `#/mail/${encodeURIComponent(place.mailbox ?? "")}/${place.view}`;
  const withQuery = place.view === "search" ? `${base}/${encodeURIComponent(place.query)}` : place.view === "label" ? `${base}/${encodeURIComponent(place.label ?? "")}` : base;
  return place.message ? `${withQuery}/${encodeURIComponent(place.message)}` : withQuery;
}
const go = (place: Place) => { location.hash = routeOf(place); };

const initial = (text: string) => (text.trim()[0] ?? "?").toUpperCase();
const newSend = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** When a message came, as Gmail's list says it: the time today, the day this year, the date before. */
/** The zone the reader's settings resolved (G7): mail's times are theirs, never the browser's unless they follow it. */
const useReaderZone = () => useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();

/** The menu of mailboxes (MAIL-022, BP40): the current one's picture and address at the top right, unified inbox when multiple exist, and the others a click away. */
function MailboxMenu({ mailboxes, current, unified, onChoose, onChooseUnified, onAdd }: {
  mailboxes: Mailbox[]; current?: Mailbox; unified?: boolean;
  onChoose: (mailbox: Mailbox) => void; onChooseUnified?: () => void; onAdd?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  // E2: each mailbox's unread mail in its inbox, asked when the menu opens; one whose provider does not count shows none.
  const [unread, setUnread] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!open) return;
    let active = true;
    for (const mailbox of mailboxes) {
      if (mailbox.state === "reconnect" || !mailbox.rights.read) continue;
      void mailApi.folders(mailbox.address).then((found) => {
        const inbox = found.folders.find((entry) => entry.folder === "inbox");
        if (active && inbox) setUnread((before) => ({ ...before, [mailbox.address]: inbox.unread }));
      }, () => undefined);
    }
    return () => { active = false; };
  }, [open, mailboxes]);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open]);
  if (!current && !unified) return null;
  const readableCount = mailboxes.filter((mailbox) => mailbox.rights.read).length;
  const totalUnread = Object.values(unread).reduce((sum, count) => sum + count, 0);
  const labelAddress = unified ? t("mail.web.allInboxes") : current!.address;
  const currentBrand = !unified && current && !isSelfHostedProvider(current.provider)
    ? detectMailBrand({ provider: current.provider, address: current.address })
    : undefined;
  return <div className="ml-mailboxes" ref={holder}>
    <button type="button" className="ml-mailbox-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
      aria-label={t("mail.web.mailboxMenu", { address: labelAddress })} title={t("mail.web.mailboxMenu", { address: labelAddress })}>
      {currentBrand ? <span className="ml-avatar brand" aria-hidden="true"><MailProviderMark brand={currentBrand} size={18}/></span>
        : <span className={`ml-avatar ${unified ? "shared" : current!.kind}`} aria-hidden="true">{unified ? "★" : initial(current!.name || current!.address)}</span>}
      <span className="ml-mailbox-address">{labelAddress}</span>
      <ChevronDown size={18} aria-hidden="true"/>
    </button>
    {open && <div className="ml-mailbox-menu" role="menu" aria-label={t("mail.web.mailboxes")}>
      {readableCount > 1 && onChooseUnified && <button type="button" role="menuitemradio" aria-checked={Boolean(unified)}
        onClick={() => { setOpen(false); onChooseUnified(); }}>
        <span className="ml-avatar shared" aria-hidden="true">★</span>
        <span className="ml-mailbox-names"><strong>{t("mail.web.allInboxes")}</strong><span>{t("mail.web.allInboxesHint", { count: readableCount })}</span></span>
        {totalUnread > 0 ? <span className="ml-count" aria-label={t("mail.web.unreadCount", { count: totalUnread })}>{totalUnread}</span> : null}
        {unified && <Check size={18} aria-hidden="true"/>}
      </button>}
      {mailboxes.map((mailbox) => {
        const brand = !isSelfHostedProvider(mailbox.provider) ? detectMailBrand({ provider: mailbox.provider, address: mailbox.address }) : undefined;
        return <button key={mailbox.address} type="button" role="menuitemradio" aria-checked={!unified && mailbox.address === current?.address}
          onClick={() => { setOpen(false); onChoose(mailbox); }}>
          {brand ? <span className="ml-avatar brand" aria-hidden="true"><MailProviderMark brand={brand} size={18}/></span>
            : <span className={`ml-avatar ${mailbox.kind}`} aria-hidden="true">{initial(mailbox.name || mailbox.address)}</span>}
          <span className="ml-mailbox-names"><strong>{mailbox.name}</strong><span>{mailbox.address}</span>
            {mailbox.state === "reconnect" ? <em className="ml-attention">{t("mail.web.reconnectNeeded")}</em>
              : mailbox.kind === "delegated" && isSelfHostedProvider(mailbox.provider) ? <em>{t("mail.web.retained")}</em>
                : mailbox.kind === "shared" && isSelfHostedProvider(mailbox.provider) ? <em>{t(mailbox.rights.sendAs ? "mail.web.sharedSend" : "mail.web.sharedRead")}</em>
                : !isSelfHostedProvider(mailbox.provider) ? <em>{t(`mail.provider.${mailbox.provider}`)}{mailbox.kind === "shared" ? ` · ${t("mail.web.sharedByProvider")}` : ""}</em> : null}</span>
          {unread[mailbox.address] ? <span className="ml-count" aria-label={t("mail.web.unreadCount", { count: unread[mailbox.address] })}>{unread[mailbox.address]}</span> : null}
          {!unified && mailbox.address === current?.address && <Check size={18} aria-hidden="true"/>}
        </button>;
      })}
      {onAdd && <button type="button" role="menuitem" className="ml-menu-add" onClick={() => { setOpen(false); onAdd(); }}>
        <span className="ml-avatar add" aria-hidden="true">+</span><span className="ml-mailbox-names"><strong>{t("mail.web.addMailbox")}</strong></span>
      </button>}
    </div>}
  </div>;
}

/** Gmail's search options under the field: each condition, disabled with why where the mailbox's provider cannot answer it. */
function SearchOptions({ mailbox, query, onSearch, onClose }: { mailbox: Mailbox; query: SearchQuery; onSearch: (query: SearchQuery) => void; onClose: () => void }) {
  const t = useT();
  const calendar = activityCalendar();
  const [form, setForm] = useState({
    from: query.from ?? "", to: query.to ?? "", subject: query.subject ?? "", text: query.text ?? "", after: query.after === undefined ? "" : calendar.day(query.after),
    before: query.before === undefined ? "" : calendar.day(query.before - 1),
    hasAttachment: query.hasAttachment === true, folder: query.folder ?? "all",
  });
  const unavailable = (condition: string) => mailbox.conditions?.find((state) => state.condition === condition && !state.available)?.reason;
  const field = (name: "from" | "to" | "subject" | "text", label: string) => {
    const why = unavailable(name);
    return <label className="ml-option"><span>{label}</span>
      <input value={form[name]} disabled={Boolean(why)} title={why} onChange={(event) => setForm({ ...form, [name]: event.target.value })}/></label>;
  };
  const [invalidDate, setInvalidDate] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const after = calendar.bounds(form.after);
    const before = calendar.bounds(form.before);
    if ((form.after && !after) || (form.before && !before)) {
      setInvalidDate(true);
      return;
    }
    const next: SearchQuery = { folder: form.folder as MailFolder };
    for (const key of ["from", "to", "subject", "text"] as const) if (form[key].trim()) next[key] = form[key].trim();
    if (after) next.after = after.start;
    // Gmail's "before" leaves the day out; the date chosen here is the last day included.
    if (before) next.before = before.end;
    if (form.hasAttachment) next.hasAttachment = true;
    onSearch(next);
  };
  const attachmentWhy = unavailable("hasAttachment");
  return <form className="ml-options" role="dialog" aria-label={t("mail.web.searchOptions")} onSubmit={submit}>
    {field("from", t("mail.web.from"))}
    {field("to", t("mail.web.to"))}
    {field("subject", t("mail.web.subject"))}
    {field("text", t("mail.web.hasWords"))}
    <div className="ml-option-dates">
      <label className="ml-option"><span>{t("mail.web.after")}</span><input type="date" value={form.after} disabled={Boolean(unavailable("after"))} onChange={(event) => setForm({ ...form, after: event.target.value })}/></label>
      <label className="ml-option"><span>{t("mail.web.before")}</span><input type="date" value={form.before} disabled={Boolean(unavailable("before"))} onChange={(event) => setForm({ ...form, before: event.target.value })}/></label>
    </div>
    {invalidDate && <p role="alert">{t("mail.web.invalidDate")}</p>}
    <label className="ml-option"><span>{t("mail.web.searchIn")}</span>
      <Select value={form.folder} onChange={(event) => setForm({ ...form, folder: event.target.value as MailFolder })}>
        {(["all", "inbox", "sent", "drafts"] as const).map((folder) => <option key={folder} value={folder}>{t(`mail.folder.${folder}`)}</option>)}
      </Select></label>
    <label className="ml-check"><input type="checkbox" checked={form.hasAttachment} disabled={Boolean(attachmentWhy)} onChange={(event) => setForm({ ...form, hasAttachment: event.target.checked })}/>
      {t("mail.web.hasAttachment")}</label>
    {attachmentWhy && <p className="ml-why">{attachmentWhy}</p>}
    <div className="ml-option-actions">
      <button type="button" className="ml-text-button" onClick={onClose}>{t("mail.web.cancel")}</button>
      <button type="submit" className="ml-filled">{t("mail.web.search")}</button>
    </div>
  </form>;
}

/** E2: a label's name asked for, to make one or rename it, as Gmail's New label dialog does. */
function LabelDialog({ title, initial: given, onDone, onClose }: { title: string; initial?: string; onDone: (name: string) => Promise<void>; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState(given ?? "");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  return <Modal className="ml-label-dialog" labelledBy="ml-label-title" onClose={onClose}>
    <form onSubmit={(event) => {
      event.preventDefault();
      setBusy(true);
      void onDone(name.trim()).then(onClose, (failure) => { setProblem(errorText(failure)); setBusy(false); });
    }}>
      <h2 id="ml-label-title">{title}</h2>
      <label><span>{t("mail.label.nameField")}</span><input value={name} maxLength={200} onChange={(event) => setName(event.target.value)}/></label>
      {problem && <p className="ml-problem" role="alert">{problem}</p>}
      <div className="ml-dialog-actions">
        <button type="button" className="ml-text-button" onClick={onClose}>{t("mail.web.cancel")}</button>
        <button type="submit" className="ml-filled" disabled={busy || !name.trim()}>{t(given === undefined ? "mail.label.create" : "mail.label.save")}</button>
      </div>
    </form>
  </Modal>;
}

/** E2: Gmail's Labels menu above a conversation: each label checked where every message of it carries it. */
function LabelsMenu({ labels, carried, onToggle, onCreate }: { labels: MailLabel[]; carried: Set<string>; onToggle: (label: string, on: boolean) => void; onCreate: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div className="ml-labels-menu" ref={holder}>
    <button type="button" className="ml-round" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} aria-label={t("mail.label.labels")} title={t("mail.label.labels")}><Tag size={20}/></button>
    {open && <div className="ml-mailbox-menu ml-label-list" role="menu" aria-label={t("mail.label.labelAs")}>
      <p className="ml-menu-title">{t("mail.label.labelAs")}</p>
      {labels.map((label) => <button key={label.id} type="button" role="menuitemcheckbox" aria-checked={carried.has(label.id)} onClick={() => onToggle(label.id, !carried.has(label.id))}>
        <span className="ml-check-box" aria-hidden="true">{carried.has(label.id) && <Check size={16}/>}</span><span>{label.name}</span>
      </button>)}
      {!labels.length && <p className="ml-muted ml-menu-title">{t("mail.label.none")}</p>}
      <button type="button" role="menuitem" onClick={() => { holder.current?.querySelector("button")?.focus(); setOpen(false); onCreate(); }}><Plus size={16} aria-hidden="true"/><span>{t("mail.label.createNew")}</span></button>
    </div>}
  </div>;
}

type ChangeStar = (message: MailSummary) => Promise<void>;

function MessageStar({ message, change }: { message: MailSummary; change?: ChangeStar }) {
  const t = useT();
  const [pending, setPending] = useState(false);
  if (!change && message.starred === undefined) return null;
  const label = change ? t(message.starred ? "mail.web.unstar" : "mail.web.star") : t(message.starred ? "mail.web.starred" : "mail.web.unstarred");
  return <button type="button" className="ml-round small ml-star" aria-label={label} title={label} aria-pressed={Boolean(message.starred)}
    disabled={pending || !change} onClick={async () => {
      if (!change) return;
      setPending(true);
      try { await change(message); } finally { setPending(false); }
    }}><Star size={20} filled={Boolean(message.starred)} aria-hidden="true"/></button>;
}

function Row({ message, mailbox, href, view, locale, labels, accountBadge, changeStar, onOpen, onPreview, selected, onSelect, onAction, busy }: {
  message: MailSummary; mailbox: Mailbox; href: string; view: View; locale: string; labels?: MailLabel[]; accountBadge?: string;
  changeStar?: ChangeStar; onOpen?: () => void; onPreview(target: AttachmentTarget): void;
  selected: boolean; onSelect(): void; onAction(action: ListAction): void; busy: boolean;
}) {
  const t = useT();
  const zone = useReaderZone();
  const who = view === "sent" || view === "drafts" ? t("mail.web.toWhom", { to: message.to.join(", ") || t("mail.web.noRecipients") }) : message.from;
  const named = (message.labels ?? []).map((id) => labels?.find((label) => label.id === id)?.name).filter((name): name is string => Boolean(name));
  const subject = message.subject || t("mail.web.noSubject");
  const actions = rowActions(mailbox, view, message.unread);
  const files = Boolean(message.attachments?.length || message.cards?.length);
  return <li className={`ml-row ${message.unread ? "unread" : ""}`} data-selected={selected} data-actions={actions.length > 0}>
    <label className="ml-select-hit"><input type="checkbox" aria-label={t("mail.files.select", { subject })} disabled={!actions.length} checked={selected} onChange={onSelect}/></label>
    <MessageStar message={message} change={changeStar}/>
    <a className="ml-message-link" href={href} onClick={onOpen ? (event) => { event.preventDefault(); onOpen(); } : undefined}>
      <span className="ml-row-who">{view === "drafts" && <span className="ml-draft-mark">{t("mail.web.draftMark")} </span>}{view === "sent" || view === "drafts" ? who : <PersonChip name={who} size={20} embedded/>}</span>
      <span className="ml-row-what">{accountBadge && <span className="ml-account-pill">{accountBadge}</span>}{named.map((name) => <span key={name} className="ml-chip">{name}</span>)}<span className="ml-row-subject">{subject}</span>
        {message.preview && <span className="ml-row-preview"> – {message.preview}</span>}</span>
      {message.hasAttachment && !files && <Paperclip className="ml-row-clip" size={16} aria-label={t("mail.web.withAttachment")}/>}
      {message.unread && <span className="ml-visually-hidden">{t("mail.web.unread")}</span>}
      <time className="ml-row-when" dateTime={new Date(message.receivedAt).toISOString()}>{whenText(message.receivedAt, locale, zone)}</time>
    </a>
    <ListActions compact actions={actions} run={onAction} busy={busy}/>
    {files && <ListFiles mailbox={mailbox.address} message={message} onPreview={onPreview}/>}
  </li>;
}

/** Whether a file is a whole message Web Mail opens in place (MAIL-040): an .eml, or an Outlook .msg the server reads. */
const opensInPlace = (file: MailMessage["attachments"][number]) => ["message/rfc822", "application/vnd.ms-outlook"].includes(file.type.toLowerCase()) || /\.(eml|msg)$/i.test(file.name);

/**
 * When a message arrived, as Gmail dates it, and below it when the message says it was sent, with its sender's clock
 * where that reads otherwise: the two are never put in place of each other (G7, GLB-049).
 */
function MessageTimes({ message, locale }: { message: MailMessage; locale: string }) {
  const t = useT();
  const zone = useReaderZone();
  const sent = sentText(message.sent, locale, zone);
  const received = fullTime(message.receivedAt, locale, zone);
  const apart = sent && message.sent && (Math.abs(message.sent.at - message.receivedAt) >= 60_000 || sent.sender);
  return <span className="ml-times">
    <time className="ml-muted" dateTime={new Date(message.receivedAt).toISOString()} title={t("mail.web.receivedAt", { time: received })}>{received}</time>
    {apart && <time className="ml-muted ml-sent" dateTime={new Date(message.sent!.at).toISOString()}>
      {sent.sender ? t("mail.web.sentAtSender", { time: sent.time, sender: sent.sender }) : t("mail.web.sentAt", { time: sent.time })}
    </time>}
  </span>;
}

function MailUseAsEvidenceButton({ mailboxId, message }: { mailboxId: string; message: MailMessage }) {
  const t = useT();
  const who = useSession();
  const workspace = who?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const projectPickerReady = useSyncExternalStore(
    subscribeProjectCommunicationPicker,
    hasProjectCommunicationPicker,
  );
  const paragraphs = useMemo(() => extractMailMessageParagraphs(message).paragraphs, [message]);
  const pendingSelectionRef = useRef("");
  const [capturedSelection, setCapturedSelection] = useState("");
  if (!projectPickerReady) return null;

  const readSelection = () => (typeof window !== "undefined" ? window.getSelection()?.toString()?.trim() ?? "" : "");

  const openParagraph = (index?: number) => {
    const selectedText = index === undefined ? (pendingSelectionRef.current || readSelection()) : "";
    pendingSelectionRef.current = "";
    const paragraph = index !== undefined ? paragraphs[index] : paragraphs[0];
    openProjectCommunicationPicker(
      buildMailParagraphEvidenceTarget({
        workspace,
        mailboxId,
        message,
        ...(index !== undefined ? { paragraph } : selectedText ? { selectedText } : { paragraph }),
      }),
    );
  };

  const openSelected = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    openProjectCommunicationPicker(
      buildMailParagraphEvidenceTarget({
        workspace,
        mailboxId,
        message,
        selectedText: trimmed,
      }),
    );
  };

  if (paragraphs.length <= 1) {
    return (
      <button
        type="button"
        className="ml-round small"
        data-testid={`mail-use-as-evidence-${message.id}`}
        onMouseDown={() => {
          pendingSelectionRef.current = readSelection();
        }}
        onClick={() => openParagraph()}
        aria-label={t("mail.evidence.useAsEvidence")}
        title={t("mail.evidence.useAsEvidence")}
      >
        <Bookmark size={16} />
      </button>
    );
  }

  return (
    <div
      className="ml-evidence-wrap"
      onMouseDownCapture={(event) => {
        if ((event.target as HTMLElement | null)?.closest(".popover-trigger")) {
          setCapturedSelection(readSelection());
        }
      }}
      onKeyDownCapture={(event) => {
        if ((event.target as HTMLElement | null)?.closest(".popover-trigger")) {
          setCapturedSelection(readSelection());
        }
      }}
    >
      <Popover
        className="ml-evidence-menu"
        label={t("mail.evidence.useAsEvidence")}
        icon={<Bookmark size={18} />}
      >
        <div className="ml-evidence-heading" role="presentation">{t("mail.evidence.pickParagraph")}</div>
        {capturedSelection && (
          <button
            type="button"
            className="ml-evidence-option"
            data-testid="mail-use-as-evidence-selection"
            onClick={() => openSelected(capturedSelection)}
          >
            <span className="ml-evidence-index">{t("mail.evidence.useSelectedText")}</span>
            <span className="ml-evidence-excerpt">{capturedSelection.slice(0, 90)}</span>
          </button>
        )}
        {paragraphs.slice(0, 20).map((paragraph, idx) => (
          <button
            key={`${paragraph.mimePart}:${paragraph.startOffset}:${idx}`}
            type="button"
            className="ml-evidence-option"
            data-testid={`mail-use-as-evidence-paragraph-${idx}`}
            onClick={() => openParagraph(idx)}
          >
            <span className="ml-evidence-index">{t("mail.evidence.paragraphNumber", { index: idx + 1 })}</span>
            <span className="ml-evidence-excerpt">{paragraph.text.slice(0, 90)}</span>
          </button>
        ))}
      </Popover>
    </div>
  );
}

function Conversation({ thread, targetMessage, mailbox, locale, assistant, timeZone, aiPanelOpen, onToggleAiPanel, onReply, onReplyWithText, onDraftSaved, onForward, onForwardAttached, onDownload, onDownloadMessage, onUnread, onBlockSender, back, labels, onMove, onLabel, onCreateLabel, changeStar, anchorHighlight, anchorBanner }: {
  thread: ThreadAnswer; targetMessage?: string; mailbox: Mailbox; locale: string; back: string; changeStar?: ChangeStar;
  assistant?: Availability; timeZone: string; aiPanelOpen: boolean; onToggleAiPanel: () => void;
  labels?: MailLabel[]; onMove: (to: MailMove) => void; onLabel: (label: string, on: boolean) => void; onCreateLabel: () => void;
  onReply: (message: MailMessage, all: boolean, initialText?: string, destination?: string) => void; onReplyWithText: (message: MailMessage, text: string) => void; onDraftSaved: (notice: string) => void;
  onForward: (message: MailMessage) => void; onForwardAttached: (message: MailMessage) => void;
  onDownload: (message: MailMessage, attachment: MailMessage["attachments"][number]) => void; onDownloadMessage: (message: MailMessage) => void; onUnread: () => void;
  onBlockSender: (sender: string) => void;
  anchorHighlight?: MailAnchorHighlight;
  anchorBanner?: AnchorBanner;
}) {
  const t = useT();
  const target = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    // Direct message links can point well below the first message. Part anchors handle their own positioning.
    if (targetMessage && targetMessage !== thread.messages[0]?.id) target.current?.scrollIntoView({ block: "start" });
  }, [targetMessage, thread.id]);
  const last = thread.messages[thread.messages.length - 1];
  const groups = last?.groupAddresses ?? [];
  const canSend = mailbox.rights.sendAs;
  const retained = isSelfHostedProvider(mailbox.provider) && mailbox.kind === "delegated";
  // E4: an attached message opened in place, and a message's original.
  const [opened, setOpened] = useState<{ message: string; attachment: string; name: string }>();
  const [original, setOriginal] = useState<string>();
  const shownInline = (message: MailMessage, file: MailMessage["attachments"][number]) => Boolean(file.inline && file.cid && message.html?.includes(`data-cid="${file.cid.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`));
  return <article className="ml-thread" aria-label={thread.subject || t("mail.web.noSubject")}>
    <div className="ml-toolbar">
      <a className="ml-round" href={back} aria-label={t("mail.web.back")} title={t("mail.web.back")}><ArrowLeft size={20}/></a>
      {/* Gmail's Archive, Delete and Move to Inbox; each disabled with why where the provider does not do it. */}
      {(() => {
        const why = (ability: string) => mailbox.abilities?.find((entry) => entry.ability === ability && !entry.available)?.reason;
        const inTrash = thread.messages.every((message) => message.folders.includes("trash"));
        const inSpam = thread.messages.every((message) => message.folders.includes("spam"));
        const inInbox = thread.messages.some((message) => message.folders.includes("inbox"));
        const labelsWhy = why("labels");
        const carried = new Set((labels ?? []).filter((label) => thread.messages.every((message) => message.labels?.includes(label.id))).map((label) => label.id));
        return <>
          {!inTrash && !inSpam && inInbox && <button type="button" className="ml-round" disabled={Boolean(why("archive"))} onClick={() => onMove("archive")} aria-label={t("mail.web.archive")} title={why("archive") ?? t("mail.web.archive")}><Archive size={20}/></button>}
          {!inSpam && !inTrash && <button type="button" className="ml-round" onClick={() => onMove("spam")} aria-label={t("mail.web.reportSpam")} title={t("mail.web.reportSpam")}><TriangleAlert size={20}/></button>}
          {!inTrash && <button type="button" className="ml-round" disabled={Boolean(why("trash"))} onClick={() => onMove("trash")} aria-label={t("mail.web.delete")} title={why("trash") ?? t("mail.web.delete")}><Trash2 size={20}/></button>}
          {(inTrash || inSpam || !inInbox) && <button type="button" className="ml-round" disabled={Boolean(why("trash") && why("archive"))} onClick={() => onMove("inbox")} aria-label={t("mail.web.moveToInbox")} title={t("mail.web.moveToInbox")}><MoveToInbox size={20}/></button>}
          {labelsWhy ? <button type="button" className="ml-round" disabled aria-label={t("mail.label.labels")} title={labelsWhy}><Tag size={20}/></button>
            : <LabelsMenu labels={labels ?? []} carried={carried} onToggle={onLabel} onCreate={onCreateLabel}/>}
        </>;
      })()}
      <span className="ml-toolbar-gap"/>
      <button type="button" className="ml-round" disabled={retained} onClick={onUnread} aria-label={t("mail.web.markUnread")} title={t(retained ? "mail.web.retained" : "mail.web.markUnread")}><Mail size={20}/></button>
    </div>
    <h2 className="ml-subject">{thread.subject || t("mail.web.noSubject")}</h2>
    {anchorBanner && <p className={`ml-anchor-banner ${anchorBanner.kind}`} role="status" data-anchor-status={anchorBanner.kind} data-anchor-reason={anchorBanner.reason}>{anchorBanner.text}</p>}
    {last && <ThreadAiTools key={`${mailbox.address}:${thread.id}:${last.id}`} mailbox={mailbox.address} message={last} canSend={canSend}
      assistant={assistant} timeZone={timeZone} panelOpen={aiPanelOpen} onTogglePanel={onToggleAiPanel}
      onReplyWithText={onReplyWithText} onDraftSaved={onDraftSaved}/>}
    {thread.messages.map((message) => <section key={message.id} ref={message.id === targetMessage ? target : undefined} className="ml-message" aria-label={t("mail.web.messageFrom", { from: message.from })}>
      <header>
        <PersonChip name={message.from} size={40} avatarOnly/>
        <div className="ml-message-who">
          <strong>{message.from}</strong>
          <span className="ml-muted">{t("mail.web.toWhom", { to: [...message.to, ...message.cc].join(", ") || t("mail.web.noRecipients") })}</span>
        </div>
        <MessageTimes message={message} locale={locale}/>
        <div className="ml-message-actions">
          <MessageStar message={message} change={changeStar}/>
          <MailUseAsEvidenceButton mailboxId={mailbox.address} message={message}/>
          {message.from.toLowerCase() !== mailbox.address.toLowerCase() && <button type="button" className="ml-round small" onClick={() => onBlockSender(message.from)} aria-label={t("mail.blocked.blockSender", { sender: message.from })} title={t("mail.blocked.blockSender", { sender: message.from })}><UserMinus size={16}/></button>}
          <button type="button" className="ml-round small" onClick={() => onDownloadMessage(message)} aria-label={t("mail.read.downloadMessage")} title={t("mail.read.downloadMessage")}><Download size={16}/></button>
          <button type="button" className="ml-round small" onClick={() => setOriginal(message.id)} aria-label={t("mail.read.showOriginal")} title={t("mail.read.showOriginal")}><FileCode size={16}/></button>
          {canSend && <button type="button" className="ml-round small" onClick={() => onForwardAttached(message)} aria-label={t("mail.read.forwardAttached")} title={t("mail.read.forwardAttached")}><Paperclip size={16}/></button>}
        </div>
      </header>
      {message.protection && <p className="ml-protection"><ShieldCheck size={14} aria-hidden="true"/>{t(`mail.read.protection.${message.protection}`)}</p>}
      {message.aiGenerated && <p className="ml-ai-banner" data-testid="mail-ai-banner" role="note">{t("mail.aiDisclosure.sentByAi")}</p>}
      {message.calendarInvite && <CalendarInviteCard mailbox={mailbox.address} invite={message.calendarInvite}/>}
      <MessageBody mailbox={mailbox.address} message={message} anchorHighlight={anchorHighlight}/>
      {message.cards?.length ? <div className="ml-cards" role="group" aria-label={t("mail.card.files")}>{message.cards.map((card) => <FileCard key={card.file} card={card}/>)}</div> : null}
      {message.folders.includes("sent") && <Delivery mailbox={mailbox.address} message={message.id}/>}
      {message.attachments.some((file) => !shownInline(message, file)) && <ul className="ml-attachments" aria-label={t("mail.web.attachments")}>
        {message.attachments.filter((file) => !shownInline(message, file)).map((file) => <li key={file.blobId}>
          <MailAttachmentName file={file}/>
          {file.aiDisclosure?.containsAiGenerated && <span className="ml-ai-badge" data-testid="mail-attachment-ai-badge">{t("mail.aiDisclosure.containsAi")}</span>}
          <span className="ml-muted">{attachmentSize(file.size, locale)}</span>
          {opensInPlace(file) && <button type="button" className="ml-round small" onClick={() => setOpened({ message: message.id, attachment: file.blobId, name: file.name })} aria-label={t("mail.read.openMessage", { name: file.name })} title={t("mail.read.openMessage", { name: file.name })}><Eye size={16}/></button>}
          <button type="button" className="ml-round small" onClick={() => onDownload(message, file)} aria-label={t("mail.web.download", { name: file.name })} title={t("mail.web.download", { name: file.name })}><Download size={16}/></button>
        </li>)}
      </ul>}
    </section>)}
    {opened && <MessagePreview mailbox={mailbox.address} message={opened.message} attachment={opened.attachment} name={opened.name} onClose={() => setOpened(undefined)}/>}
    {original && <Original mailbox={mailbox.address} message={original} onClose={() => setOriginal(undefined)}/>}
    <div className="ml-answers">
      {groups.length > 0 && last.from !== mailbox.address && !groups.includes(last.from) &&
        <button type="button" className="ml-outlined" disabled={!canSend} onClick={() => onReply(last, false, undefined, last.from)}>
          <Reply size={20}/>{t("mail.routing.replySender")}
        </button>}
      {groups.map(address => <button key={address} type="button" className="ml-outlined" disabled={!canSend} title={address}
        onClick={() => onReply(last, false, undefined, address)}>
        <Reply size={20}/>{t("mail.routing.replyGroup")}{groups.length > 1 && " · " + address}
      </button>)}
      {(!groups.length || last.replyTo.some(address => !groups.includes(address) && address !== last.from)) &&
      <button type="button" className="ml-outlined" disabled={!canSend} title={canSend ? undefined : t("mail.web.readOnly")} onClick={() => onReply(last, false)}><Reply size={20}/>{t("mail.web.reply")}</button>}
      <button type="button" className="ml-outlined" disabled={!canSend} title={canSend ? undefined : t("mail.web.readOnly")} onClick={() => onReply(last, true)}><Reply size={20}/>{t("mail.web.replyAll")}</button>
      <button type="button" className="ml-outlined" disabled={!canSend} title={canSend ? undefined : t("mail.web.readOnly")} onClick={() => onForward(last)}><ArrowRight size={20}/>{t("mail.web.forward")}</button>
    </div>
    {!canSend && <p className="ml-why">{t("mail.web.readOnly")}</p>}
  </article>;
}

export default function WebMail({ app, route }: AppPageProps) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const inline = currentPack()?.capabilities?.persistentChrome === false;
  const locale = useLocale();
  const who = useSession();
  const me = who?.principal?.user.id ?? "local-user";
  const place = useMemo(() => placeOf(route), [route]);
  const [status, setStatus] = useState<MailStatus>();
  const [mailboxes, setMailboxes] = useState<Mailbox[]>();
  const [problem, setProblem] = useState("");
  const [listAnswer, setList] = useState<Omit<MailPageAnswer, "messages"> & { query: SearchQuery; messages: ListedMessage[] }>();
  const [listProblem, setListProblem] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [position, setPosition] = useState(0);
  const [thread, setThread] = useState<ThreadAnswer>();
  const [anchorResolution, setAnchorResolution] = useState<{ key: string; result?: AnchorResolutionResult }>();
  const [typed, setTyped] = useState(place.view === "search" ? place.query : "");
  const [options, setOptions] = useState(false);
  const searchPlace = useRef<HTMLDivElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  const closeOptions = () => {
    setOptions(false);
    optionsButton.current?.focus();
  };
  useEffect(() => {
    if (!options) return;
    searchPlace.current?.querySelector<HTMLInputElement>(".ml-options input:enabled")?.focus();
    const away = (event: PointerEvent) => {
      if (!searchPlace.current?.contains(event.target as Node)) setOptions(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [options]);
  const [mailPath, mailQuery] = splitRouteQuery(route);
  const meetApp = inline && appById("meet");
  const requested = meetApp && !turnedOff(meetApp, who?.servicesOff) && !window.matchMedia(PHONE_DRAWER).matches
    ? new URLSearchParams(mailQuery).get("meet") || undefined : undefined;
  const schedule = useSchedule(Boolean(requested));
  const meet = requested === "home" ? schedule.meetings?.[0]?.code ?? "home" : requested;
  function setMeet(code?: string) {
    const next = new URLSearchParams(mailQuery);
    if (code) next.set("meet", code);
    else next.delete("meet");
    location.hash = "#" + mailPath + (next.size ? "?" + next : "");
  }
  const [meetExpanded, setMeetExpanded] = useState(true);
  const meeting = useMeetDialog();
  const foldKey = who ? `ow-mail.folded.${who.principal?.workspace?.id}.${me}` : undefined;
  const [drawer, setDrawer] = useState(() => typeof window === "undefined" || !window.matchMedia(PHONE_DRAWER).matches);
  // Restore the folded width before the first paint, including on return from Chat.
  useLayoutEffect(() => {
    if (inline && foldKey && !window.matchMedia(PHONE_DRAWER).matches) setDrawer(sessionStorage.getItem(foldKey) !== "true");
  }, [inline, foldKey]);
  function toggleMenu() {
    if (meet) return setMeetExpanded(!meetExpanded);
    if (inline && foldKey && !window.matchMedia(PHONE_DRAWER).matches) sessionStorage.setItem(foldKey, String(drawer));
    setDrawer(!drawer);
  }
  useEffect(() => {
    const phone = window.matchMedia(PHONE_DRAWER);
    const resizeDrawer = (event: MediaQueryListEvent) => {
      setDrawer(!event.matches && (!inline || !foldKey || sessionStorage.getItem(foldKey) !== "true"));
      if (event.matches && meet) setMeet();
    };
    phone.addEventListener("change", resizeDrawer);
    return () => phone.removeEventListener("change", resizeDrawer);
  }, [route, meet, foldKey, inline]);
  function closePhoneDrawer() {
    if (window.matchMedia(PHONE_DRAWER).matches) setDrawer(false);
  }
  const [aiPanel, setAiPanel] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [undoId, setUndoId] = useState<string>();
  const [restored, setRestored] = useState<{ send: string; error?: string }>();
  const outboxOwner = JSON.stringify([who?.principal?.workspace?.id ?? DEFAULT_WORKSPACE, me]);
  const savedReceipts = useMemo(() => pendingSends(localStorage, outboxOwner), [outboxOwner]);
  useEffect(() => { setPending(savedReceipts.read()); setUndoId(undefined); }, [savedReceipts]);
  const openingDraft = useRef(0);
  const composer = useRef<ComposerHandle>(null);
  const [notice, setNotice] = useState("");
  const [folderVersion, setFolderVersion] = useState(0);
  const [threadVersion, setThreadVersion] = useState(0);
  // E3: the dialog that adds a mailbox one already has, or reconnects one that waits to be.
  const [settingsDialog, setSettingsDialog] = useState<{ type: "undo" | "import" | "vacation" | "signature" | "blocked" | "access" | "aliases"; mailbox: string }>();
  const settingsWereOpen = useRef(false);
  const readerZone = useReaderZone();
  const [adding, setAdding] = useState<{ reconnect?: Mailbox }>();
  const composeBlank = new URLSearchParams(splitRouteQuery(route)[1]).get("compose") === "1";
  const composeTo = useMemo(() => new URLSearchParams(splitRouteQuery(route)[1]).get("composeTo")?.trim() || undefined, [route]);
  const connectSaid = new URLSearchParams(splitRouteQuery(route)[1]).get("connect");
  const answers = useRef(mailboxAnswers()).current;
  const drafts = useMemo(() => draftsOf(sessionStorage, me), [me]);
  // E2: the folders' and labels' counts, and the label dialog (made new, or one renamed).
  const [folders, setFolders] = useState<MailFolderList & { mailbox: string }>();
  const [naming, setNaming] = useState<{ label?: MailLabel; then?: (label: MailLabel) => void }>();

  const loadMailboxes = useCallback(() => {
    setProblem("");
    void Promise.all([mailApi.status(), mailApi.mailboxes()]).then(([state, found]) => { setStatus(state); setMailboxes(found); }, (failure) => setProblem(errorText(failure)));
  }, []);
  useEffect(loadMailboxes, [loadMailboxes]);

  // The mailbox in use: the one the address names, else the last one used, else the first. One the person may not
  // use is still asked for, so that the server's refusal is what they see (MAT-02).
  const remembered = typeof localStorage === "undefined" ? undefined : localStorage.getItem(`${LAST_MAILBOX}.${me}`) ?? undefined;
  const unified = place.mailbox === ALL_INBOXES;
  const address = place.mailbox || (mailboxes?.some((mailbox) => mailbox.address === remembered) ? remembered : mailboxes?.[0]?.address);
  const current = unified ? undefined : mailboxes?.find((mailbox) => mailbox.address === address);
  const returnedImport = ["ready", "denied", "failed"].includes(new URLSearchParams(splitRouteQuery(route)[1]).get("import") ?? "");
  useEffect(() => {
    if (returnedImport && current?.address) setSettingsDialog({ type: "import", mailbox: current.address });
  }, [returnedImport, current?.address]);
  const draftMailbox = draft && mailboxes?.find((entry) => entry.address === draft.from);
  const query = useMemo(() => place.view === "search" ? parseSearch(place.query, readerZone) : place.view === "label" ? { label: place.label } : { folder: place.view as MailFolder }, [place.view, place.query, place.label, readerZone]);
  // Drafts queued in the Undo Send window leave Drafts immediately until cancelled or refused.
  const heldDraftIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of pending) {
      if (entry.mailbox !== address) continue;
      const id = entry.draftId ?? entry.draft?.id;
      if (id) ids.add(id);
    }
    return ids;
  }, [pending, address]);

  useEffect(() => {
    // The native modal makes the settings button inert until React removes the dialog.
    if (settingsWereOpen.current && !settingsDialog) document.querySelector<HTMLButtonElement>(".ml-settings .popover-trigger")?.focus();
    settingsWereOpen.current = Boolean(settingsDialog);
  }, [settingsDialog]);
  useEffect(() => () => { openingDraft.current++; }, [address]);
  useEffect(() => {
    if (!place.mailbox && address && mailboxes) {
      const file = takeFileDraft("/mail");
      if (file && current?.rights.sendAs) void composeRef.current({ subject: file.name, cards: [driveCard(file)] });
      else if (file) setNotice(t("mail.web.readOnly"));
      const rawQuery = file ? "" : splitRouteQuery(route)[1];
      const suffix = rawQuery ? `?${rawQuery}` : "";
      location.replace(`${routeOf({ ...place, mailbox: address })}${suffix}`);
    }
  }, [place.mailbox, address, mailboxes, route]);
  useEffect(() => {
    if (!address) return;
    answers.switchTo(address);
    if (current) localStorage.setItem(`${LAST_MAILBOX}.${me}`, address);
    setList(undefined);
    setThread(undefined);
    setAnchorResolution(undefined);
    setPosition(0);
  }, [address]);
  useEffect(() => { setTyped(place.view === "search" ? place.query : ""); }, [address, place.view, place.query]);
  useEffect(() => { setPosition(0); }, [place.view, place.query, place.label]);

  const loadList = useCallback(() => {
    if (!address || !mailboxes) return;
    setListProblem("");
    if (address === ALL_INBOXES) {
      const readable = mailboxes.filter((mailbox) => mailbox.rights.read && mailbox.state !== "reconnect");
      if (!readable.length) { setList({ mailbox: ALL_INBOXES, query, messages: [], total: 0, position }); return; }
      void answers.ask("list", ALL_INBOXES, async () => {
        const pages = await Promise.all(readable.map((mailbox) =>
          mailApi.search(mailbox.address, { folder: "inbox" }, 0).then((page) => page.messages.map((message): ListedMessage => ({ ...message, mailbox: mailbox.address })), () => [] as ListedMessage[])));
        const merged = pages.flat().sort((left, right) => right.receivedAt - left.receivedAt);
        return { mailbox: ALL_INBOXES, messages: merged.slice(position, position + PAGE_SIZE), total: merged.length, position };
      }).then((answer) => { if (answer) setList({ ...answer.value, query, position }); }, (failure) => { setList(undefined); setListProblem(errorText(failure)); });
      return;
    }
    // A mailbox waiting to be reconnected says so once, above the list, rather than failing each call.
    if (mailboxes.find((mailbox) => mailbox.address === address)?.state === "reconnect") { setList({ mailbox: address, query, messages: [], total: 0, position }); return; }
    void answers.ask("list", address, () => mailApi.search(address, query, position)).then((answer) => { if (answer) setList({ ...answer.value, query, position }); }, (failure) => { setList(undefined); setListProblem(errorText(failure)); });
  }, [address, mailboxes, query, position]);
  // Returning from a conversation reads the current folder even when its live update was missed.
  useEffect(() => { if (!place.message) loadList(); }, [loadList, place.message, folderVersion]);

  // E2: each folder's and label's counts, where the provider counts; kept to the mailbox that asked.
  const loadFolders = useCallback(() => {
    const mailbox = mailboxes?.find((entry) => entry.address === address);
    const counts = mailbox?.abilities?.some((entry) => (entry.ability === "counts" || entry.ability === "labels") && entry.available);
    if (!mailbox || !counts || mailbox.state === "reconnect") { setFolders(undefined); return; }
    void answers.ask("folders", mailbox.address, () => mailApi.folders(mailbox.address)).then((answer) => { if (answer) setFolders({ ...answer.value, mailbox: mailbox.address }); }, () => setFolders(undefined));
  }, [address, mailboxes]);
  useEffect(loadFolders, [loadFolders, folderVersion]);

  // E2: the mailbox in use is kept watched for new mail while the page is open, and what the live channel tells of
  // it is read again: new mail, and changes made elsewhere, in another tab or by a program.
  useEffect(() => {
    if (!address || !current || current.state === "reconnect" || !current.rights.read) return;
    const keep = () => void mailApi.watch(address).catch(() => undefined);
    keep();
    const timer = window.setInterval(keep, WATCH_AGAIN_MS);
    return () => window.clearInterval(timer);
  }, [address, current?.state, current?.rights.read]);
  const list = listAnswer && listAnswer.mailbox === address && listAnswer.query === query && listAnswer.position === position ? listAnswer : undefined;
  const hasListedCards = list?.messages.some(message => message.cards?.length);
  useLiveEvents(hasListedCards ? ["authorization.access.*", "authorization.protection.*", "files.file.changed", "files.file.deleted"] : [], event => {
    if (event.type.startsWith("authorization.") || list?.messages.some(message => message.cards?.some(card => card.file === event.subject))) {
      setFolderVersion(version => version + 1);
    }
  });
  const reread = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reread.current), [address]);
  useLiveEvents(LIVE_TYPES, (event) => {
    if (event.subject !== address) return;
    window.clearTimeout(reread.current);
    reread.current = window.setTimeout(() => {
      // The reader can switch folders while this mailbox's notifications are being grouped.
      setFolderVersion(version => version + 1);
      const visible = placeOf(location.hash);
      if (/\.arrived$/.test(event.type) && visible.mailbox === address && visible.view === "inbox" && !visible.message) setNotice(t("mail.web.newMail"));
    }, 300);
  }, () => setFolderVersion(version => version + 1));

  useEffect(() => {
    if (!address || !place.message || !mailboxes) { setThread(undefined); return; }
    setListProblem("");
    void answers.ask("thread", address, () => mailApi.thread(address, place.message!)).then((answer) => {
      if (!answer) return;
      setThread(answer.value);
    }, (failure) => setListProblem(errorText(failure)));
  }, [address, place.message, mailboxes, threadVersion]);

  // Only the conversation the provider returned for this route may describe what is open.
  // Its body and attachments stay in Mail until a reader invokes the authorized thread query.
  const organization = who?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const anchorRequestKey = useMemo(() => {
    if (!place.anchor && !place.anchorPassageId) return "";
    return JSON.stringify([address ?? "", place.message ?? "", place.anchor ?? null, place.anchorRevision ?? "", place.anchorPassageId ?? ""]);
  }, [address, place.message, place.anchor, place.anchorRevision, place.anchorPassageId]);
  useEffect(() => {
    if (!anchorRequestKey || !place.message || !mailboxes) {
      setAnchorResolution(undefined);
      return;
    }
    setAnchorResolution((prev) => (
      prev?.result
      && (prev.result.status === "exact" || prev.result.status === "moved")
      && prev.result.resolvedAnchor?.kind === "mailPart"
      && prev.result.resolvedAnchor.mailboxId === address
      && prev.result.resolvedAnchor.messageId === place.message
        ? prev
        : undefined
    ));
    let active = true;
    void resolveMailPartTarget({
      anchor: place.anchor,
      revision: place.anchorRevision,
      passageId: place.anchorPassageId,
      fallbackMailbox: address,
      workspace: organization,
    }).then((result) => {
      if (active) setAnchorResolution({ key: anchorRequestKey, result });
    }, () => {
      if (active) setAnchorResolution({ key: anchorRequestKey, result: undefined });
    });
    return () => { active = false; };
  }, [anchorRequestKey, place.message, mailboxes, place.anchor, place.anchorRevision, place.anchorPassageId, address, organization]);

  const activeAnchorResolution = place.message && anchorRequestKey && anchorResolution?.key === anchorRequestKey ? anchorResolution.result : undefined;
  const anchorBanner: AnchorBanner | undefined = useMemo(() => {
    if (!activeAnchorResolution) return undefined;
    if (activeAnchorResolution.status === "moved") {
      return { kind: "moved", text: t("mail.anchor.moved") };
    }
    if (activeAnchorResolution.status === "unavailable") {
      const reason = activeAnchorResolution.reason ?? "not_found";
      const messageId = reason === "deleted"
        ? "mail.anchor.unavailable.deleted"
        : reason === "unreadable"
          ? "mail.anchor.unavailable.unreadable"
          : reason === "version_not_retained"
            ? "mail.anchor.unavailable.versionNotRetained"
            : "mail.anchor.unavailable.notFound";
      return { kind: "unavailable", reason, text: t(messageId) };
    }
    return undefined;
  }, [activeAnchorResolution, t]);
  const anchorHighlight: MailAnchorHighlight | undefined = useMemo(() => {
    if (!activeAnchorResolution) return undefined;
    if ((activeAnchorResolution.status !== "exact" && activeAnchorResolution.status !== "moved") || activeAnchorResolution.resolvedAnchor?.kind !== "mailPart") {
      return undefined;
    }
    return {
      messageId: activeAnchorResolution.resolvedAnchor.messageId,
      mimePart: activeAnchorResolution.resolvedAnchor.mimePart,
      startOffset: activeAnchorResolution.resolvedAnchor.startOffset,
      quote: activeAnchorResolution.resolvedAnchor.quote ?? place.anchor?.quote,
      status: activeAnchorResolution.status,
    };
  }, [activeAnchorResolution, place.anchor?.quote]);
  const sameVerifiedAnchorMessage = Boolean(
    anchorResolution?.result
    && (anchorResolution.result.status === "exact" || anchorResolution.result.status === "moved")
    && anchorResolution.result.resolvedAnchor?.kind === "mailPart"
    && anchorResolution.result.resolvedAnchor.mailboxId === address
    && anchorResolution.result.resolvedAnchor.messageId === place.message,
  );
  const anchorPending = Boolean(anchorRequestKey) && anchorResolution?.key !== anchorRequestKey;
  const anchorBlocksMessage = (anchorPending && !sameVerifiedAnchorMessage) || (
    activeAnchorResolution?.status === "unavailable"
    && (activeAnchorResolution.reason === "deleted" || activeAnchorResolution.reason === "unreadable")
  );
  const visibleThread = !listProblem && !anchorBlocksMessage && current?.rights.read && thread?.mailbox === address &&
    thread?.messages.some(message => message.id === place.message) ? thread : undefined;
  const markedThreads = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!visibleThread || !address || (current?.kind === "delegated" && isSelfHostedProvider(current.provider))) return;
    const unread = visibleThread.messages
      .filter((message) => message.unread && !markedThreads.current.has(`${address}:${message.id}`))
      .map((message) => message.id);
    if (!unread.length) return;
    for (const id of unread) markedThreads.current.add(`${address}:${id}`);
    void mailApi.mark(address, unread, true).then(() => {
      setList((shown) => shown && { ...shown, messages: shown.messages.map((message) => unread.includes(message.id) ? { ...message, unread: false } : message) });
    }, () => {
      for (const id of unread) markedThreads.current.delete(`${address}:${id}`);
    });
  }, [visibleThread, address, current?.kind, current?.provider]);
  const selectedMessage = visibleThread && !draft ? place.message : undefined;
  const canDraftReply = current?.rights.sendAs === true && current.abilities?.some(ability => ability.ability === "drafts" && ability.available) === true;
  const readableMailbox = current?.rights.read && !listProblem && !draft;
  useEffect(() => {
    if (!address || !selectedMessage) {
      // The general shell otherwise includes the whole route, including the user's mailbox or search terms.
      return provideSurface(() => ({ moduleId: "mail", surfaceId: readableMailbox ? "mail:mailbox" : "mail", providerId: GENERAL_CONTEXT, resources: [] }), "editor");
    }
    const resource = { workspace: organization, type: MAILBOX_RESOURCE, id: address };
    return provideSurface(() => ({
      moduleId: "mail", surfaceId: "mail:conversation", providerId: providerId("mail", "thread"), resources: [resource], viewState: { canDraftReply },
      contentRefs: [{ resource, ...capability("mail.thread.get", { mailbox: address, message: selectedMessage }, "the open email conversation") }],
    }), "editor");
  }, [organization, address, selectedMessage, canDraftReply, readableMailbox]);

  /** Switching mailboxes keeps what was being written as that mailbox's draft, and opens the other's inbox. */
  const added = (address: string) => { setAdding(undefined); loadMailboxes(); go({ mailbox: address, view: "inbox", query: "" }); };
  const removeCurrent = () => {
    if (!current || !window.confirm(t("mail.web.removeConfirm", { address: current.address }))) return;
    const removed = current.address;
    void mailApi.removeAccount(removed).then(() => {
      if (localStorage.getItem(`${LAST_MAILBOX}.${me}`) === removed) localStorage.removeItem(`${LAST_MAILBOX}.${me}`);
      const remaining = (mailboxes ?? []).filter((mailbox) => mailbox.address !== removed);
      setMailboxes(remaining);
      loadMailboxes();
      location.hash = remaining[0] ? routeOf({ mailbox: remaining[0].address, view: "inbox", query: "" }) : "#/mail";
    }, (failure) => setNotice(errorText(failure)));
  };
  const syncCurrent = () => {
    if (!current || isSelfHostedProvider(current.provider) || syncing) return;
    setSyncing(true);
    setNotice("");
    void mailApi.syncExternal(current.address).then((result) => {
      setNotice(t("mail.web.syncedNotice", { count: result.inboxTotal, unread: result.inboxUnread }));
      loadMailboxes();
      setFolderVersion((version) => version + 1);
    }, (failure) => setNotice(errorText(failure))).finally(() => setSyncing(false));
  };
  const canAdd = Boolean(status?.connect?.some((option) => option.available));
  const hasConnectOptions = Boolean(status?.connect?.length);
  useEffect(() => {
    const [path, search] = splitRouteQuery(route);
    if (!canAdd || new URLSearchParams(search).get("setup") !== "1") return;
    setAdding({});
    window.history.replaceState(null, "", "#" + path);
  }, [route, canAdd]);
  const chooseUnified = async () => {
    const request = ++openingDraft.current;
    if (composer.current && !await composer.current.saveAndClose()) return;
    if (request !== openingDraft.current) return;
    setOptions(false);
    setSettingsDialog(undefined);
    go({ mailbox: ALL_INBOXES, view: "inbox", query: "" });
  };
  const choose = async (mailbox: Mailbox) => {
    const request = ++openingDraft.current;
    if (composer.current && !await composer.current.saveAndClose()) return;
    if (request !== openingDraft.current) return;
    setOptions(false);
    setSettingsDialog(undefined);
    go({ mailbox: mailbox.address, view: "inbox", query: "" });
  };
  const compose = async (next?: Partial<Draft>) => {
    if (!current) return;
    const request = ++openingDraft.current;
    const kept = next || draft?.from === current.address ? undefined : drafts.get(current.address);
    if (composer.current && !await composer.current.saveAndClose()) return;
    if (request !== openingDraft.current) return;
    if (kept) {
      try {
        // Another tab may have sent or discarded this provider draft since we closed it.
        const saved = kept.id ? (await mailApi.draft(kept.from, kept.id)).draft : undefined;
        // Older session caches dropped all files on a quota error. Restore confirmed files from the mailbox.
        if (request === openingDraft.current) setDraft(saved && kept.synced !== false ? { ...kept, ...(saved.html ? { html: saved.html } : {}), attachments: saved.attachments } : kept);
        return;
      } catch (failure) {
        if (request !== openingDraft.current) return;
        if (!(failure instanceof CapabilityRefusal && failure.code === "not_found")) {
          setNotice(errorText(failure));
          return;
        }
        drafts.remove(kept.from);
      }
    }
    const fresh: Draft = { send: newSend(), mode: "new", from: current.address, to: "", cc: "", bcc: "", subject: "", text: "", attachments: [], ...next };
    if (current.personalSettings) {
      try {
        const signature = await mailApi.signature(current.address);
        if (signature.text) fresh.text = fresh.text ? `${fresh.text}\n\n${signature.text}` : "\n\n" + signature.text;
      } catch (failure) {
        if (request === openingDraft.current) setNotice(t("mail.signature.missing", { reason: errorText(failure) }));
      }
    }
    if (request === openingDraft.current) setDraft(fresh);
  };
  const composeRef = useRef(compose);
  composeRef.current = compose;
  useEffect(() => {
    if ((!composeTo && !composeBlank) || !current || !current.rights.sendAs) return;
    void composeRef.current(composeTo ? { to: composeTo } : undefined);
    if (typeof window !== "undefined") {
      const [hashPath, hashSearch] = splitRouteQuery(window.location.hash);
      if (hashSearch) {
        const params = new URLSearchParams(hashSearch);
        if (params.has("composeTo") || params.has("compose")) {
          params.delete("compose");
          params.delete("composeTo");
          const remaining = params.toString();
          window.history.replaceState(null, "", remaining ? `${hashPath}?${remaining}` : hashPath);
          window.dispatchEvent(new Event("hashchange"));
        }
      }
    }
  }, [composeTo, composeBlank, current?.address, current?.rights.sendAs]);
  const reply = (message: MailMessage, all: boolean, initialText?: string, destination?: string) => {
    if (!current) return;
    const self = current.address;
    const mine = message.from === self;
    const to = destination ? [destination] : mine ? message.to : message.replyTo.length ? message.replyTo : [message.from];
    const cc = all ? [...new Set([...(mine ? [] : [...(message.groupAddresses?.length ? [message.from] : []), ...message.to]), ...message.cc])].filter(entry => entry !== self && !to.includes(entry)) : [];
    compose({
      ...(message.replyFrom && !message.groupAddresses?.includes(to[0]) && { groupFrom: message.replyFrom }),
      mode: all ? "replyAll" : "reply", message: message.id, to: to.join(", "), cc: cc.join(", "),
      subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`,
      ...(initialText !== undefined ? { text: initialText } : {}),
    });
  };
  const forward = (message: MailMessage) => compose({ mode: "forward", message: message.id, subject: /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}` });
  // E4: Gmail's Forward as attachment: a new message with this one attached whole, as an .eml (MAIL-040).
  const forwardAttached = (message: MailMessage) => compose({ mode: "new", subject: /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`, messages: [{ id: message.id, subject: message.subject }] });
  const downloadMessage = (message: MailMessage) => {
    if (!address) return;
    void mailApi.original(address, message.id).then((file) => download(blobOf(file.content, file.type), file.name), (failure) => setNotice(errorText(failure)));
  };
  const search = (next: SearchQuery) => {
    setOptions(false);
    if (!address) return;
    const text = searchText(next, readerZone);
    setTyped(text);
    go(asksSomething(next) ? { mailbox: address, view: "search", query: text } : { mailbox: address, view: next.folder ?? "inbox", query: "" });
  };
  const downloadFile = (message: MailMessage, file: MailMessage["attachments"][number]) => {
    if (!address) return;
    void mailApi.attachment(address, message.id, file).then((answer) => download(blobOf(answer.content, answer.type), answer.name), (failure) => setNotice(errorText(failure)));
  };
  const starAction = (owner: Mailbox | undefined): ChangeStar | undefined => {
    if (!owner?.abilities?.some(entry => entry.ability === "stars" && entry.available) || !rowActions(owner, place.view, false).length) return;
    return async message => {
      const starred = !message.starred;
      try {
        await mailApi.star(owner.address, message.id, starred);
        if (answers.mailbox !== address) return;
        setList(shown => shown?.mailbox === address && shown ? { ...shown, messages: shown.messages.map(item =>
          (item.mailbox ?? shown.mailbox) === owner.address && item.id === message.id ? { ...item, starred } : item) } : shown);
        setThread(shown => shown?.mailbox === owner.address ? { ...shown, messages: shown.messages.map(item =>
          item.id === message.id ? { ...item, starred } : item) } : shown);
      } catch (error) { if (answers.mailbox === address) setNotice(errorText(error)); }
    };
  };
  const changeStar = starAction(current);
  const markUnread = () => {
    if (!address || !thread) return;
    void mailApi.mark(address, [thread.messages[thread.messages.length - 1].id], false).then(() => go({ ...place, mailbox: address, message: undefined }), (failure) => setNotice(errorText(failure)));
  };

  const blockSender = (sender: string) => {
    if (!address) return;
    void mailApi.blockSender(sender, "spam", address).then(() => {
      setNotice(t("mail.blocked.added", { sender }));
      setFolderVersion(version => version + 1);
      go({ ...place, mailbox: address, message: undefined });
    }, failure => setNotice(errorText(failure)));
  };

  // E2: Archive, Delete and Move to Inbox for the conversation open, and its labels.
  const move = (to: MailMove) => {
    if (!address || !thread) return;
    const source = location.hash;
    void mailApi.move(address, thread.messages.map((message) => message.id), to).then(() => {
      if (answers.mailbox !== address) return;
      setNotice(t(`mail.web.moved.${to}`));
      setFolderVersion(version => version + 1);
      if (location.hash === source) go({ ...place, mailbox: address, message: undefined });
    }, (failure) => { if (location.hash === source) setNotice(errorText(failure)); });
  };
  const labelThread = (label: string, on: boolean) => {
    if (!address || !thread) return;
    void mailApi.label(address, thread.messages.map((message) => message.id), on ? { add: [label] } : { remove: [label] })
      .then(() => { setThreadVersion((version) => version + 1); loadFolders(); }, (failure) => setNotice(errorText(failure)));
  };
  const deleteLabel = (label: MailLabel) => {
    if (!address || !window.confirm(t("mail.label.deleteConfirm", { name: label.name }))) return;
    void mailApi.deleteLabel(address, label.id).then(() => {
      loadFolders();
      if (place.view === "label" && place.label === label.id) go({ mailbox: address, view: "inbox", query: "" });
    }, (failure) => setNotice(errorText(failure)));
  };
  /** A draft in the Drafts opened again in the composer, as Gmail opens one, from the mailbox it is in. */
  const openDraft = async (id: string) => {
    if (!current) return;
    const request = ++openingDraft.current;
    if (draft?.from === current.address && draft.id === id) return;
    if (composer.current && !await composer.current.saveAndClose()) return;
    if (request !== openingDraft.current) return;
    void mailApi.draft(current.address, id).then(({ draft: kept }) => {
      if (request !== openingDraft.current) return;
      const local = drafts.get(current.address);
      const cached = local?.id === kept.id ? local : undefined;
      setDraft({
        groupFrom: kept.groupFrom ?? cached?.groupFrom, send: cached?.send ?? newSend(), mode: "draft", id: kept.id, from: current.address, to: kept.to.join(", "), cc: kept.cc.join(", "), bcc: kept.bcc.join(", "), subject: kept.subject,
        ...reopenDraftBody(kept.text, window.location.origin, cached, kept.html), inReplyTo: kept.inReplyTo,
        attachments: kept.attachments.map((file) => ({ name: file.name, type: file.type, size: file.size, blobId: file.blobId })),
      });
    }, (failure) => { if (request === openingDraft.current) setNotice(errorText(failure)); });
  };
  const keepsDrafts = Boolean(current?.abilities?.some((entry) => entry.ability === "drafts" && entry.available));
  // The counts shown are the mailbox in use's only.
  const counted = folders && folders.mailbox === address ? folders : undefined;
  const count = (folder: MailFolder) => counted?.folders.find((entry) => entry.folder === folder);

  const loading = !problem && (!status || !mailboxes);
  const hasDrawer = Boolean(!problem && !loading && (mailboxes?.length || place.mailbox || meet));
  const expanded = meet ? meetExpanded : drawer;
  const mailSurface = {
    mode: "workspace" as const,
    app,
    title: appName(app, locale),
    barLeading: (hasDrawer || loading) && <button type="button" disabled={!hasDrawer} className="ph-icon-button" aria-label={t("mail.web.mainMenu")} title={t("mail.web.mainMenu")} aria-expanded={expanded} onClick={toggleMenu}><Menu size={24}/></button>,
    barSearch: <div className="ml-search-place" ref={searchPlace} onKeyDown={(event) => {
      if (options && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeOptions();
      }
    }}>
      <form className="ml-search" role="search" onSubmit={(event) => { event.preventDefault(); search(parseSearch(typed, readerZone)); }}>
        <button type="submit" className="ml-round" aria-label={t("mail.web.search")} title={t("mail.web.search")} disabled={!current}><Search size={24}/></button>
        <input type="search" value={typed} disabled={!current} placeholder={t("mail.web.searchMail")} aria-label={t("mail.web.searchMail")} onChange={(event) => setTyped(event.target.value)}/>
        {typed && <button type="button" className="ml-round" aria-label={t("mail.web.clearSearch")} title={t("mail.web.clearSearch")} onClick={() => { setTyped(""); if (address) go({ mailbox: address, view: "inbox", query: "" }); }}><X size={24}/></button>}
        <button type="button" className="ml-round" ref={optionsButton} aria-haspopup="dialog" aria-label={t("mail.web.searchOptions")} title={t("mail.web.searchOptions")} aria-expanded={options} disabled={!current} onClick={() => setOptions(!options)}><SlidersHorizontal size={24}/></button>
      </form>
      {options && current && <SearchOptions key={typed} mailbox={current} query={parseSearch(typed, readerZone)} onSearch={search} onClose={closeOptions}/>}
    </div>,
    barActions: <>
      {current && <button type="button" className="ml-round ml-ai-toggle" aria-label={t("mail.ai.panel.open")} title={t("mail.ai.panel.open")}
        aria-pressed={aiPanel} onClick={() => setAiPanel((open) => !open)}>
        <AgentEntryMark size={20}/><span>{t("mail.ai.panel.title")}</span>
      </button>}
      {current && <Popover className="ml-settings" icon={<Settings size={24}/>} label={t("mail.web.settings")}>
        <button type="button" onClick={() => setSettingsDialog({ type: "undo", mailbox: current.address })}><Undo2 size={18}/>{t("mail.undo.title")}</button>
        {current.personalSettings && <>
          <button type="button" onClick={() => setSettingsDialog({ type: "signature", mailbox: current.address })}><Pencil size={18}/>{t("mail.signature.title")}</button>
          <button type="button" onClick={() => setSettingsDialog({ type: "vacation", mailbox: current.address })}><Reply size={18}/>{t("mail.vacation.title")}</button>
          <button type="button" onClick={() => setSettingsDialog({ type: "import", mailbox: current.address })}><MoveToInbox size={18}/>{t("mail.import.personalTitle")}</button>
        </>}
        <button type="button" onClick={() => setSettingsDialog({ type: "blocked", mailbox: current.address })}><UserMinus size={18}/>{t("mail.blocked.title")}</button>
        {isSelfHostedProvider(current.provider) && <>
          <button type="button" onClick={() => setSettingsDialog({ type: "access", mailbox: current.address })}><Globe size={18}/>{t("mail.access.title")}</button>
          <button type="button" onClick={() => setSettingsDialog({ type: "aliases", mailbox: current.address })}><AtSign size={18}/>{t("mail.aliases.title")}</button>
        </>}
      </Popover>}
    </>,
    barAfterLauncher: mailboxes && <MailboxMenu mailboxes={mailboxes} current={current} unified={unified} onChoose={choose} onChooseUnified={chooseUnified} onAdd={hasConnectOptions ? () => setAdding({}) : undefined}/>,
    accountOrganization: false,
  };
  const mailChrome = {
    barClassName: "ph-bar ml-bar",
    barStartClassName: "ph-bar-start",
    barEndClassName: "ph-bar-end",
    logoClassName: "ph-logo",
    logoHref: "#/mail",
    logoLabel: appName(app, locale),
    logoText: appName(app, locale),
    appPanels: "before" as const,
  };

  const [previewFile, setPreviewFile] = useState<AttachmentTarget>();
  const [selectedRows, setSelectedRows] = useState<string[]>([]);
  const [acting, setActing] = useState(false);
  useEffect(() => { setSelectedRows([]); setPreviewFile(undefined); }, [address, organization, me, place.message, query, position]);
  const listScope = JSON.stringify([organization, me, address, route, position]);
  const activeScope = useRef(listScope);
  activeScope.current = listScope;
  if (problem) return <PageSurface {...mailSurface} className="ml-page" chrome={mailChrome}><p className="ml-empty" role="alert">{problem}</p></PageSurface>;
  // Preserve the rail and header geometry while the mailbox list is in flight on return from Chat.
  const pageClass = `ml-page ${inline ? "ml-inline" : ""} ${expanded ? "" : "folded"}`;
  const chrome = { ...mailChrome, bodyClassName: "ml-main-row" };
  const sidebar = { inline, expanded, meet, schedule, select: setMeet, act: meeting.act };
  if (!status || !mailboxes) return <PageSurface {...mailSurface} className={pageClass} chrome={chrome}
    sidebar={<MailSidebar {...sidebar} inbox="#/mail"><div className="ml-nav" aria-hidden/></MailSidebar>}>
    <div className="ml-panel"><LoadingBar placement="list" label={t("mail.web.loading")}/></div>
  </PageSurface>;
  const closeSettings = () => setSettingsDialog(undefined);
  const dialog = settingsDialog && current?.address === settingsDialog.mailbox
    ? <Suspense fallback={<LoadingBar placement="dialog"/>}>{settingsDialog.type === "vacation"
      ? <VacationDialog key={current.address} mailbox={current.address} zone={readerZone} onClose={closeSettings}/>
      : settingsDialog.type === "undo" ? <UndoPreferenceDialog workspace={organization} member={me} onClose={closeSettings}/>
      : settingsDialog.type === "signature" ? <SignatureDialog key={current.address} mailbox={current.address} onClose={closeSettings}/>
      : settingsDialog.type === "blocked" ? <BlockedSendersDialog key={current.address} mailbox={current.address} onClose={closeSettings} onChanged={() => setFolderVersion(version => version + 1)}/>
      : settingsDialog.type === "access" ? <ClientAccessDialog key={current.address} mailbox={current.address} onClose={closeSettings}/>
      : settingsDialog.type === "aliases" ? <AliasesDialog key={current.address} mailbox={current.address} onClose={closeSettings}/>
      : <PersonalImportDialog key={current.address} mailbox={current.address} onClose={closeSettings}/>}</Suspense>
    : adding && <AddMailbox options={status.connect ?? []} mailboxes={mailboxes} reconnect={adding.reconnect} onClose={() => setAdding(undefined)} onAdded={added}/>;
  const said = connectSaid && <p className="ml-problem" role="alert">{t(`mail.web.connect.${["denied", "unknown", "expired"].includes(connectSaid) ? connectSaid : "failed"}`)}</p>;
  if (!mailboxes.length && !place.mailbox && !meet) {
    const off = status.mode === "off" && !canAdd;
    return <PageSurface {...mailSurface} className={pageClass} chrome={chrome}
      sidebar={inline && <MailSidebar {...sidebar} inbox="#/mail">{null}</MailSidebar>}
      overlays={<>{dialog}{meeting.action && <MeetDialog action={meeting.action} invite={meeting.invite} close={() => meeting.act()}/>}</>}>
      {said}<section className="ml-empty ml-setup" aria-label={t("mail.web.notReady")}>
      <Mail size={48} aria-hidden/>
      <h1>{t(off ? "mail.web.notSetUp" : "mail.web.noMailbox")}</h1>
      <p>{t(off ? (status.selfHosted ? "mail.web.serverMissing" : "mail.web.hostingUnavailable")
        : (canAdd ? "mail.web.noMailboxConnect" : "mail.web.noMailboxHint"))}</p>
      {hasConnectOptions && <button type="button" className="ml-filled" onClick={() => setAdding({})}>{t("mail.web.addMailbox")}</button>}
    </section></PageSurface>;
  }

  const rawListed = list?.messages ?? [];
  const listed = place.view === "drafts" && heldDraftIds.size
    ? rawListed.filter((message) => !heldDraftIds.has(message.id))
    : rawListed;
  const ownerOf = (message: ListedMessage) => mailboxes?.find(box => box.address === (message.mailbox ?? address));
  const keyOf = (message: ListedMessage) => JSON.stringify([message.mailbox ?? address, message.id]);
  const actionable = listed.filter(message => rowActions(ownerOf(message), place.view, message.unread).length);
  const selected = actionable.filter(message => selectedRows.includes(keyOf(message)));
  const allSelected = Boolean(actionable.length && selected.length === actionable.length);
  const hasUnread = selected.some(message => message.unread);
  const batch = selected.length ? rowActions(ownerOf(selected[0]), place.view, hasUnread).filter(action =>
    selected.every(message => rowActions(ownerOf(message), place.view, hasUnread).includes(action))) : [];
  async function actOnRows(items: ListedMessage[], action: ListAction) {
    if (acting) return;
    const groups = new Map<string, string[]>();
    for (const message of items) {
      const box = ownerOf(message);
      if (box) groups.set(box.address, [...(groups.get(box.address) ?? []), message.id]);
    }
    setActing(true);
    const completed = new Set<string>();
    try {
      for (const [owner, ids] of groups) {
        if (action === "read" || action === "unread") await mailApi.mark(owner, ids, action === "read");
        else await mailApi.move(owner, ids, action);
        for (const id of ids) completed.add(JSON.stringify([owner, id]));
      }
    } catch (failure) {
      if (activeScope.current === listScope) setNotice(errorText(failure));
    } finally {
      setActing(false);
      if (activeScope.current === listScope) {
        setSelectedRows(keys => keys.filter(key => !completed.has(key)));
        setFolderVersion(version => version + 1);
      }
    }
  }

  const total = Math.max(0, (list?.total ?? 0) - (rawListed.length - listed.length));
  const back = routeOf({ ...place, mailbox: address, message: undefined });
  const range = total ? t("mail.web.range", { first: position + 1, last: Math.min(position + PAGE_SIZE, total), total }) : "";
  return <PageSurface
    {...mailSurface}
    className={pageClass}
    chrome={chrome}
    aside={aiPanel && address ? <MailAiPanel mailbox={address} messageId={selectedMessage} subject={visibleThread?.subject} assistant={status?.assistant} onClose={() => setAiPanel(false)}/> : undefined}
    sidebarAction={headerAction ? (
      <IconButton
        icon={Pencil}
        size="sm"
        label={t("mail.web.compose")}
        title={current?.rights.sendAs ? t("mail.web.compose") : t("mail.web.readOnly")}
        disabled={!current?.rights.sendAs}
        onClick={() => compose()}
      />
    ) : undefined}
    sidebar={<MailSidebar {...sidebar} unread={count("inbox")?.unread} inbox={routeOf({ mailbox: address, view: "inbox", query: "" })}>
      <nav className="ml-nav" aria-label={t("mail.web.folders")}>
        {!headerAction && (
          <button type="button" className="ml-compose" disabled={!current?.rights.sendAs} title={current?.rights.sendAs ? undefined : t("mail.web.readOnly")} onClick={() => compose()}><Pencil size={24}/><span>{t("mail.web.compose")}</span></button>
        )}
        {NAVIGATION.map((folder) => {
          const chosen = place.view === folder;
          const Icon = folder === "inbox" ? Mail : folder === "sent" ? Send : folder === "drafts" ? FileText : folder === "spam" ? TriangleAlert : folder === "trash" ? Trash2 : Mail;
          // As Gmail: the inbox shows its unread mail, the drafts how many there are, spam its count when non-empty.
          const numbers = count(folder);
          const shown = folder === "inbox" ? numbers?.unread
            : folder === "drafts" ? Math.max(0, (numbers?.total ?? 0) - heldDraftIds.size)
              : folder === "spam" ? numbers?.total : undefined;
          return <a key={folder} onClick={closePhoneDrawer} href={routeOf({ mailbox: address, view: folder, query: "" })} className={`${chosen ? "chosen" : ""} ${folder === "inbox" && shown ? "has-unread" : ""}`} aria-current={chosen ? "page" : undefined}>
            <Icon size={20} filled={chosen} aria-hidden="true"/><span>{t(`mail.folder.${folder}`)}</span>
            {shown ? <span className="ml-count" aria-label={t(folder === "inbox" ? "mail.web.unreadCount" : folder === "spam" ? "mail.web.spamCount" : "mail.web.draftCount", { count: shown })}>{shown}</span> : null}
          </a>;
        })}
        {current && (() => {
          const labelsWhy = current.abilities?.find((entry) => entry.ability === "labels" && !entry.available)?.reason;
          return <section className="ml-nav-labels" aria-label={t("mail.label.labels")}>
            <header><h2>{t("mail.label.labels")}</h2>
              <button type="button" className="ml-round small" disabled={Boolean(labelsWhy)} onClick={() => setNaming({})} aria-label={t("mail.label.createNew")} title={labelsWhy ?? t("mail.label.createNew")}><Plus size={16}/></button>
            </header>
            {counted?.labels.map((label) => {
              const chosen = place.view === "label" && place.label === label.id;
              return <div key={label.id} className={`ml-nav-label ${chosen ? "chosen" : ""}`}>
                <a onClick={closePhoneDrawer} href={routeOf({ mailbox: address, view: "label", query: "", label: label.id })} aria-current={chosen ? "page" : undefined} className={label.unread ? "has-unread" : ""}>
                  <Tag size={18} filled={chosen} aria-hidden="true"/><span>{label.name}</span>
                  {label.unread ? <span className="ml-count" aria-label={t("mail.web.unreadCount", { count: label.unread })}>{label.unread}</span> : null}
                </a>
                <button type="button" className="ml-round small" disabled={Boolean(labelsWhy)} onClick={() => setNaming({ label })} aria-label={t("mail.label.rename", { name: label.name })} title={t("mail.label.rename", { name: label.name })}><Pencil size={16}/></button>
                <button type="button" className="ml-round small" disabled={Boolean(labelsWhy)} onClick={() => deleteLabel(label)} aria-label={t("mail.label.delete", { name: label.name })} title={t("mail.label.delete", { name: label.name })}><X size={16}/></button>
              </div>;
            })}
            {labelsWhy && <p className="ml-why">{labelsWhy}</p>}
          </section>;
        })()}
        {current?.kind === "shared" && isSelfHostedProvider(current.provider) && <p className="ml-nav-note">{t(current.rights.sendAs ? "mail.web.sharedSend" : "mail.web.sharedRead")}</p>}
        {current && !isSelfHostedProvider(current.provider) && <div className="ml-nav-note">
          <p>{t("mail.web.connectedAt", { provider: t(`mail.provider.${current.provider}`) })}</p>
          <p className="ml-sync-meta">
            {current.sync?.lastSyncedAt
              ? t("mail.web.lastSyncedAt", { time: whenText(current.sync.lastSyncedAt, locale, readerZone) })
              : t("mail.web.notSyncedYet")}
          </p>
          <div className="ml-nav-actions">
            <button type="button" className="ml-text-button"
              disabled={syncing || current.state === "reconnect" || status.externalAccountsAllowed === false}
              title={status.externalAccountsAllowed === false ? t("mail.web.syncDisabledPolicy") : current.state === "reconnect" ? t("mail.web.reconnectNeeded") : undefined}
              onClick={syncCurrent}>
              {t(syncing ? "mail.web.syncing" : "mail.web.syncNow")}
            </button>
            <button type="button" className="ml-text-button" onClick={removeCurrent}>{t("mail.web.disconnectMailbox")}</button>
          </div>
        </div>}
      </nav>
    </MailSidebar>}
    overlays={<>
      {meeting.action && <MeetDialog action={meeting.action} invite={meeting.invite} close={() => meeting.act()}
        share={current?.rights.sendAs ? link => { setMeet(undefined); void compose({ subject: t("mail.meet.invite"), text: link }); } : undefined}/>}
      {previewFile && !place.message && (previewFile.mailbox === address || unified) && <AttachmentPreview target={previewFile} close={() => setPreviewFile(undefined)}/>}
      {pending.map(entry => {
        const { receipt, mailbox, draft: original } = entry;
        const remove = () => {
          savedReceipts.remove(receipt.send);
          setPending(current => current.filter(item => item.receipt.send !== receipt.send));
        };
        const dismiss = () => setUndoId(current => current === receipt.send ? undefined : current);
        const restore = (error?: string) => {
          if (!original) { if (error) setNotice(error); return; }
          const recovered = { ...original, send: newSend() };
          if (!drafts.get(original.from) && draft?.from !== original.from) drafts.put(recovered);
          if (!draft && original.from === address) {
            ++openingDraft.current;
            setRestored({ send: recovered.send, error });
            setDraft(recovered);
          } else if (error) setNotice(error);
        };
        return <UndoSend key={receipt.send} pending={entry} inMailbox={address === mailbox} visible={Boolean(original) && undoId === receipt.send && address === mailbox}
          dismiss={dismiss} problem={setNotice} restored={() => { dismiss(); remove(); restore(); setFolderVersion(value => value + 1); }}
          ended={(outcome, failure) => {
            remove(); dismiss();
            if (failure) restore(failure);
            if (mailbox !== address) return;
            const refused = outcome?.recipients.filter(recipient => recipient.state === "refused") ?? [];
            if (refused.length) {
              const addresses = refused.map(recipient => recipient.address).join(", ");
              if (outcome?.state === "refused") {
                const reasons = [...new Set(refused.map(recipient => recipient.reply?.trim()).filter((value): value is string => Boolean(value)))];
                setNotice(reasons.length
                  ? t("mail.web.sendRefusedReason", { addresses, reason: reasons.join("; ") })
                  : t("mail.web.sendRefused", { addresses }));
              } else {
                setNotice(t("mail.web.sentExcept", { addresses }));
              }
            }
            setThreadVersion(value => value + 1);
            setFolderVersion(value => value + 1);
          }}/>;
      })}
      {draft && draftMailbox?.rights.sendAs && <Composer key={draft.send} ref={composer} draft={draft} mailbox={draftMailbox} visible={draft.from === address} writing={status?.writing}
        outboundLimit={status?.limits?.outboundAttachmentBytes} legalSignature={status?.legalSignature}
        localOnlyTest={Boolean(status?.mode === "test" && !status?.gatewayEnabled && isSelfHostedProvider(draftMailbox.provider) && isTestAddress(draftMailbox.address))}
        onChange={next => setDraft(current => current?.send === next.send ? next : current)}
        onClose={(keep, finished) => {
          if (keep) drafts.put(finished);
          else if (drafts.get(finished.from)?.send === finished.send) drafts.remove(finished.from);
          setDraft(current => current?.send === finished.send ? undefined : current);
        }}
        editingBody={restored?.send === draft.send} initialProblem={restored?.send === draft.send ? restored.error : undefined}
        onSent={(receipt, submitted) => {
          if (drafts.get(submitted.from)?.send === submitted.send) drafts.remove(submitted.from);
          setDraft(current => current?.send === submitted.send ? undefined : current);
          savedReceipts.put(submitted.from, receipt, submitted.id);
          setPending(list => [...list.filter(entry => entry.receipt.send !== receipt.send), { receipt, mailbox: submitted.from, draft: submitted, ...(submitted.id ? { draftId: submitted.id } : {}) }]);
          setUndoId(receipt.send);
          setNotice("");
          setFolderVersion(value => value + 1);
        }}
        onBulkSent={async (outcome, draftId) => {
          if (drafts.get(draft.from)?.send === draft.send) drafts.remove(draft.from);
          setDraft(current => current?.send === draft.send ? undefined : current);
          let notice = t("mail.merge.sentSummary", { sent: outcome.sent, total: outcome.total, failed: outcome.failed });
          if (draftId && !outcome.failed) {
            try { await mailApi.discardDraft(draft.from, draftId); }
            catch (failure) { notice += " " + t("mail.merge.draftCleanupFailed", { reason: errorText(failure) }); }
          }
          setNotice(notice);
          loadList();
          loadFolders();
        }}
        recipients={addressList}/>}
      {naming && address && <LabelDialog title={t(naming.label ? "mail.label.renameTitle" : "mail.label.newTitle")} initial={naming.label?.name} onClose={() => setNaming(undefined)}
        onDone={async (name) => {
          const made = naming.label ? (await mailApi.renameLabel(address, naming.label.id, name)).label : (await mailApi.createLabel(address, name)).label;
          naming.then?.(made);
          loadFolders();
        }}/>}
      {dialog}
    </>}
  >
      {meet ? <MeetPanel view={meet} act={meeting.act} schedule={schedule} zone={readerZone}/> : <main className="ml-panel" aria-label={current ? t("mail.web.mailboxOf", { address: current.address }) : t("mail.web.mailbox")}>
        {said}
        {current?.state === "reconnect" && <div className="ml-reconnect" role="alert">
          <p>{t("mail.web.reconnectSays", { address: current.address })}</p>
          <button type="button" className="ml-filled" onClick={() => setAdding({ reconnect: current })}>{t("mail.web.reconnect")}</button>
        </div>}
        {notice && <p className="ml-notice" role="status">{notice} <button type="button" className="ml-text-button" onClick={() => setNotice("")}>{t("mail.web.dismiss")}</button></p>}
        {anchorBanner && !visibleThread && <p className={`ml-anchor-banner ${anchorBanner.kind}`} role="alert" data-anchor-status={anchorBanner.kind} data-anchor-reason={anchorBanner.reason}>{anchorBanner.text}</p>}
        {listProblem && !(anchorBanner && !visibleThread) && !anchorPending && <p className="ml-problem" role="alert">{listProblem}</p>}
        {!listProblem && !(anchorBanner && !visibleThread) && place.message && !visibleThread && <LoadingBar label={t("mail.web.loading")}/>}
        {visibleThread && current && <Conversation thread={visibleThread} mailbox={current} locale={locale} assistant={status?.assistant} timeZone={readerZone}
          aiPanelOpen={aiPanel} onToggleAiPanel={() => setAiPanel((open) => !open)} changeStar={changeStar} back={back}
          targetMessage={mailPath.startsWith("/mail/message/") && !place.anchor ? place.message : undefined}
          anchorHighlight={anchorHighlight} anchorBanner={anchorBanner}
          onReply={reply} onReplyWithText={(message, text) => reply(message, false, text)}
          onDraftSaved={(savedMsg) => { setNotice(savedMsg); loadFolders(); }}
          onForward={forward} onForwardAttached={forwardAttached} onDownload={downloadFile} onDownloadMessage={downloadMessage} onUnread={markUnread} onBlockSender={blockSender}
          labels={counted?.labels} onMove={move} onLabel={labelThread} onCreateLabel={() => setNaming({ then: (label) => labelThread(label.id, true) })}/>}
        {!listProblem && !place.message && <>
          <div className="ml-toolbar ml-list-toolbar">
            <label className="ml-select-hit"><input type="checkbox" aria-label={t("mail.files.selectPage")} checked={allSelected} disabled={!actionable.length}
              ref={element => { if (element) element.indeterminate = selected.length > 0 && !allSelected; }}
              onChange={() => setSelectedRows(allSelected ? [] : actionable.map(keyOf))}/></label>
            {selected.length > 0 && <ListActions actions={batch} busy={acting} run={action => void actOnRows(selected, action)}/>}
            <button type="button" className="ml-round" aria-label={t("mail.web.refresh")} title={t("mail.web.refresh")} onClick={loadList}><RefreshCw size={20}/></button>
            {place.view === "search" && <span className="ml-search-says">{t("mail.web.results", { query: place.query })}</span>}
            {place.view === "label" && <span className="ml-search-says">{counted?.labels.find((label) => label.id === place.label)?.name ?? ""}</span>}
            {place.view === "trash" && <span className="ml-search-says">{t("mail.web.trashNote")}</span>}
            {place.view === "spam" && <span className="ml-search-says">{t("mail.web.spamNote")}</span>}
            <span className="ml-toolbar-gap"/>
            {range && <span className="ml-range">{range}</span>}
            <button type="button" className="ml-round" aria-label={t("mail.web.newer")} title={t("mail.web.newer")} disabled={position === 0} onClick={() => setPosition(Math.max(0, position - PAGE_SIZE))}><ChevronLeft size={20}/></button>
            <button type="button" className="ml-round" aria-label={t("mail.web.older")} title={t("mail.web.older")} disabled={position + PAGE_SIZE >= total} onClick={() => setPosition(position + PAGE_SIZE)}><ChevronRight size={20}/></button>
          </div>
          {!list && <LoadingBar placement="list" label={t("mail.web.loading")}/>}
          {list && !listed.length && <p className="ml-empty">{t(place.view === "search" ? "mail.web.nothingFound" : `mail.web.empty.${place.view}`)}</p>}
          {listed.length > 0 && <ul className="ml-list" aria-label={t("mail.web.messages")}>
            {listed.map((message) => {
              const ownerMailbox = unified ? (message.mailbox ?? address) : address;
              const owner = ownerOf(message);
              if (!owner) return null;
              const key = keyOf(message);
              return <Row mailbox={owner} selected={selectedRows.includes(key)}
                onSelect={() => setSelectedRows(keys => keys.includes(key) ? keys.filter(value => value !== key) : [...keys, key])}
                busy={acting} onAction={action => void actOnRows([message], action)} onPreview={setPreviewFile} key={`${ownerMailbox}:${message.id}`} message={message} changeStar={unified ? starAction(owner) : changeStar} view={place.view} locale={locale}
                href={routeOf({ ...place, mailbox: ownerMailbox, view: unified ? "inbox" : place.view, message: message.id })}
                labels={counted?.labels} accountBadge={unified ? ownerMailbox : undefined}
                onOpen={!unified && place.view === "drafts" && keepsDrafts && current?.rights.sendAs ? () => openDraft(message.id) : undefined}/>;
            })}
          </ul>}
        </>}
      </main>}
  </PageSurface>;
}
