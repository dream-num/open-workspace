import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { describe } from "@open-workspace/client-core/apps";
import { isContainer, isTrashed, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, ShareDialog } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import { CircleAlert, HardDrive, Mail, Minus, Paperclip, Search, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { MAIL_ATTACHMENTS_LIMIT, mailCardLink, type Mailbox, type MailCardCheck, type SendOutcome } from "@open-workspace/mail-contracts";
import { base64Of, mailApi } from "./api";
import { kindIcon } from "./cards";
import type { Draft } from "./drafts";

/*
 * The composer, after Gmail's (docs/ui/mail.md): 600px wide at the bottom right, a 40px title bar with Minimize and
 * Save & close, the fields, and Send on #0b57d0 with Attach and Discard in the bottom bar. It always shows the address
 * the message goes from, which is the mailbox it was started in and never changes (MAIL-023). A send that did not
 * answer in time is tried again with the same send id, so it never goes twice (MAIL-021). Formatting, emoji and the
 * other tools of Gmail's bar are not offered: Web Mail sends text.
 *
 * E4: Insert files using Drive puts a sheet, a document, a presentation or any other Drive file in as a card: the
 * message carries only its title and link (MAIL-050, MAIL-051), and the composer says which recipients cannot open
 * it, with Share to let them in through Drive. A message forwarded as an
 * attachment is listed as a file and sent whole (MAIL-040).
 */

/** Drive's files the person may put in a message as cards (MAIL-050, MAIL-051), newest first, found by name. */
function FilePicker({ onPick, onClose }: { onPick: (file: WorkspaceFile) => void; onClose: () => void }) {
  const t = useT();
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [query, setQuery] = useState("");
  useEffect(() => {
    void listFiles().then((all) => setFiles(all.filter((file) => !isContainer(file.kind) && !isTrashed(all, file))
      .sort((left, right) => (right.savedAt ?? right.modifiedAt ?? 0) - (left.savedAt ?? left.modifiedAt ?? 0))), () => setFiles([]));
  }, []);
  const shown = (files ?? []).filter((file) => file.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="ml-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="ml-dialog" role="dialog" aria-modal="true" aria-label={t("mail.compose.insertFiles")}>
      <header><h2>{t("mail.compose.insertFiles")}</h2><button type="button" className="ml-round" onClick={onClose} aria-label={t("mail.read.close")} title={t("mail.read.close")}><X size={20}/></button></header>
      <div className="ml-dialog-body">
        <label className="ml-picker-search"><Search size={18} aria-hidden="true"/><input type="search" value={query} autoFocus placeholder={t("mail.compose.findFile")} aria-label={t("mail.compose.findFile")} onChange={(event) => setQuery(event.target.value)}/></label>
        {!files && <p role="status">{t("mail.web.loading")}</p>}
        {files && !shown.length && <p className="ml-muted">{t("mail.compose.noFiles")}</p>}
        <ul className="ml-picker" aria-label={t("mail.compose.driveFiles")}>
          {shown.map((file) => {
            const Icon = kindIcon(file.kind);
            return <li key={file.id}><button type="button" onClick={() => onPick(file)}><Icon size={20} aria-hidden="true" style={{ color: describe(file.kind).color }}/><span>{file.name}</span></button></li>;
          })}
        </ul>
      </div>
    </section>
  </div>;
}

export function Composer({ draft, mailbox, onChange, onClose, onSent, recipients }: {
  draft: Draft; mailbox: Mailbox;
  onChange: (draft: Draft) => void; onClose: (keep: boolean) => void; onSent: (outcome: SendOutcome) => void;
  recipients: (text: string) => string[];
}) {
  const t = useT();
  const locale = useLocale();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");
  const [retry, setRetry] = useState(false);
  const [small, setSmall] = useState(false);
  const [copies, setCopies] = useState(Boolean(draft.cc || draft.bcc));
  const picker = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [checks, setChecks] = useState<Record<string, MailCardCheck | string>>({});
  const [sharing, setSharing] = useState<{ file: WorkspaceFile; files: WorkspaceFile[] }>();
  const cards = draft.cards ?? [];
  const everyone = [...recipients(draft.to), ...recipients(draft.cc), ...recipients(draft.bcc)];
  const asked = `${cards.map((card) => card.file).join(",")}|${everyone.join(",")}`;
  // Who may open each card, asked again a moment after the recipients or the cards change (MAIL-050).
  useEffect(() => {
    if (!cards.length || !everyone.length) { setChecks({}); return; }
    let current = true;
    const timer = window.setTimeout(() => {
      void Promise.all(cards.map(async (card) => [card.file, await mailApi.cardCheck(draft.from, card.file, everyone).catch((failure: unknown) => errorText(failure))] as const))
        .then((found) => { if (current) setChecks(Object.fromEntries(found)); });
    }, 400);
    return () => { current = false; window.clearTimeout(timer); };
  }, [asked, draft.from]);
  async function share(file: string) {
    const files = await listFiles();
    const found = files.find((entry) => entry.id === file);
    if (found) setSharing({ file: found, files });
  }
  const set = (change: Partial<Draft>) => onChange({ ...draft, ...change });
  const title = draft.subject.trim() || t(`mail.compose.title.${draft.mode}`);
  const weight = draft.attachments.reduce((sum, file) => sum + file.size, 0);

  async function attach(files: FileList | null) {
    if (!files?.length) return;
    const added = [];
    let total = weight;
    for (const file of Array.from(files)) {
      total += file.size;
      if (total > MAIL_ATTACHMENTS_LIMIT) { setProblem(t("mail.compose.tooLarge", { megabytes: MAIL_ATTACHMENTS_LIMIT / 1024 / 1024 })); break; }
      added.push({ name: file.name, type: file.type || "application/octet-stream", size: file.size, content: await base64Of(file) });
    }
    set({ attachments: [...draft.attachments, ...added] });
  }

  async function send() {
    setSending(true);
    setProblem("");
    // A card goes out as its title and its link, and nothing else of the file (MAIL-050).
    const links = cards.map((card) => `${card.name}\n${mailCardLink(window.location.origin, card.file)}`);
    const message = {
      mailbox: draft.from, send: draft.send, to: recipients(draft.to), cc: recipients(draft.cc), bcc: recipients(draft.bcc), subject: draft.subject,
      text: links.length ? `${draft.text.replace(/\s+$/, "")}\n\n${links.join("\n\n")}\n` : draft.text,
      attachments: draft.attachments.map(({ name, type, content }) => ({ name, type, content })),
      ...(draft.messages?.length ? { messages: draft.messages.map((entry) => entry.id) } : {}),
    };
    try {
      const outcome = draft.mode === "new" ? await mailApi.send(message)
        : draft.mode === "forward" ? await mailApi.forward({ ...message, message: draft.message! })
        : await mailApi.reply({ ...message, message: draft.message!, all: draft.mode === "replyAll" });
      onSent(outcome);
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      // Not answered in time: the same send id is kept, so trying again looks for the message before sending it.
      setRetry(code === "unavailable");
      setProblem(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  return <section className={`ml-composer ${small ? "small" : ""}`} role="dialog" aria-label={title}>
    <header className="ml-composer-bar">
      <h2>{title}</h2>
      <button type="button" onClick={() => setSmall(!small)} aria-label={t(small ? "mail.compose.restore" : "mail.compose.minimize")} title={t(small ? "mail.compose.restore" : "mail.compose.minimize")}><Minus size={18}/></button>
      <button type="button" onClick={() => onClose(true)} aria-label={t("mail.compose.saveClose")} title={t("mail.compose.saveClose")}><X size={18}/></button>
    </header>
    {!small && <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <div className="ml-field from"><span>{t("mail.compose.from")}</span><output aria-label={t("mail.compose.from")}>{mailbox.name ? `${mailbox.name} <${mailbox.address}>` : mailbox.address}</output></div>
      <label className="ml-field"><span>{t("mail.compose.to")}</span>
        <input aria-label={t("mail.compose.to")} value={draft.to} onChange={(event) => set({ to: event.target.value })} autoFocus={draft.mode !== "reply" && draft.mode !== "replyAll"}/>
        {!copies && <button type="button" className="ml-text-button" onClick={() => setCopies(true)}>{t("mail.compose.ccBcc")}</button>}
      </label>
      {copies && <>
        <label className="ml-field"><span>{t("mail.compose.cc")}</span><input value={draft.cc} onChange={(event) => set({ cc: event.target.value })}/></label>
        <label className="ml-field"><span>{t("mail.compose.bcc")}</span><input value={draft.bcc} onChange={(event) => set({ bcc: event.target.value })}/></label>
      </>}
      <label className="ml-field"><span className="ml-visually-hidden">{t("mail.compose.subject")}</span>
        <input value={draft.subject} placeholder={t("mail.compose.subject")} onChange={(event) => set({ subject: event.target.value })}/></label>
      <textarea className="ml-compose-text" aria-label={t("mail.compose.body")} value={draft.text} onChange={(event) => set({ text: event.target.value })}
        autoFocus={draft.mode === "reply" || draft.mode === "replyAll"}/>
      {draft.mode !== "new" && <p className="ml-muted ml-compose-note">{t(draft.mode === "forward" ? "mail.compose.forwardNote" : "mail.compose.quoteNote")}</p>}
      {draft.attachments.length > 0 && <ul className="ml-attachments composing" aria-label={t("mail.web.attachments")}>
        {draft.attachments.map((file, index) => <li key={`${file.name}-${index}`}>
          <span className="ml-file-name">{file.name}</span><span className="ml-muted">{new Intl.NumberFormat(locale, { style: "unit", unit: "kilobyte", maximumFractionDigits: 0 }).format(Math.max(1, file.size / 1024))}</span>
          <button type="button" className="ml-round small" aria-label={t("mail.compose.removeFile", { name: file.name })} title={t("mail.compose.removeFile", { name: file.name })}
            onClick={() => set({ attachments: draft.attachments.filter((_file, at) => at !== index) })}><X size={16}/></button>
        </li>)}
      </ul>}
      {draft.messages?.length ? <ul className="ml-attachments composing" aria-label={t("mail.compose.attachedMessages")}>
        {draft.messages.map((entry) => <li key={entry.id}>
          <Mail size={18} aria-hidden="true"/><span className="ml-file-name">{t("mail.compose.attachedMessage", { subject: entry.subject || t("mail.web.noSubject") })}</span>
          <button type="button" className="ml-round small" aria-label={t("mail.compose.removeFile", { name: entry.subject })} title={t("mail.compose.removeFile", { name: entry.subject })}
            onClick={() => set({ messages: draft.messages!.filter((other) => other.id !== entry.id) })}><X size={16}/></button>
        </li>)}
      </ul> : null}
      {cards.length > 0 && <ul className="ml-compose-cards" aria-label={t("mail.compose.cardFiles")}>
        {cards.map((card) => {
          const check = checks[card.file];
          const blocked = typeof check === "object" ? check.recipients.filter((recipient) => recipient.access === "no_access" || recipient.access === "unknown") : [];
          const outside = typeof check === "object" ? check.recipients.filter((recipient) => recipient.access === "outside") : [];
          const Icon = kindIcon(card.kind);
          return <li key={card.file}>
            <div className="ml-compose-card"><Icon size={20} aria-hidden="true" style={card.kind ? { color: describe(card.kind).color } : undefined}/><span className="ml-file-name">{card.name}</span>
              <button type="button" className="ml-round small" aria-label={t("mail.compose.removeCard", { name: card.name })} title={t("mail.compose.removeCard", { name: card.name })}
                onClick={() => set({ cards: cards.filter((other) => other.file !== card.file) })}><X size={16}/></button></div>
            {typeof check === "string" && <p className="ml-why">{check}</p>}
            {blocked.length > 0 && <p className="ml-card-warning" role="status"><CircleAlert size={16} aria-hidden="true"/>{t("mail.compose.cannotOpenFile", { addresses: blocked.map((recipient) => recipient.address).join(", ") })}</p>}
            {outside.length > 0 && <p className="ml-card-warning" role="status"><CircleAlert size={16} aria-hidden="true"/>{t("mail.compose.outside", { addresses: outside.map((recipient) => recipient.address).join(", ") })}</p>}
            {typeof check === "object" && check.share && (blocked.length > 0 || outside.length > 0) && <button type="button" className="ml-text-button" onClick={() => void share(card.file)}>{t("mail.compose.shareInDrive")}</button>}
          </li>;
        })}
      </ul>}
      {problem && <p className="ml-problem" role="alert">{problem}</p>}
      <footer className="ml-composer-actions">
        <button type="submit" className="ml-send" disabled={sending}>{t(sending ? "mail.compose.sending" : retry ? "mail.compose.tryAgain" : "mail.compose.send")}</button>
        <input ref={picker} type="file" multiple hidden onChange={(event) => { void attach(event.target.files); event.target.value = ""; }}/>
        <button type="button" className="ml-round" onClick={() => picker.current?.click()} aria-label={t("mail.compose.attach")} title={t("mail.compose.attach")}><Paperclip size={20}/></button>
        <button type="button" className="ml-round" onClick={() => setChoosing(true)} aria-label={t("mail.compose.insertFiles")} title={t("mail.compose.insertFiles")}><HardDrive size={20}/></button>
        <span className="ml-toolbar-gap"/>
        <button type="button" className="ml-round" onClick={() => onClose(false)} aria-label={t("mail.compose.discard")} title={t("mail.compose.discard")}><Trash2 size={20}/></button>
      </footer>
    </form>}
    {choosing && <FilePicker onClose={() => setChoosing(false)} onPick={(file) => {
      setChoosing(false);
      if (!cards.some((card) => card.file === file.id)) set({ cards: [...cards, { file: file.id, name: file.name, kind: file.kind }] });
    }}/>}
    {sharing && <ShareDialog file={sharing.file} files={sharing.files} onClose={() => { setSharing(undefined); setChecks({}); set({ cards: [...cards] }); }}/>}
  </section>;
}
