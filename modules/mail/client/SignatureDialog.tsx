import { useEffect, useRef, useState } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import type { SenderSignature } from "@open-workspace/mail-contracts/signature";
import { mailApi } from "./api";
import "./vacation.css";

export default function SignatureDialog({ mailbox, onClose }: { mailbox: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [saved, setSaved] = useState<SenderSignature>(), [text, setText] = useState("");
  const [reload, setReload] = useState(0), [saving, setSaving] = useState(false);
  const [error, setError] = useState(""), [stale, setStale] = useState(false);
  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    let active = true;
    setSaved(undefined); setError(""); setStale(false);
    void mailApi.signature(mailbox).then(value => {
      if (active) { setSaved(value); setText(value.text); }
    }, failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [mailbox, reload]);
  async function save() {
    if (!saved || saving || stale) return;
    setSaving(true); setError("");
    try {
      await mailApi.saveSignature({ mailbox, expectedState: saved.state, text });
      if (dialog.current?.open) onClose();
    } catch (failure) {
      setStale(failure instanceof CapabilityRefusal && failure.code === "conflict");
      setError(errorText(failure));
    } finally { setSaving(false); }
  }
  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-signature-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header><h2 id="ml-signature-title">{t("mail.signature.title")}</h2>
      <button type="button" className="ml-round" disabled={saving} onClick={onClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="ml-vacation-body">
        <p>{t("mail.signature.help", { mailbox })}</p>
        {!saved && !error && <LoadingBar label={t("mail.web.loading")}/>}
        {saved && <div className="ml-vacation-fields"><label>{t("mail.signature.text")}
          <textarea value={text} rows={4} maxLength={2047} disabled={saving || stale} onChange={event => setText(event.target.value)}/></label></div>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>{(stale || (!saved && error)) && <button type="button" className="ml-text-button" onClick={() => setReload(value => value + 1)}>{t("mail.vacation.reload")}</button>}
        <button type="button" className="ml-text-button" disabled={saving} onClick={onClose}>{t("mail.web.cancel")}</button>
        <button type="submit" className="ml-filled" disabled={!saved || saving || stale || text === saved.text}>{t("mail.vacation.save")}</button></footer>
    </form>
  </dialog>;
}
