import type { ChatMessage, ForwardInput, ForwardPreview, ForwardReceipt } from "@open-workspace/chat-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { RecipientPicker, recipientKey, useRecipientText } from "@open-workspace/client-core/people/RecipientPicker";
import { errorText } from "@open-workspace/client-core/shell";
import type { Recipient, RecipientRef } from "@open-workspace/core/recipient";
import { useRef, useState } from "react";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";
import { messageId } from "./local";

function reference(recipient: Recipient): RecipientRef {
  return recipient.kind === "me" ? { kind: "me", ...(recipient.id && { target: recipient.id }) } : { kind: recipient.kind, id: recipient.id! };
}

/** The read-only preview stays attached to the reviewed request, including an operation key retained across retries. */
export function ForwardDialog({ message, onClose }: { message: ChatMessage; onClose(): void }) {
  const t = useT();
  const labels = useRecipientText();
  const [chosen, choose] = useState<Recipient[]>([]);
  const [copies, setCopies] = useState<Record<string, string[]>>({});
  const [note, setNote] = useState("");
  const [review, setReview] = useState<{ input: ForwardInput; shown: ForwardPreview; operation: string }>();
  const [receipt, setReceipt] = useState<ForwardReceipt>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  async function submit() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      if (!review) {
        const input: ForwardInput = { conversation: message.conversation, message: message.id, ...(note && { note }),
          recipients: chosen.map(person => ({ recipient: reference(person), copies: copies[recipientKey(person)] ?? [] })) };
        setReview({ input, shown: await chatApi.previewForward(input), operation: messageId() });
      } else {
        setReceipt(await chatApi.forward({ ...review.input, preview: review.shown.preview, operation: review.operation }));
      }
    } catch (failure) {
      if (failure instanceof CapabilityRefusal && failure.code === "conflict") setReview(undefined);
      setError(errorText(failure));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  function toggle(person: Recipient, file: string) {
    const key = recipientKey(person);
    setCopies(old => {
      const selected = old[key] ?? [];
      return { ...old, [key]: selected.includes(file) ? selected.filter(id => id !== file) : [...selected, file] };
    });
  }
  async function grantForDestination(conversationId: string, fileId: string) {
    if (!review || busy) return;
    setBusy(true);
    setError("");
    try {
      await chatApi.setFileAccess(conversationId, fileId, "viewer", "conversation");
      setReview({ ...review, shown: await chatApi.previewForward(review.input) });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title={t("chat.forward.action")} onClose={onClose} className="ch-forward">
    {review ? review.shown.destinations.map((dest, index) => <section key={JSON.stringify(dest.recipient)} aria-label={dest.name}>
      <h3>{dest.name}</h3>
      {receipt ? <p role="status">{t(`chat.forward.${receipt.deliveries[index].state}`)}</p> : <>
        {dest.originalAuthor && <p className="ch-forward-origin" dir="auto">{dest.originalAuthor}</p>}
        {dest.refusal ? <p role="alert">{t(`chat.forward.refusal.${dest.refusal}`)}</p> : <p className="ch-forward-text" dir="auto">{dest.text}</p>}
        {dest.files.map(file => file.mode === "copy" ? <p key={file.id}>{t("chat.forward.fileCopy", { file: file.name })}</p>
          : !file.allCanOpen && (
            <p key={file.id} className="ch-forward-access">
              <span>{file.cannotOpen ? t("chat.forward.cannotOpen", { file: file.name, count: file.cannotOpen }) : `${file.name} · ${t("chat.forward.restricted")}`}</span>
              {dest.conversationId && file.canShare && (
                <button type="button" className="text-button" disabled={busy} onClick={() => void grantForDestination(dest.conversationId!, file.id)}>
                  {t("chat.forward.grantViewer")}
                </button>
              )}
            </p>
          ))}
      </>}
    </section>) : <>
      <RecipientPicker autoFocus label={t("chat.forward.recipients")} chosen={chosen} purpose="forward" from={message.conversation} message={message.id}
        disabled={busy} onPick={person => choose([...chosen, person])} onRemove={person => {
          const key = recipientKey(person);
          choose(chosen.filter(entry => recipientKey(entry) !== key));
          setCopies(old => { const next = { ...old }; delete next[key]; return next; });
        }}/>
      <label className="ch-label">{t("chat.forward.note")}<textarea disabled={busy} maxLength={4096} value={note} onChange={event => setNote(event.target.value)}/></label>
      {chosen.filter(person => person.target?.can.files).flatMap(person => message.files.filter(file => file.state === "ok" && file.name).map(file =>
        <label className="ch-check" key={JSON.stringify([recipientKey(person), file.id])}><input type="checkbox" disabled={busy} checked={Boolean(copies[recipientKey(person)]?.includes(file.id))}
          onChange={() => toggle(person, file.id)}/>{t("chat.forward.copy", { name: labels.name(person), file: file.name! })}</label>))}
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="dialog-actions">
      {!receipt && review && <button type="button" className="text-button" disabled={busy} onClick={() => { setReview(undefined); setError(""); }}>{t("chat.forward.edit")}</button>}
      <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t(receipt ? "chat.done" : "chat.cancel")}</button>
      {!receipt && <button type="button" className="text-button" disabled={busy || !chosen.length || review?.shown.destinations.some(dest => dest.refusal)} onClick={() => void submit()}>
        {t(review ? "chat.forward.send" : "chat.forward.preview")}</button>}
    </div>
  </Dialog>;
}
