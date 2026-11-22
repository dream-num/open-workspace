import { useEffect, useRef, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { Cover } from "@open-workspace/client-core/covers";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Archive, ArrowLeft, Download, EllipsisVertical, FileSpreadsheet, Forward, Lock, MarkUnread, Reply, ReplyAll, Report, Star, StarFilled, Trash2 } from "@open-workspace/client-core/ui/icons";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { mailRoutes, type Attachment, type FileCard, type Folder, type MailboxView, type Message } from "@open-workspace/mail-contracts";
import { capability, colorOf, fullDate, initial, shownName, size } from "./api";
import type { Draft } from "./Compose";

/*
 * A conversation, in place of the list as Gmail opens it (docs/ui/mail.md, A conversation): its toolbar, its subject
 * with its folders, each message with its sender, date and body, attachments, file cards, and Reply, Reply all and
 * Forward under the last. A message's HTML comes cleaned from the server and is shown in a frame that runs nothing;
 * remote pictures stay out until the reader asks, and then come through the workspace (MAIL-060). A file card is drawn
 * for this reader from their own Drive: its latest cover where they may open the file, restricted where not; it opens
 * the file in a new tab (MAIL-050).
 */

export function Reading({ mailbox, threadId, back, folders, files, onCompose, onChanged }: {
  mailbox: MailboxView; threadId: string; back: string; folders: Folder[]; files: AppPageProps["files"];
  onCompose: (draft: Omit<Draft, "key" | "mailbox">) => void; onChanged: () => void;
}) {
  const t = useT();
  const [messages, setMessages] = useState<Message[]>();
  const [failure, setFailure] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const load = () => capability<{ mailbox: string; messages: Message[] }>("mail.thread.get", { mailbox: mailbox.id, thread: threadId })
    .then((answer) => {
      if (answer.mailbox !== mailbox.id) return;
      setMessages(answer.messages);
      // The last message, and the unread ones, open; the others show a line each, as Gmail shows them.
      setOpen(new Set(answer.messages.filter((message, index) => message.unread || index === answer.messages.length - 1).map((message) => message.id)));
      const unread = answer.messages.filter((message) => message.unread).map((message) => message.id);
      if (unread.length) void capability("mail.message.update", { mailbox: mailbox.id, messages: unread, unread: false }).then(onChanged).catch(() => undefined);
    })
    .catch((error) => setFailure(errorText(error)));
  useEffect(() => { void load(); }, [mailbox.id, threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = messages?.map((message) => message.id) ?? [];
  const change = async (input: object) => {
    try {
      await capability("mail.message.update", { mailbox: mailbox.id, messages: ids, ...input });
      onChanged();
      location.hash = back;
    } catch (error) { setFailure(errorText(error)); }
  };
  const last = messages?.at(-1);
  const subject = messages?.[0]?.subject || t("mail.noSubject");
  const role = (name: Folder["role"]) => folders.find((folder) => folder.role === name)?.id;
  const reply = (message: Message, all: boolean) => {
    const own = (email: string) => email.toLowerCase() === mailbox.address.toLowerCase();
    const to = (message.replyTo.length ? message.replyTo : message.from).filter((who) => !own(who.email));
    const cc = all ? [...message.to, ...message.cc].filter((who) => !own(who.email) && !to.some((known) => known.email === who.email)) : [];
    onCompose({ to: to.length ? to : message.to, cc, subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`, replyTo: message.id, quote: message });
  };
  const forward = (message: Message, asAttachment = false) => onCompose(asAttachment
    ? { subject: `Fwd: ${message.subject}`, messages: [{ mailbox: mailbox.id, id: message.id, name: `${message.subject || "message"}.eml` }] }
    : { subject: /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`, quote: message, forwarding: true });
  const writes = mailbox.rights.sendAs;
  return <section className="ml-reading">
    <div className="ml-toolbar" role="toolbar" aria-label={t("mail.conversationActions")}>
      <a className="ml-round small" href={back} aria-label={t("mail.back")} title={t("mail.back")}><ArrowLeft size={20}/></a>
      <span className="ml-group">
        <button type="button" className="ml-round small" aria-label={t("mail.archive")} title={t("mail.archive")} disabled={!role("archive") || !writes} onClick={() => change({ folder: role("archive") })}><Archive size={20}/></button>
        <button type="button" className="ml-round small" aria-label={t("mail.reportSpam")} title={t("mail.reportSpam")} disabled={!role("junk") || !writes} onClick={() => change({ folder: role("junk") })}><Report size={20}/></button>
        <button type="button" className="ml-round small" aria-label={t("mail.delete")} title={t("mail.delete")} disabled={!writes} onClick={() => change({ trash: true })}><Trash2 size={20}/></button>
      </span>
      <span className="ml-group">
        <button type="button" className="ml-round small" aria-label={t("mail.markUnread")} title={t("mail.markUnread")} onClick={() => change({ unread: true })}><MarkUnread size={20}/></button>
        <select className="ml-move" aria-label={t("mail.moveTo")} title={t("mail.moveTo")} value="" disabled={!writes} onChange={(event) => event.target.value && change({ folder: event.target.value })}>
          <option value="">{t("mail.moveTo")}</option>
          {folders.filter((folder) => !["drafts", "sent"].includes(folder.role ?? "")).map((folder) => <option key={folder.id} value={folder.id}>{folder.role ? t(`mail.role.${folder.role}`) : folder.name}</option>)}
        </select>
      </span>
    </div>
    {failure && <p className="ml-failure" role="alert">{failure}</p>}
    {messages && <>
      <h1 className="ml-subject-line">{subject}{last && last.folderIds.map((id) => folders.find((folder) => folder.id === id)).filter(Boolean).map((folder) =>
        <span key={folder!.id} className="ml-label-chip">{folder!.role ? t(`mail.role.${folder!.role}`) : folder!.name}</span>)}</h1>
      {messages.map((message) => <MessageView key={message.id} message={message} mailbox={mailbox} files={files} open={open.has(message.id)}
        onToggle={() => setOpen((before) => { const next = new Set(before); if (next.has(message.id)) next.delete(message.id); else next.add(message.id); return next; })}
        onReply={() => reply(message, false)} onForward={(asAttachment) => forward(message, asAttachment)}/>)}
      {last && writes && <div className="ml-answers">
        <button type="button" className="ml-outlined" onClick={() => reply(last, false)}><Reply size={20}/>{t("mail.reply")}</button>
        {last.to.length + last.cc.length > 1 && <button type="button" className="ml-outlined" onClick={() => reply(last, true)}><ReplyAll size={20}/>{t("mail.replyAll")}</button>}
        <button type="button" className="ml-outlined" onClick={() => forward(last)}><Forward size={20}/>{t("mail.forward")}</button>
      </div>}
      {!writes && <p className="ml-hint">{t("mail.readOnlyNote", { address: mailbox.address })}</p>}
    </>}
  </section>;
}

function MessageView({ message, mailbox, files, open, onToggle, onReply, onForward }: {
  message: Message; mailbox: MailboxView; files: WorkspaceFile[]; open: boolean; onToggle: () => void; onReply: () => void; onForward: (asAttachment: boolean) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [details, setDetails] = useState(false);
  const [more, setMore] = useState(false);
  const sender = message.from[0] ?? { email: "" };
  const own = (email: string) => email.toLowerCase() === mailbox.address.toLowerCase();
  const recipients = [...message.to, ...message.cc].map((who) => (own(who.email) ? t("mail.me") : shownName(who))).join(", ");
  const files_ = message.attachments.filter((attachment) => !attachment.inline);
  return <article className={`ml-message ${open ? "open" : ""}`} aria-label={t("mail.messageFrom", { sender: shownName(sender) })}>
    <header className="ml-message-head" onClick={(event) => { if (!(event.target as HTMLElement).closest("button, a")) onToggle(); }}>
      <span className="ml-avatar large" style={{ background: colorOf(sender.email) }}>{initial(shownName(sender))}</span>
      <div className="ml-from">
        <p><strong>{shownName(sender)}</strong> <span className="ml-email">{`<${sender.email}>`}</span></p>
        {open ? <button type="button" className="ml-to" onClick={() => setDetails((value) => !value)} aria-expanded={details}>{t("mail.toWhom", { recipients: recipients || t("mail.undisclosed") })}</button>
          : <p className="ml-preview">{message.preview}</p>}
      </div>
      <span className="ml-date" title={fullDate(message.receivedAt, locale)}>{fullDate(message.receivedAt, locale)}</span>
      {open && <>
        <span className="ml-star-static" aria-label={message.starred ? t("mail.starred") : t("mail.notStarred")}>{message.starred ? <StarFilled size={20}/> : <Star size={20}/>}</span>
        {mailbox.rights.sendAs && <button type="button" className="ml-round small" aria-label={t("mail.reply")} title={t("mail.reply")} onClick={onReply}><Reply size={20}/></button>}
        <span className="ml-more-holder">
          <button type="button" className="ml-round small" aria-label={t("mail.moreMessage")} title={t("mail.moreMessage")} aria-expanded={more} onClick={() => setMore((value) => !value)}><EllipsisVertical size={20}/></button>
          {more && <span className="ml-menu small" role="menu">
            {mailbox.rights.sendAs && <button type="button" role="menuitem" onClick={() => { setMore(false); onForward(false); }}>{t("mail.forward")}</button>}
            {mailbox.rights.sendAs && mailbox.abilities.original && <button type="button" role="menuitem" onClick={() => { setMore(false); onForward(true); }}>{t("mail.forwardAsAttachment")}</button>}
            {mailbox.abilities.original
              ? <a role="menuitem" href={mailRoutes.original(mailbox.id, message.id)} download>{t("mail.downloadMessage")}</a>
              : <span role="menuitem" aria-disabled="true" title={mailbox.abilities.unsupported.original}>{t("mail.downloadMessage")}</span>}
          </span>}
        </span>
      </>}
    </header>
    {open && details && <dl className="ml-details">
      <dt>{t("mail.details.from")}</dt><dd>{`${shownName(sender)} <${sender.email}>`}</dd>
      <dt>{t("mail.details.to")}</dt><dd>{message.to.map((who) => who.email).join(", ")}</dd>
      {message.cc.length > 0 && <><dt>{t("mail.details.cc")}</dt><dd>{message.cc.map((who) => who.email).join(", ")}</dd></>}
      <dt>{t("mail.details.date")}</dt><dd>{fullDate(message.receivedAt, locale)}</dd>
      <dt>{t("mail.details.subject")}</dt><dd>{message.subject}</dd>
      <dt>{t("mail.details.security")}</dt><dd><Lock size={14}/> {t(`mail.protection.${message.protection.transport}`)} {t(`mail.protection.rest.${message.protection.atRest}`)} {t("mail.protection.noEndToEnd")}</dd>
    </dl>}
    {open && <div className="ml-message-body">
      {message.html !== undefined ? <HtmlBody message={message} mailbox={mailbox}/> : <div className="ml-text-body">{message.text ?? ""}</div>}
      {message.cards.length > 0 && <div className="ml-cards">{message.cards.map((card) => <FileCardView key={card.fileId} card={card} files={files}/>)}</div>}
      {files_.length > 0 && <div className="ml-attachments" aria-label={t("mail.attachments")}>
        {files_.map((attachment) => <AttachmentView key={attachment.blobId} attachment={attachment} mailbox={mailbox}/>)}
      </div>}
    </div>}
  </article>;
}

/** The cleaned HTML in a frame that runs nothing, sized to what it holds; remote pictures come on request. */
function HtmlBody({ message, mailbox }: { message: Message; mailbox: MailboxView }) {
  const t = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const [shown, setShown] = useState(false);
  const html = shown ? message.html!.replace(/data-remote="([^"]*)"/g, (_whole, address: string) =>
    `src="${mailRoutes.remote(mailbox.id, message.id)}?url=${encodeURIComponent(address.replace(/&amp;/g, "&"))}"`) : message.html!;
  const fit = () => {
    const body = frame.current?.contentDocument?.body;
    if (body && frame.current) frame.current.style.height = `${Math.max(40, body.scrollHeight + 16)}px`;
  };
  const document = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:0;font:13px/19.5px Arial,sans-serif;color:#222;word-wrap:break-word}img{max-width:100%}</style></head><body>${html}</body></html>`;
  return <>
    {message.remoteContent > 0 && !shown && <p className="ml-remote" role="status">{t("mail.imagesHidden")} <button type="button" className="ml-link" onClick={() => setShown(true)}>{t("mail.showImages")}</button></p>}
    {/* No scripts may run: same-origin only lets the page measure the frame and read its pictures from the workspace. */}
    <iframe ref={frame} className="ml-frame" title={t("mail.messageBody")} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={document} onLoad={fit}/>
  </>;
}

function AttachmentView({ attachment, mailbox }: { attachment: Attachment; mailbox: MailboxView }) {
  const t = useT();
  const address = `${mailRoutes.blob(mailbox.id, attachment.blobId)}?name=${encodeURIComponent(attachment.name)}&type=${encodeURIComponent(attachment.type)}`;
  const [preview, setPreview] = useState<Message>();
  const [failure, setFailure] = useState("");
  const isMessage = attachment.type === "message/rfc822" || /\.eml$/i.test(attachment.name);
  const show = () => capability<Message>("mail.attachment.message", { mailbox: mailbox.id, blob: attachment.blobId }).then(setPreview).catch((error) => setFailure(errorText(error)));
  return <div className="ml-attachment">
    <span className="ml-attachment-name">{attachment.name}</span>
    <span className="ml-attachment-size">{size(attachment.size)}</span>
    {isMessage && !preview && <button type="button" className="ml-text" onClick={() => void show()}>{t("mail.viewMessage")}</button>}
    <a className="ml-round small" href={`${address}&download`} download={attachment.name} aria-label={t("mail.download", { name: attachment.name })} title={t("mail.download", { name: attachment.name })}><Download size={20}/></a>
    {failure && <p className="ml-failure" role="alert">{failure}</p>}
    {preview && <div className="ml-attached-message" aria-label={t("mail.attachedMessage")}>
      <p><strong>{shownName(preview.from[0])}</strong> {preview.subject}</p>
      {preview.html !== undefined ? <div className="ml-attached-html" dangerouslySetInnerHTML={{ __html: preview.html }}/> : <div className="ml-text-body">{preview.text}</div>}
      {preview.attachments.filter((inner) => !inner.inline).map((inner) => <a key={inner.blobId} className="ml-inner" href={`${mailRoutes.blob(mailbox.id, inner.blobId)}?name=${encodeURIComponent(inner.name)}&download`} download={inner.name}>{inner.name}</a>)}
    </div>}
  </div>;
}

/** A sheet, document or presentation in a message, drawn for this reader (MAIL-050). */
function FileCardView({ card, files }: { card: FileCard; files: WorkspaceFile[] }) {
  const t = useT();
  const file = files.find((entry) => entry.id === card.fileId && !entry.trashedAt);
  const open = () => window.open(card.url, "_blank", "noopener");
  if (!file) {
    return <div className="ml-card restricted" role="group" aria-label={t("mail.card.restricted")}>
      <span className="ml-card-cover"><Lock size={32}/></span>
      <span className="ml-card-title">{t("mail.card.restricted")}</span>
      <span className="ml-card-note">{t("mail.card.restrictedNote")}</span>
    </div>;
  }
  return <button type="button" className="ml-card" onClick={open} aria-label={t("mail.card.open", { name: file.name })} title={t("mail.card.newTab")}>
    <span className="ml-card-cover"><Cover file={file}><FileSpreadsheet size={40}/></Cover></span>
    <span className="ml-card-title"><FileSpreadsheet size={18}/>{file.name}</span>
  </button>;
}
