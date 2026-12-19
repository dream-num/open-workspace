import { useEffect, useRef, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { MailBlockedAction, MailBlockedSender } from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./vacation.css";

export default function BlockedSendersDialog({ mailbox, onClose, onChanged }: { mailbox: string; onClose(): void; onChanged?: () => void }) {
  const t = useT(), dialog = useRef<HTMLDialogElement>(null);
  const [senders, setSenders] = useState<MailBlockedSender[]>();
  const [entry, setEntry] = useState("");
  const [action, setAction] = useState<MailBlockedAction>("spam");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const element = dialog.current; element?.showModal();
    return () => element?.close();
  }, []);

  const load = () => {
    setError("");
    void mailApi.blockedSenders().then(setSenders, failure => setError(errorText(failure)));
  };
  useEffect(load, []);

  async function add() {
    const value = entry.trim();
    if (!value || busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const outcome = await mailApi.blockSender(value, action, mailbox);
      setEntry("");
      setNotice(t("mail.blocked.added", { sender: outcome.blocked.sender }));
      load();
      onChanged?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function remove(sender: string) {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await mailApi.unblockSender(sender);
      setNotice(t("mail.blocked.removed", { sender }));
      load();
      onChanged?.();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="ml-dialog ml-vacation" aria-labelledby="ml-blocked-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header><h2 id="ml-blocked-title">{t("mail.blocked.title")}</h2>
      <button type="button" className="ml-round" disabled={busy} onClick={onClose} aria-label={t("mail.web.dismiss")}><X size={20}/></button></header>
    <div className="ml-vacation-body">
      <p>{t("mail.blocked.help")}</p>
      <form className="ml-vacation-fields" onSubmit={event => { event.preventDefault(); void add(); }}>
        <label>{t("mail.blocked.senderLabel")}
          <input value={entry} placeholder={t("mail.blocked.placeholder")} disabled={busy} onChange={event => setEntry(event.target.value)}/></label>
        <label>{t("mail.blocked.actionLabel")}
          <SelectControl value={action} disabled={busy} onChange={event => setAction(event.target.value as MailBlockedAction)}>
            <option value="spam">{t("mail.blocked.action.spam")}</option>
            <option value="trash">{t("mail.blocked.action.trash")}</option>
          </SelectControl></label>
        <div><button type="submit" className="ml-filled" disabled={busy || !entry.trim()}>{t("mail.blocked.blockButton")}</button></div>
      </form>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!senders && !error && <LoadingBar label={t("mail.web.loading")}/>}
      {senders && !senders.length && <p className="ml-muted">{t("mail.blocked.empty")}</p>}
      {senders && senders.length > 0 && <ul className="ml-found" aria-label={t("mail.blocked.list")}>
        {senders.map(item => <li key={item.sender}>
          <span><strong>{item.sender}</strong> <span className="ml-muted">· {t(`mail.blocked.action.${item.action}`)}</span></span>
          <button type="button" className="ml-text-button" disabled={busy} onClick={() => void remove(item.sender)}>{t("mail.blocked.unblock")}</button>
        </li>)}
      </ul>}
    </div>
    <footer>
      <button type="button" className="ml-text-button" disabled={busy} onClick={onClose}>{t("mail.read.close")}</button>
    </footer>
  </dialog>;
}
