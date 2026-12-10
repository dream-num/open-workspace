import { useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from "react";
import type { Availability } from "@open-workspace/core/capability";
import type { AddressBookEntry } from "@open-workspace/core/address-book";
import { PeopleList, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { searchAddressBook } from "@open-workspace/client-core/people/directory";
import { WritingHelp } from "./WritingHelp";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { describe } from "@open-workspace/client-core/apps";
import { isContainer, isTrashed, type WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, ShareDialog } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import { CircleAlert, HardDrive, Mail, Minus, Paperclip, Search, Trash2, Users, X } from "@open-workspace/client-core/ui/icons";
import { MAIL_ADDRESS, MAIL_ATTACHMENTS_LIMIT, renderMailMergeTemplate, type Mailbox, type MailBulkRecipient, type MailBulkSendOutcome, type MailCardCheck, type SendOutcome } from "@open-workspace/mail-contracts";
import { base64Of, mailApi } from "./api";
import { kindIcon } from "./cards";
import { draftText, type Draft } from "./drafts";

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
 *
 * E2: where the mailbox's provider keeps drafts, what is written goes into the mailbox's Drafts as one types, a moment
 * after the last change, as Gmail's does, and the bar says "Saving…" and "Draft saved". A file goes up once and is then
 * named by its blobId. Sent, the draft leaves the Drafts; discarded, it is thrown away there.
 */

/** How long after the last change a draft is saved: Gmail saves while one writes, a moment after typing stops. */
const SAVE_AFTER_MS = 1500;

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

export interface ComposerHandle {
  saveAndClose(): Promise<boolean>;
}

export function Composer({ draft, mailbox, visible, writing, outboundLimit, legalSignature, ref, onChange, onClose, onSent, onBulkSent, recipients }: {
  draft: Draft; mailbox: Mailbox; visible: boolean; writing?: Availability; outboundLimit?: number; legalSignature?: string;
  ref: Ref<ComposerHandle>; onChange: (draft: Draft) => void; onClose: (keep: boolean, finished: Draft) => void; onSent: (outcome: SendOutcome) => void;
  onBulkSent?: (outcome: MailBulkSendOutcome) => void;
  recipients: (text: string) => string[];
}) {
  // E2: whether this mailbox's provider keeps drafts, and how the last save went.
  const keeps = mailbox.abilities?.some((entry) => entry.ability === "drafts" && entry.available) ?? false;
  const [saved, setSaved] = useState<"saving" | "saved" | { problem: string }>();
  const latest = useRef(draft);
  const saving = useRef<Promise<Draft | undefined>>(Promise.resolve(undefined));
  // Once it is being sent or thrown away, nothing saves it again.
  const done = useRef(false);
  const finishing = useRef<{ keep: boolean; result: Promise<boolean> } | undefined>(undefined);
  const [closing, setClosing] = useState(false);
  const written = (shown: Draft) => Boolean(shown.to.trim() || shown.cc.trim() || shown.bcc.trim() || shown.subject.trim() || shown.text.trim() || shown.attachments.length || shown.cards?.length || shown.messages?.length || shown.id);
  /** Writes the draft as it is now to the mailbox's Drafts, after any save under way; answers it with its new id and files. */
  const save = () => {
    saving.current = saving.current.catch(() => undefined).then(async () => {
      const now = latest.current;
      if (!keeps || done.current || (now.synced && !now.messages?.length) || !written(now)) return now;
      setSaved("saving");
      try {
        const pending = now.attachments.filter((file) => file.content !== undefined && !file.blobId);
        const answer = await mailApi.saveDraft({
          mailbox: now.from, ...(now.id ? { draft: now.id } : {}), to: recipients(now.to), cc: recipients(now.cc), bcc: recipients(now.bcc), subject: now.subject, text: draftText(now, window.location.origin),
          attachments: pending.map(({ name, type, content }) => ({ name, type, content: content! })), keep: now.attachments.flatMap((file) => file.blobId ? [file.blobId] : []),
          ...(now.messages?.length ? { messages: now.messages.map(entry => entry.id) } : {}),
          ...(!now.id && (now.mode === "reply" || now.mode === "replyAll") && now.message ? { reply: now.message } : {}),
        });
        // Replacing an IMAP or Gmail message gives every part a new provider ID, including retained files.
        const uploaded = [...now.attachments.filter(file => file.blobId), ...pending];
        const current = latest.current;
        const attachments = current.attachments.map((file) => {
          const savedFile = answer.draft.attachments[uploaded.indexOf(file)];
          return savedFile ? { ...file, blobId: savedFile.blobId } : file;
        });
        // A forwarded original becomes a file of the provider draft on the first successful save.
        const messages = [];
        for (const entry of current.messages ?? []) {
          const index = now.messages?.indexOf(entry) ?? -1;
          const file = index < 0 ? undefined : answer.draft.attachments[uploaded.length + index];
          if (file) attachments.push(file);
          else messages.push(entry);
        }
        const next: Draft = { ...current, id: answer.draft.id, synced: current === now && !messages.length, attachments, messages: messages.length ? messages : undefined };
        latest.current = next;
        if (!done.current) onChange(next);
        setSaved(next.synced ? "saved" : undefined);
        return next;
      } catch (failure) {
        setSaved({ problem: errorText(failure) });
        return undefined;
      }
    });
    return saving.current;
  };
  const changed = `${draft.to}|${draft.cc}|${draft.bcc}|${draft.subject}|${draft.text}|${draft.attachments.map((file) => `${file.name}:${file.size}`).join(",")}`;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!keeps) return;
    const timer = window.setTimeout(() => { if (!finishing.current) void save(); }, SAVE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [changed, draft.cards, draft.messages, keeps]);
  const t = useT();
  const locale = useLocale();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");
  const [retry, setRetry] = useState(false);
  const [small, setSmall] = useState(false);
  const [copies, setCopies] = useState(Boolean(draft.cc || draft.bcc));
  const [acField, setAcField] = useState<"to" | "cc" | "bcc" | null>(null);
  const [acResults, setAcResults] = useState<AddressBookEntry[]>([]);
  const [acActive, setAcActive] = useState(0);
  const acToken = acField ? (draft[acField].split(/[,;]/).at(-1) ?? "").trim() : "";
  useEffect(() => {
    setAcResults([]);
    if (!acField || !acToken) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void searchAddressBook({ query: acToken, sources: ["directory", "contact", "other", "external", "group", "label"], limit: 10 })
        .then(({ results }) => {
          if (live) {
            setAcResults(results.filter(entry => Boolean(entry.email || (entry.kind === "label" && entry.memberEmails?.length))));
            setAcActive(0);
          }
        }, () => { if (live) setAcResults([]); });
    }, 120);
    return () => { live = false; window.clearTimeout(timer); };
  }, [acField, acToken]);
  function pickAddressEntry(field: "to" | "cc" | "bcc", entry: PickerEntry) {
    const added = entry.kind === "label" ? (entry.memberEmails ?? []) : entry.email ? [entry.email] : [];
    if (!added.length) return;
    const parts = draft[field].split(/[,;]/).slice(0, -1).map(s => s.trim()).filter(Boolean);
    const next = [...parts, ...added].join(", ");
    set({ [field]: next });
    setAcResults([]);
  }
  function onAddressKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!acField || !acResults.length || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setAcActive((acActive + (event.key === "ArrowDown" ? 1 : acResults.length - 1)) % acResults.length);
    } else if (event.key === "Enter" && acResults[acActive]) {
      event.preventDefault();
      pickAddressEntry(acField, acResults[acActive] as PickerEntry);
    } else if (event.key === "Escape") {
      setAcResults([]);
    }
  }
  const picker = useRef<HTMLInputElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [checks, setChecks] = useState<Record<string, MailCardCheck | string>>({});
  const [sharing, setSharing] = useState<{ file: WorkspaceFile; files: WorkspaceFile[] }>();
  const [mergeMode, setMergeMode] = useState(false);
  const [mergeRows, setMergeRows] = useState<{ address: string; name: string; company: string }[]>([{ address: "", name: "", company: "" }]);
  const [mergePreview, setMergePreview] = useState(0);
  const [csvText, setCsvText] = useState("");
  const effectiveLimit = outboundLimit && outboundLimit > 0 ? outboundLimit : MAIL_ATTACHMENTS_LIMIT;
  const cards = draft.cards ?? [];
  const everyone = mergeMode ? mergeRows.map(row => row.address.trim()).filter(Boolean) : [...recipients(draft.to), ...recipients(draft.cc), ...recipients(draft.bcc)];
  const asked = `${cards.map((card) => card.file).join(",")}|${everyone.join(",")}`;
  // Who may open each card, asked again a moment after the recipients or the cards change (MAIL-050).
  useEffect(() => {
    if (!visible || !cards.length || !everyone.length) { setChecks({}); return; }
    let current = true;
    const timer = window.setTimeout(() => {
      void Promise.all(cards.map(async (card) => [card.file, await mailApi.cardCheck(draft.from, card.file, everyone).catch((failure: unknown) => errorText(failure))] as const))
        .then((found) => { if (current) setChecks(Object.fromEntries(found)); });
    }, 400);
    return () => { current = false; window.clearTimeout(timer); };
  }, [asked, draft.from, visible]);
  async function share(file: string) {
    const files = await listFiles();
    const found = files.find((entry) => entry.id === file);
    if (found) setSharing({ file: found, files });
  }
  const set = (change: Partial<Draft>) => {
    if (finishing.current || sending) return;
    latest.current = { ...latest.current, ...change, synced: false };
    onChange(latest.current);
  };
  function finish(keep: boolean): Promise<boolean> {
    if (finishing.current) return finishing.current.keep === keep ? finishing.current.result : Promise.resolve(false);
    if (sending || done.current) return Promise.resolve(false);
    setClosing(true);
    if (!keep) done.current = true;
    const result = (async () => {
      try {
        if (keep) {
          const stored = await save();
          if (!stored) return false;
          done.current = true;
        } else {
          // An in-flight creation may be the first operation to return this provider's draft ID.
          await saving.current;
          if (latest.current.id) await mailApi.discardDraft(latest.current.from, latest.current.id);
        }
        onClose(keep, latest.current);
        return true;
      } catch (failure) {
        done.current = false;
        onChange(latest.current);
        setProblem(errorText(failure));
        return false;
      } finally {
        finishing.current = undefined;
        setClosing(false);
      }
    })();
    finishing.current = { keep, result };
    return result;
  }
  useImperativeHandle(ref, () => ({ saveAndClose: () => finish(true) }));
  const title = draft.subject.trim() || t(`mail.compose.title.${draft.mode}`);
  const weight = draft.attachments.reduce((sum, file) => sum + file.size, 0);

  async function attach(files: FileList | null) {
    if (!files?.length) return;
    const added = [];
    let total = weight;
    for (const file of Array.from(files)) {
      total += file.size;
      if (total > effectiveLimit) { setProblem(t("mail.compose.tooLarge", { megabytes: Math.round(effectiveLimit / 1024 / 1024) })); break; }
      added.push({ name: file.name, type: file.type || "application/octet-stream", size: file.size, content: await base64Of(file) });
    }
    set({ attachments: [...draft.attachments, ...added] });
  }

  function importMergeCsv() {
    const parsed = csvText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
      const [address = "", name = "", company = ""] = line.split(",").map(cell => cell.trim());
      return { address, name, company };
    }).filter(row => row.address.includes("@"));
    if (parsed.length) {
      setMergeRows(parsed);
      setMergePreview(0);
      setCsvText("");
    }
  }

  async function send() {
    if (finishing.current || sending || done.current) return;
    const invalid = everyone.find(address => !MAIL_ADDRESS.test(address));
    if (invalid) {
      setProblem(t("mail.compose.invalidRecipient", { address: invalid }));
      return;
    }
    setSending(true);
    setProblem("");
    if (mergeMode) {
      const batch: MailBulkRecipient[] = mergeRows
        .map(row => ({
          address: row.address.trim(),
          fields: { ...(row.name.trim() ? { name: row.name.trim() } : {}), ...(row.company.trim() ? { company: row.company.trim() } : {}) },
        }))
        .filter(row => row.address.length > 0);
      if (!batch.length) { setProblem(t("mail.merge.needRecipient")); setSending(false); return; }
      done.current = true;
      try {
        const outcome = await mailApi.bulkSend({
          mailbox: draft.from,
          send: draft.send,
          subject: draft.subject,
          text: draft.text,
          ...(draft.cards?.length ? { textSuffix: draftText({ text: "", cards: draft.cards }, window.location.origin) } : {}),
          recipients: batch,
          ...(draft.attachments.length ? { attachments: draft.attachments.flatMap(({ name, type, content }) => content !== undefined ? [{ name, type, content }] : []) } : {}),
        });
        onBulkSent?.(outcome);
      } catch (failure) {
        done.current = false;
        setProblem(errorText(failure));
      } finally {
        setSending(false);
      }
      return;
    }
    // A draft opened again from the Drafts is sent as it is kept there, once it holds what is on screen; any other
    // waits for a save under way, so that the draft it names is the one in the Drafts.
    const kept = draft.mode === "draft" ? await save() : await saving.current;
    if (draft.mode === "draft" && !kept) { setSending(false); return; }
    done.current = true;
    const ready = latest.current;
    const message = {
      mailbox: draft.from, send: draft.send, to: recipients(draft.to), cc: recipients(draft.cc), bcc: recipients(draft.bcc), subject: draft.subject,
      text: draftText(draft, window.location.origin),
      // Files the page holds go with the message; the draft's own, which only the provider holds, are kept by blobId.
      attachments: ready.attachments.flatMap(({ name, type, content }) => content !== undefined ? [{ name, type, content }] : []),
      ...(ready.messages?.length ? { messages: ready.messages.map((entry) => entry.id) } : {}),
      ...(ready.id ? { draft: ready.id, keep: ready.attachments.flatMap((file) => file.content === undefined && file.blobId ? [file.blobId] : []) } : {}),
    };
    try {
      const outcome = draft.mode === "draft" && kept?.id ? await mailApi.sendDraft(draft.from, kept.id, draft.send)
        : draft.mode === "new" || draft.mode === "draft" ? await mailApi.send(message)
        : draft.mode === "forward" ? await mailApi.forward({ ...message, message: draft.message! })
        : await mailApi.reply({ ...message, message: draft.message!, all: draft.mode === "replyAll" });
      onSent(outcome);
    } catch (failure) {
      done.current = false;
      const code = (failure as { code?: string }).code;
      // Not answered in time: the same send id is kept, so trying again looks for the message before sending it.
      setRetry(code === "unavailable");
      setProblem(errorText(failure));
    } finally {
      setSending(false);
    }
  }

  // Browser history can temporarily visit a different mailbox while this draft still has a provider write.
  if (!visible) return null;
  return <section className={`ml-composer ${small ? "small" : ""}`} role="dialog" aria-label={title} aria-busy={closing || sending} inert={closing || sending}>
    <header className="ml-composer-bar">
      <h2>{title}</h2>
      <button type="button" onClick={() => setSmall(!small)} aria-label={t(small ? "mail.compose.restore" : "mail.compose.minimize")} title={t(small ? "mail.compose.restore" : "mail.compose.minimize")}><Minus size={18}/></button>
      <button type="button" onClick={() => void finish(true)} aria-label={t("mail.compose.saveClose")} title={t("mail.compose.saveClose")}><X size={18}/></button>
    </header>
    {!small && <div className="ml-compose-fields">
      <div className="ml-field from"><span>{t("mail.compose.from")}</span><output aria-label={t("mail.compose.from")}>{mailbox.name ? `${mailbox.name} <${mailbox.address}>` : mailbox.address}</output>
        {draft.mode === "new" && <button type="button" className="ml-text-button" aria-pressed={mergeMode} onClick={() => setMergeMode(value => !value)}>
          <Users size={20} aria-hidden="true"/>{t(mergeMode ? "mail.merge.standardMode" : "mail.merge.toggle")}
        </button>}
      </div>
      {!mergeMode && <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
        <label className="ml-field"><span>{t("mail.compose.to")}</span>
          <input aria-label={t("mail.compose.to")} value={draft.to} autoComplete="off"
            onFocus={() => setAcField("to")} onBlur={() => setAcField(null)}
            onChange={(event) => { set({ to: event.target.value }); setAcField("to"); }}
            onKeyDown={onAddressKeyDown}
            autoFocus={draft.mode !== "reply" && draft.mode !== "replyAll"}/>
          {!copies && <button type="button" className="ml-text-button" onClick={() => setCopies(true)}>{t("mail.compose.ccBcc")}</button>}
        </label>
        {acField === "to" && acResults.length > 0 && <div className="pp-popup">
          <PeopleList id="ml-to-ac" label={t("mail.compose.to")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
            onPick={(entry) => pickAddressEntry("to", entry)} onActive={setAcActive}/>
        </div>}
      </div>}
      {!mergeMode && copies && <>
        <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
          <label className="ml-field"><span>{t("mail.compose.cc")}</span><input value={draft.cc} autoComplete="off" onKeyDown={onAddressKeyDown} onFocus={() => setAcField("cc")} onBlur={() => setAcField(null)} onChange={(event) => { set({ cc: event.target.value }); setAcField("cc"); }}/></label>
          {acField === "cc" && acResults.length > 0 && <div className="pp-popup">
            <PeopleList id="ml-cc-ac" label={t("mail.compose.cc")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
              onPick={(entry) => pickAddressEntry("cc", entry)} onActive={setAcActive}/>
          </div>}
        </div>
        <div className="pp-field" style={{ display: "block", minWidth: 0 }}>
          <label className="ml-field"><span>{t("mail.compose.bcc")}</span><input value={draft.bcc} autoComplete="off" onKeyDown={onAddressKeyDown} onFocus={() => setAcField("bcc")} onBlur={() => setAcField(null)} onChange={(event) => { set({ bcc: event.target.value }); setAcField("bcc"); }}/></label>
          {acField === "bcc" && acResults.length > 0 && <div className="pp-popup">
            <PeopleList id="ml-bcc-ac" label={t("mail.compose.bcc")} results={acResults as PickerEntry[]} active={acActive} showSourceBadge
              onPick={(entry) => pickAddressEntry("bcc", entry)} onActive={setAcActive}/>
          </div>}
        </div>
      </>}
      {mergeMode && <section className="ml-merge-box" aria-label={t("mail.merge.title")}>
        <p className="ml-muted">{t("mail.merge.help")}</p>
        <div className="ml-merge-rows">
          {mergeRows.map((row, index) => <div key={index} className="ml-merge-row">
            <input aria-label={t("mail.merge.emailColumn")} placeholder={t("mail.merge.emailPlaceholder")} value={row.address}
              onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, address: event.target.value } : entry))}/>
            <input aria-label={t("mail.merge.nameColumn")} placeholder={t("mail.merge.namePlaceholder")} value={row.name}
              onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, name: event.target.value } : entry))}/>
            <input aria-label={t("mail.merge.companyColumn")} placeholder={t("mail.merge.companyPlaceholder")} value={row.company}
              onChange={event => setMergeRows(rows => rows.map((entry, at) => at === index ? { ...entry, company: event.target.value } : entry))}/>
            {mergeRows.length > 1 && <button type="button" className="ml-round small" aria-label={t("mail.merge.removeRow")}
              onClick={() => { setMergeRows(rows => rows.filter((_entry, at) => at !== index)); setMergePreview(0); }}><X size={14}/></button>}
          </div>)}
        </div>
        <div className="ml-merge-controls">
          <button type="button" className="ml-text-button" onClick={() => setMergeRows(rows => [...rows, { address: "", name: "", company: "" }])}>{t("mail.merge.addRecipient")}</button>
          <details className="ml-merge-csv"><summary>{t("mail.merge.importCsv")}</summary>
            <textarea rows={2} value={csvText} placeholder={t("mail.merge.csvPlaceholder")} onChange={event => setCsvText(event.target.value)}/>
            <button type="button" className="ml-outlined" onClick={importMergeCsv}>{t("mail.merge.applyCsv")}</button>
          </details>
        </div>
        {mergeRows[mergePreview]?.address && <div className="ml-merge-preview" aria-label={t("mail.merge.preview")}>
          <header>
            <strong>{t("mail.merge.preview")}</strong>
            {mergeRows.length > 1 && <select aria-label={t("mail.merge.previewRecipient")} value={mergePreview} onChange={event => setMergePreview(Number(event.target.value))}>
              {mergeRows.map((row, index) => <option key={index} value={index}>{row.address || `#${index + 1}`}</option>)}
            </select>}
          </header>
          <p><strong>{t("mail.compose.subject")}:</strong> {renderMailMergeTemplate(draft.subject, { name: mergeRows[mergePreview].name, company: mergeRows[mergePreview].company })}</p>
          <pre>{draftText({ ...draft, text: renderMailMergeTemplate(draft.text, { name: mergeRows[mergePreview].name, company: mergeRows[mergePreview].company }) }, window.location.origin)}</pre>
        </div>}
      </section>}
      <label className="ml-field"><span className="ml-visually-hidden">{t("mail.compose.subject")}</span>
        <input value={draft.subject} placeholder={t("mail.compose.subject")} onChange={(event) => set({ subject: event.target.value })}/></label>
      <textarea className="ml-compose-text" aria-label={t("mail.compose.body")} value={draft.text} onChange={(event) => set({ text: event.target.value })}
        autoFocus={draft.mode === "reply" || draft.mode === "replyAll"}/>
      {draft.mode !== "new" && <p className="ml-muted ml-compose-note">{t(draft.mode === "forward" ? "mail.compose.forwardNote" : "mail.compose.quoteNote")}</p>}
      {legalSignature && <div className="ml-legal-preview" aria-label={t("mail.legal.noticeTitle")}>
        <strong>{t("mail.legal.noticeTitle")}</strong>
        <p>{legalSignature}</p>
      </div>}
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
        <button type="button" className="ml-send" disabled={sending} onClick={() => void send()}>{t(sending ? "mail.compose.sending" : retry ? "mail.compose.tryAgain" : mergeMode ? "mail.merge.sendAll" : "mail.compose.send")}</button>
        <WritingHelp key={JSON.stringify([draft.send, draft.from, draft.text, changed, writing?.state])}
          availability={writing} mailbox={draft.from} body={draft.text} subject={draft.subject} recipients={everyone}
          replace={text => { if (latest.current.send === draft.send && latest.current.text === draft.text) set({ text }); }}
          insert={text => set({ text: draft.text ? text + (draft.text.startsWith("\n") ? "" : "\n\n") + draft.text : text })}/>
        <input ref={picker} type="file" multiple hidden onChange={(event) => { void attach(event.target.files); event.target.value = ""; }}/>
        <button type="button" className="ml-round" onClick={() => picker.current?.click()} aria-label={t("mail.compose.attach")} title={t("mail.compose.attach")}><Paperclip size={20}/></button>
        <button type="button" className="ml-round" onClick={() => setChoosing(true)} aria-label={t("mail.compose.insertFiles")} title={t("mail.compose.insertFiles")}><HardDrive size={20}/></button>
        <span className="ml-toolbar-gap"/>
        {saved && <span className="ml-muted ml-saved" role="status">{saved === "saving" ? t("mail.compose.saving") : saved === "saved" ? t("mail.compose.saved") : t("mail.compose.notSaved", { reason: saved.problem })}</span>}
        <button type="button" className="ml-round" onClick={() => void finish(false)} aria-label={t("mail.compose.discard")} title={t("mail.compose.discard")}><Trash2 size={20}/></button>
      </footer>
    </div>}
    {choosing && <FilePicker onClose={() => setChoosing(false)} onPick={(file) => {
      setChoosing(false);
      if (!cards.some((card) => card.file === file.id)) set({ cards: [...cards, { file: file.id, name: file.name, kind: file.kind }] });
    }}/>}
    {sharing && <ShareDialog file={sharing.file} files={sharing.files} onClose={() => { setSharing(undefined); setChecks({}); set({ cards: [...cards] }); }}/>}
  </section>;
}
