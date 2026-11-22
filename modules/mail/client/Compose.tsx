import { useEffect, useRef, useState } from "react";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import {
  Bold, ChevronDown, CloseFullscreen, FileSpreadsheet, Image, Link, Lock, Minimize, OpenInFull, Paperclip, PenLine, Sparkles, Trash2, X,
} from "@open-workspace/client-core/ui/icons";
import { domainOf, formatAddress, mailRoutes, parseAddresses, type Address, type FileCard, type MailboxView, type Message, type OutgoingAttachment, type SendView } from "@open-workspace/mail-contracts";
import { capability, newSendId, size } from "./api";

/*
 * The composer, at the bottom right as Gmail sets it (docs/ui/mail.md, The composer): the title bar with minimize,
 * full screen and save and close; From, To with Cc and Bcc, Subject and the body; Send and the tools under it. It
 * always shows the address it sends from, which is the mailbox it was opened in (MAIL-023). A message gets its send
 * id when the window opens: sending again after an answer that came too late never sends twice (MAIL-021). Sheets go
 * as cards holding their title and link only; the composer warns about recipients outside the organization (MAIL-050).
 */

export interface Draft {
  key: string;
  mailbox: MailboxView;
  to?: Address[];
  cc?: Address[];
  subject?: string;
  text?: string;
  replyTo?: string;
  quote?: Message;
  forwarding?: boolean;
  /** Messages attached as `.eml` (MAIL-040). */
  messages?: { mailbox: string; id: string; name: string }[];
  draftId?: string;
}

const quoted = (message: Message, forwarding: boolean, t: (id: string, params?: Record<string, string>) => string) => {
  const from = message.from.map(formatAddress).join(", ");
  const head = forwarding
    ? `\n\n${t("mail.forwarded")}\n${t("mail.details.from")}: ${from}\n${t("mail.details.subject")}: ${message.subject}\n${t("mail.details.to")}: ${message.to.map(formatAddress).join(", ")}\n\n`
    : `\n\n${t("mail.wrote", { sender: from })}\n`;
  const body = message.text ?? "";
  return forwarding ? `${head}${body}` : `${head}${body.split("\n").map((line) => `> ${line}`).join("\n")}`;
};

