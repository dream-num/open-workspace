import { useEffect, useRef, useState, type FormEvent } from "react";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { createTimeService, dateOf, epochMilliseconds, instant } from "@open-workspace/intl/time";
import type { VacationReply } from "@open-workspace/mail-contracts/vacation";
import { mailApi } from "./api";
import "./vacation.css";

const time = createTimeService();
function formOf(reply: VacationReply, zone: string) {
  return {
    enabled: reply.enabled, subject: reply.subject ?? "", text: reply.text ?? "",
    start: reply.start ? dateOf(time.toLocal(reply.start, zone)) : "",
    end: reply.end ? dateOf(time.toLocal(instant(epochMilliseconds(reply.end) - 1), zone)) : "",
  };
}

export default function VacationDialog({ mailbox, zone, onClose }: { mailbox: string; zone: string; onClose(): void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState<VacationReply>();
  const [form, setForm] = useState<ReturnType<typeof formOf>>();
  const [error, setError] = useState(""), [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false), [reload, setReload] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    let active = true;
    setLoaded(undefined); setForm(undefined); setError(""); setStale(false);
    void mailApi.vacation(mailbox).then(reply => {
      if (active) { setLoaded(reply); setForm(formOf(reply, zone)); }
    }).catch(failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [mailbox, zone, reload]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!loaded || !form || saving || stale) return;
    setSaving(true); setError("");
    try {
      const saved = formOf(loaded, zone);
      // A program can set a precise instant. Editing the words preserves that instant until the owner changes its date.
      const changed = saved.start !== form.start || saved.end !== form.end || saved.text !== form.text || saved.subject !== form.subject;
      const start = saved.start === form.start ? loaded.start : form.start ? time.dayBounds(form.start, zone).start : undefined;
      const end = saved.end === form.end ? loaded.end : form.end ? time.dayBounds(form.end, zone).end : undefined;
      await mailApi.saveVacation({ mailbox, expectedState: loaded.state, enabled: form.enabled,
        ...(form.enabled && changed && { message: { start, end, subject: form.subject, text: form.text } }) });
      if (dialog.current?.open) onClose();
    } catch (failure) {
      setStale(failure instanceof CapabilityRefusal && failure.code === "conflict");
      setError(errorText(failure));
    } finally { setSaving(false); }
  }
  const blocked = loaded?.restriction === "active_filter";
  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-vacation-title"
    onCancel={event => { event.preventDefault(); if (!saving) onClose(); }}>
    <header><h2 id="ml-vacation-title">{t("mail.vacation.title")}</h2>
      <button type="button" className="ml-round" disabled={saving} aria-label={t("mail.web.dismiss")} onClick={onClose}><X size={20}/></button></header>
    <form onSubmit={save}>
      <div className="ml-vacation-body">
        {!form && !error && <LoadingBar label={t("mail.web.loading")}/>}
        {form && loaded && <>
          <p>{t("mail.vacation.recipient", { mailbox })}</p>
          {loaded.restriction && <p role="status">{t(loaded.restriction === "active_filter" ? "mail.vacation.filter" : "mail.vacation.rich")}</p>}
          <fieldset className="ml-vacation-mode" disabled={saving || stale || blocked}>
            <legend>{t("mail.vacation.title")}</legend>
            {[false, true].map(enabled => <label key={String(enabled)}><input type="radio" name="vacation-mode" checked={form.enabled === enabled}
              onChange={() => setForm({ ...form, enabled })}/>{t(enabled ? "mail.vacation.on" : "mail.vacation.off")}</label>)}
          </fieldset>
          <fieldset className="ml-vacation-fields" disabled={!form.enabled || saving || stale || Boolean(loaded.restriction)}>
            <legend>{t("mail.vacation.message")}</legend>
            <div className="ml-vacation-dates">
              <label>{t("mail.vacation.first")}<input type="date" value={form.start} max={form.end || undefined} onChange={event => setForm({ ...form, start: event.target.value })}/></label>
              <label>{t("mail.vacation.last")}<input type="date" value={form.end} min={form.start || undefined} onChange={event => setForm({ ...form, end: event.target.value })}/></label>
            </div>
            <span className="ml-vacation-zone">{t("mail.vacation.zone", { zone })}</span>
            <label>{t("mail.web.subject")}<input type="text" maxLength={511} value={form.subject} onChange={event => setForm({ ...form, subject: event.target.value })}/></label>
            <label>{t("mail.vacation.message")}<textarea rows={4} maxLength={2047} value={form.text} onChange={event => setForm({ ...form, text: event.target.value })}/></label>
          </fieldset>
        </>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>{(stale || (!loaded && error)) && <button type="button" className="ml-text-button" onClick={() => setReload(value => value + 1)}>{t("mail.vacation.reload")}</button>}
        <button type="button" className="ml-text-button" disabled={saving} onClick={onClose}>{t("mail.web.cancel")}</button>
        <button className="ml-filled" type="submit" disabled={!loaded || blocked || saving || stale}>{t("mail.vacation.save")}</button></footer>
    </form>
  </dialog>;
}
