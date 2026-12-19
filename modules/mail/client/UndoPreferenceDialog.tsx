import { useEffect, useRef, useState } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { mailUndoSeconds, type MailUndoPreference, type MailUndoSeconds } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./vacation.css";

export default function UndoPreferenceDialog({ workspace, member, onClose }: { workspace: string; member: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const sessionChanged = t("mail.undo.sessionChanged");
  const [saved, setSaved] = useState<MailUndoPreference>(), [seconds, setSeconds] = useState<MailUndoSeconds | null>(null);
  const [reload, setReload] = useState(0), [saving, setSaving] = useState(false);
  const [error, setError] = useState(""), [stale, setStale] = useState(false);
  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    let active = true;
    setSaved(undefined); setError(""); setStale(false);
    void mailApi.undoPreference().then(value => {
      if (!active) return;
      if (value.workspace !== workspace || value.member !== member) { setError(sessionChanged); return; }
      setSaved(value); setSeconds(value.lockedReason ? null : value.personalSeconds);
    }, failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [reload, workspace, member, sessionChanged]);
  async function save() {
    if (!saved || saving || saved.lockedReason || stale) return;
    setSaving(true); setError("");
    try {
      await mailApi.setUndoPreference(seconds, saved);
      if (dialog.current?.open) onClose();
    } catch (failure) {
      setStale(failure instanceof CapabilityRefusal && (failure.code === "conflict" || failure.code === "forbidden"));
      setError(errorText(failure));
    } finally { setSaving(false); }
  }
  return <dialog ref={dialog} className="ml-dialog ml-vacation ml-undo-preference" aria-labelledby="ml-undo-pref-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header><h2 id="ml-undo-pref-title">{t("mail.undo.title")}</h2>
      <button type="button" className="ml-round" disabled={saving} onClick={onClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="ml-vacation-body">
        <p id="ml-undo-pref-help">{t("mail.undo.help")}</p>
        {!saved && !error && <LoadingBar label={t("mail.web.loading")}/>}
        {saved && <div className="ml-vacation-fields"><label>{t("mail.undo.period")}
          <SelectControl value={seconds ?? ""} disabled={saving || stale || !!saved.lockedReason} aria-describedby="ml-undo-pref-help"
            onChange={event => setSeconds(mailUndoSeconds.find(value => String(value) === event.target.value) ?? null)}>
            <option value="">{t("mail.undo.inherit", { seconds: saved.organizationSeconds })}</option>
            {mailUndoSeconds.map(value => <option key={value} value={value}>{t("mail.undo.seconds", { seconds: value })}</option>)}
          </SelectControl></label></div>}
        {saved?.lockedReason && <p>{t("mail.undo.locked", { reason: saved.lockedReason })}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>{(stale || (!saved && error)) && <button type="button" className="ml-text-button" onClick={() => setReload(value => value + 1)}>{t("mail.vacation.reload")}</button>}
        <button type="button" className="ml-text-button" disabled={saving} onClick={onClose}>{t("mail.web.cancel")}</button>
        <button type="submit" className="ml-filled" disabled={!saved || saving || stale || !!saved.lockedReason || seconds === saved.personalSeconds}>{t("mail.vacation.save")}</button></footer>
    </form>
  </dialog>;
}