export function Compose({ draft, files, onClose }: { draft: Draft; files: AppPageProps["files"]; onClose: () => void }) {
  const t = useT();
  const { mailbox } = draft;
  const [to, setTo] = useState((draft.to ?? []).map(formatAddress).join(", "));
  const [cc, setCc] = useState((draft.cc ?? []).map(formatAddress).join(", "));
  const [bcc, setBcc] = useState("");
  const [copies, setCopies] = useState(Boolean(draft.cc?.length));
  const [subject, setSubject] = useState(draft.subject ?? "");
  const [text, setText] = useState(draft.text ?? (draft.quote ? quoted(draft.quote, Boolean(draft.forwarding), t) : ""));
  const [attachments, setAttachments] = useState<OutgoingAttachment[]>([]);
  const [messages, setMessages] = useState(draft.messages ?? []);
  const [cards, setCards] = useState<FileCard[]>([]);
  const [shape, setShape] = useState<"open" | "minimized" | "full">("open");
  const [state, setState] = useState<"writing" | "uploading" | "sending" | "checking">("writing");
  const [failure, setFailure] = useState("");
  const [picking, setPicking] = useState(false);
  const sendId = useRef(newSendId());
  const draftId = useRef(draft.draftId);
  const upload = useRef<HTMLInputElement>(null);
  const toField = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!draft.to?.length) toField.current?.focus(); }, [draft.to]);

  const everyone = [...parseAddresses(to), ...parseAddresses(cc), ...parseAddresses(bcc)];
  const home = domainOf(mailbox.address);
  const outside = cards.length ? everyone.filter((address) => domainOf(address.email) !== home) : [];
  const title = subject.trim() || t("mail.newMessage");
  const busy = state !== "writing";

  async function attach(list: FileList | null) {
    if (!list?.length) return;
    setState("uploading");
    try {
      for (const file of Array.from(list)) {
        // A .msg saved from Outlook goes on unchanged (MAIL-040).
        const type = file.type || (/\.msg$/i.test(file.name) ? "application/vnd.ms-outlook" : /\.eml$/i.test(file.name) ? "message/rfc822" : "application/octet-stream");
        const response = await fetch(`${mailRoutes.upload(mailbox.id)}?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(type)}`, {
          method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.message ?? response.statusText);
        setAttachments((before) => [...before, body as OutgoingAttachment]);
      }
      setFailure("");
    } catch (error) { setFailure(errorText(error)); }
    setState("writing");
  }

  const input = () => ({
    mailbox: mailbox.id, to: parseAddresses(to), cc: parseAddresses(cc), bcc: parseAddresses(bcc), subject, text, attachments,
    messages: messages.map(({ mailbox: from, id }) => ({ mailbox: from, id })), cards, ...(draft.replyTo ? { replyTo: draft.replyTo } : {}),
  });

  async function send() {
    if (!everyone.length) { setFailure(t("mail.needRecipient")); return; }
    setState("sending");
    try {
      let sent = await capability<SendView>("mail.message.send", { ...input(), sendId: sendId.current, ...(draftId.current ? { draft: draftId.current } : {}) });
      // An answer that came too late: the same send is asked again, which looks for it before sending anything.
      for (let tries = 0; sent.state === "unknown" && tries < 3; tries++) {
        setState("checking");
        await new Promise((done) => setTimeout(done, 2_000));
        sent = await capability<SendView>("mail.message.send", { ...input(), sendId: sendId.current });
      }
      if (sent.state !== "submitted") throw new Error(sent.reason ?? t("mail.notSent"));
      window.dispatchEvent(new CustomEvent("open-workspace:mail-sent", { detail: { mailbox: mailbox.id, send: sent.id } }));
      onClose();
    } catch (error) {
      setFailure(errorText(error));
      setState("writing");
    }
  }

  /** Save & close: what was written stays in Drafts, from this mailbox's address. */
  async function close() {
    const written = to.trim() || cc.trim() || subject.trim() || (text.trim() && text !== (draft.quote ? quoted(draft.quote, Boolean(draft.forwarding), t) : ""));
    if (written && mailbox.rights.sendAs) {
      await capability("mail.draft.save", { ...input(), ...(draftId.current ? { id: draftId.current } : {}) }).catch(() => undefined);
    }
    onClose();
  }

  async function discard() {
    if (draftId.current) await capability("mail.draft.remove", { mailbox: mailbox.id, id: draftId.current }).catch(() => undefined);
    onClose();
  }

  const later = (label: string, Icon: typeof Bold, reason: string) =>
    <button type="button" className="ml-tool" aria-label={label} title={reason} disabled><Icon size={20}/></button>;

  return <section className={`ml-compose-window ${shape}`} role="dialog" aria-label={title}>
    <header className="ml-compose-bar" onClick={(event) => { if (shape === "minimized" && !(event.target as HTMLElement).closest("button")) setShape("open"); }}>
      <h2>{title}</h2>
      <button type="button" className="ml-bar-button" aria-label={t("mail.minimize")} title={t("mail.minimize")} onClick={() => setShape(shape === "minimized" ? "open" : "minimized")}><Minimize size={20}/></button>
      <button type="button" className="ml-bar-button" aria-label={shape === "full" ? t("mail.exitFullScreen") : t("mail.fullScreen")} title={shape === "full" ? t("mail.exitFullScreen") : t("mail.fullScreen")}
        onClick={() => setShape(shape === "full" ? "open" : "full")}>{shape === "full" ? <CloseFullscreen size={20}/> : <OpenInFull size={20}/>}</button>
      <button type="button" className="ml-bar-button" aria-label={t("mail.saveClose")} title={t("mail.saveClose")} onClick={() => void close()}><X size={20}/></button>
    </header>
    {shape !== "minimized" && <div className="ml-compose-body">
      <div className="ml-field"><span>{t("mail.fromField")}</span><output aria-label={t("mail.fromField")}>{`${mailbox.name} <${mailbox.address}>`}</output></div>
      <div className="ml-field">
        <label htmlFor={`${draft.key}-to`}>{t("mail.toField")}</label>
        <input id={`${draft.key}-to`} ref={toField} value={to} onChange={(event) => setTo(event.target.value)} autoComplete="off"/>
        {!copies && <button type="button" className="ml-link" onClick={() => setCopies(true)}>{t("mail.ccBcc")}</button>}
      </div>
      {copies && <>
        <div className="ml-field"><label htmlFor={`${draft.key}-cc`}>{t("mail.ccField")}</label><input id={`${draft.key}-cc`} value={cc} onChange={(event) => setCc(event.target.value)} autoComplete="off"/></div>
        <div className="ml-field"><label htmlFor={`${draft.key}-bcc`}>{t("mail.bccField")}</label><input id={`${draft.key}-bcc`} value={bcc} onChange={(event) => setBcc(event.target.value)} autoComplete="off"/></div>
      </>}
      <div className="ml-field"><input aria-label={t("mail.subjectField")} placeholder={t("mail.subjectField")} value={subject} onChange={(event) => setSubject(event.target.value)}/></div>
      <textarea className="ml-text-area" aria-label={t("mail.bodyField")} value={text} onChange={(event) => setText(event.target.value)}/>
      {(attachments.length > 0 || messages.length > 0 || cards.length > 0) && <ul className="ml-going" aria-label={t("mail.attachments")}>
        {attachments.map((file) => <li key={file.blobId}><Paperclip size={16}/>{file.name}<span>{size(file.size)}</span>
          <button type="button" aria-label={t("mail.removeAttachment", { name: file.name })} onClick={() => setAttachments((before) => before.filter((each) => each.blobId !== file.blobId))}><X size={16}/></button></li>)}
        {messages.map((message) => <li key={message.id}><Paperclip size={16}/>{message.name}
          <button type="button" aria-label={t("mail.removeAttachment", { name: message.name })} onClick={() => setMessages((before) => before.filter((each) => each.id !== message.id))}><X size={16}/></button></li>)}
        {cards.map((card) => <li key={card.fileId} className="card"><FileSpreadsheet size={16}/>{card.title}
          <button type="button" aria-label={t("mail.removeAttachment", { name: card.title })} onClick={() => setCards((before) => before.filter((each) => each.fileId !== card.fileId))}><X size={16}/></button></li>)}
      </ul>}
      {outside.length > 0 && <p className="ml-warning" role="alert">{t("mail.outsideWarning", { recipients: outside.map((address) => address.email).join(", ") })}</p>}
      {failure && <p className="ml-failure" role="alert">{failure}</p>}
      {state === "checking" && <p className="ml-hint" role="status">{t("mail.checkingSend")}</p>}
      <footer className="ml-compose-tools">
        <span className="ml-send">
          <button type="button" className="ml-send-button" onClick={() => void send()} disabled={busy}>{state === "sending" || state === "checking" ? t("mail.sending") : t("mail.send")}</button>
          <button type="button" className="ml-send-more" aria-label={t("mail.sendOptions")} title={t("mail.scheduleLater")} disabled><ChevronDown size={20}/></button>
        </span>
        {later(t("mail.formatting"), Bold, t("mail.formattingLater"))}
        {later(t("mail.helpMeWrite"), Sparkles, t("mail.helpMeWriteLater"))}
        <button type="button" className="ml-tool" aria-label={t("mail.attachFiles")} title={t("mail.attachFiles")} onClick={() => upload.current?.click()} disabled={busy}><Paperclip size={20}/></button>
        <input ref={upload} type="file" multiple hidden onChange={(event) => { void attach(event.target.files); event.target.value = ""; }}/>
        {later(t("mail.insertLink"), Link, t("mail.formattingLater"))}
        <button type="button" className="ml-tool" aria-label={t("mail.insertDrive")} title={t("mail.insertDrive")} onClick={() => setPicking(true)}><FileSpreadsheet size={20}/></button>
        {later(t("mail.insertPhoto"), Image, t("mail.formattingLater"))}
        {later(t("mail.confidential"), Lock, t("mail.confidentialLater"))}
        {later(t("mail.signature"), PenLine, t("mail.signatureLater"))}
        <button type="button" className="ml-tool ml-discard" aria-label={t("mail.discard")} title={t("mail.discard")} onClick={() => void discard()}><Trash2 size={20}/></button>
      </footer>
    </div>}
    {picking && <DrivePicker files={files} onClose={() => setPicking(false)} onPick={(file) => {
      setCards((before) => before.some((card) => card.fileId === file.id) ? before : [...before, { fileId: file.id, title: file.name, url: `${location.origin}/d/${file.id}` }]);
      setPicking(false);
    }}/>}
  </section>;
}

/** Choosing a sheet, document or presentation from Drive to go as a card. */
function DrivePicker({ files, onClose, onPick }: { files: AppPageProps["files"]; onClose: () => void; onPick: (file: AppPageProps["files"][number]) => void }) {
  const t = useT();
  const offered = files.filter((file) => ["sheet", "doc", "slide"].includes(file.kind) && !file.trashedAt).sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, 50);
  return <Modal className="file-dialog ml-picker" labelledBy="ml-picker-title" onClose={onClose}>
    <h2 id="ml-picker-title">{t("mail.insertDrive")}</h2>
    {!offered.length && <p>{t("mail.noDriveFiles")}</p>}
    <ul>{offered.map((file) => <li key={file.id}><button type="button" onClick={() => onPick(file)}><FileSpreadsheet size={20}/>{file.name}</button></li>)}</ul>
    <div className="dialog-actions"><button type="button" className="text-button" onClick={onClose}>{t("mail.cancel")}</button></div>
  </Modal>;
}
