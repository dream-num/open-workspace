import { useRef, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Minus, Paperclip, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { MAIL_ATTACHMENTS_LIMIT, type Mailbox, type SendOutcome } from "@open-workspace/mail-contracts";
import { base64Of, mailApi } from "./api";
import type { Draft } from "./drafts";

/*
 * The composer, after Gmail's (docs/ui/mail.md): 600px wide at the bottom right, a 40px title bar with Minimize and
 * Save & close, the fields, and Send on #0b57d0 with Attach and Discard in the bottom bar. It always shows the address
 * the message goes from, which is the mailbox it was started in and never changes (MAIL-023). A send that did not
 * answer in time is tried again with the same send id, so it never goes twice (MAIL-021). Formatting, Drive, emoji
 * and the other tools of Gmail's bar are not offered: Web Mail sends text until E4.
 */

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
    const message = {
      mailbox: draft.from, send: draft.send, to: recipients(draft.to), cc: recipients(draft.cc), bcc: recipients(draft.bcc), subject: draft.subject, text: draft.text,
      attachments: draft.attachments.map(({ name, type, content }) => ({ name, type, content })),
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
        <input value={draft.to} onChange={(event) => set({ to: event.target.value })} autoFocus={draft.mode !== "reply" && draft.mode !== "replyAll"}/>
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
      {problem && <p className="ml-problem" role="alert">{problem}</p>}
      <footer className="ml-composer-actions">
        <button type="submit" className="ml-send" disabled={sending}>{t(sending ? "mail.compose.sending" : retry ? "mail.compose.tryAgain" : "mail.compose.send")}</button>
        <input ref={picker} type="file" multiple hidden onChange={(event) => { void attach(event.target.files); event.target.value = ""; }}/>
        <button type="button" className="ml-round" onClick={() => picker.current?.click()} aria-label={t("mail.compose.attach")} title={t("mail.compose.attach")}><Paperclip size={20}/></button>
        <span className="ml-toolbar-gap"/>
        <button type="button" className="ml-round" onClick={() => onClose(false)} aria-label={t("mail.compose.discard")} title={t("mail.compose.discard")}><Trash2 size={20}/></button>
      </footer>
    </form>}
  </section>;
}
