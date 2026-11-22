import { useEffect, useState } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { ImportView, MailboxEntry } from "@open-workspace/mail-contracts";
import { capability, fullDate } from "./api";
import { Failure, FormDialog, useAnswer, useRefusal } from "./MailAdmin";

/*
 * Admin › Apps › Mail › Bring mail in (MAIL-100 to MAIL-105): an administrator picks the old mailbox and the target,
 * both tested before anything is kept, and starts; the import runs as a task while they are away, and this page shows
 * the folder being copied, each folder's count on the source and in the target, what was copied, skipped as already
 * there, and failed, with each failure's folder, position, size and reason only. It runs again, as a whole or for its
 * failures, and ends once mail is switched over, which erases its credential. The steps of switching over follow.
 */
export function ImportTab() {
  const t = useT();
  const locale = useLocale();
  const refusal = useRefusal();
  const imports = useAnswer<ImportView[]>("mail.import.list");
  const mailboxes = useAnswer<MailboxEntry[]>("mail.account.list");
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState("");
  const running = (imports.answer ?? []).some((entry) => entry.state === "running");
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(imports.reload, 1500);
    return () => window.clearInterval(timer);
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = (id: string, input: object) => capability(id, input).then(imports.reload).catch((error) => setFailure(refusal(error)));
  return <>
    <div className="ml-heading">
      <p className="ad-message">{t("mail.import.text")}</p>
      <button type="button" className="ml-outlined" onClick={() => setAdding(true)}>{t("mail.import.new")}</button>
    </div>
    <Failure text={imports.failure || failure}/>
    {imports.answer && !imports.answer.length && <p className="ad-message">{t("mail.import.none")}</p>}
    {imports.answer?.map((entry) => <section key={entry.id} className="ml-import" aria-label={t("mail.import.of", { source: entry.source.address, target: entry.target.address })}>
      <h2>{t("mail.import.of", { source: entry.source.address, target: entry.target.address })}</h2>
      <p className="ml-sub">{t("mail.import.byWhen", { name: entry.createdBy.name, date: fullDate(entry.createdAt, locale) })} · {t(`mail.import.credential.${entry.source.credential}`)}</p>
      <p><span className={`ad-status ${entry.state === "failed" ? "off" : entry.state === "done" ? "on" : "warn"}`} data-state={entry.state}>{t(`mail.import.state.${entry.state}`)}</span>
        {entry.current && <span className="ml-sub">{t("mail.import.copying", { folder: entry.current })}</span>}
        {entry.reason && <span className="ml-sub" role="alert">{entry.reason}</span>}
        {entry.state === "done" && <span className="ml-sub">{entry.indexed ? t("mail.import.indexed") : t("mail.import.indexing")}</span>}</p>
      <table className="ad-table" aria-label={t("mail.import.folders")}>
        <thead><tr><th>{t("mail.import.folder")}</th><th>{t("mail.import.source")}</th><th>{t("mail.import.inTarget")}</th><th>{t("mail.import.copied")}</th><th>{t("mail.import.skipped")}</th><th>{t("mail.import.failed")}</th></tr></thead>
        <tbody>
          {entry.folders.map((folder) => <tr key={folder.folder}><td>{folder.folder}<span className="ml-sub">{t("mail.import.into", { target: folder.target })}</span></td>
            <td>{folder.source}</td><td>{folder.inTarget}</td><td>{folder.copied}</td><td>{folder.skipped}</td><td>{folder.failed}</td></tr>)}
          <tr className="ml-total"><td>{t("mail.import.total")}</td><td>{entry.totals.source}</td><td/><td>{entry.totals.copied}</td><td>{entry.totals.skipped}</td><td>{entry.totals.failed}</td></tr>
        </tbody>
      </table>
      {entry.failures.length > 0 && <ul className="ml-failures" aria-label={t("mail.import.failures")}>
        {entry.failures.map((failed) => <li key={`${failed.folder}/${failed.uid}`}>{t("mail.import.failure", { folder: failed.folder, uid: failed.uid, size: failed.size, reason: failed.reason })}</li>)}
      </ul>}
      <div className="ml-actions">
        {entry.state === "running"
          ? <button type="button" className="ml-outlined" onClick={() => void act("mail.import.stop", { id: entry.id })}>{t("mail.import.stop")}</button>
          : entry.state !== "ended" && <>
            <button type="button" className="ml-filled" onClick={() => void act("mail.import.start", { id: entry.id })}>{entry.state === "ready" ? t("mail.import.start") : t("mail.import.again")}</button>
            {entry.failures.length > 0 && <button type="button" className="ml-outlined" onClick={() => void act("mail.import.start", { id: entry.id, onlyFailed: true })}>{t("mail.import.retryFailed")}</button>}
            <button type="button" className="ml-text" onClick={() => void act("mail.import.end", { id: entry.id })}>{t("mail.import.end")}</button>
          </>}
      </div>
    </section>)}
    <section className="ml-switch" aria-label={t("mail.import.switchTitle")}>
      <h2>{t("mail.import.switchTitle")}</h2>
      <ol>{["copy", "ttl", "mx", "again", "check", "end"].map((step) => <li key={step}>{t(`mail.import.switch.${step}`)}</li>)}</ol>
    </section>
    {adding && <NewImport mailboxes={(mailboxes.answer ?? []).filter((entry) => entry.provider === "stalwart")} onClose={() => setAdding(false)} onDone={imports.reload}/>}
  </>;
}

function NewImport({ mailboxes, onClose, onDone }: { mailboxes: MailboxEntry[]; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const [source, setSource] = useState({ address: "", host: "", port: "993", security: "tls", login: "", password: "" });
  const [target, setTarget] = useState(mailboxes[0]?.id ?? "");
  const field = (key: keyof typeof source, label: string, type = "text") => <label className="ml-form-field">{label}
    <input type={type} value={source[key]} onChange={(event) => setSource({ ...source, [key]: event.target.value })} autoComplete={type === "password" ? "new-password" : "off"}/></label>;
  return <FormDialog title={t("mail.import.new")} action={t("mail.import.test")} onClose={onClose} disabled={!source.address || !source.host || !source.password || !target}
    onSubmit={() => capability("mail.import.create", {
      source: { address: source.address, host: source.host, port: Number(source.port), security: source.security, ...(source.login ? { login: source.login } : {}), password: source.password }, target,
    }).then(onDone)}>
    {field("address", t("mail.import.sourceAddress"))}
    <div className="ml-pair">{field("host", t("mail.bind.imapHost"))}{field("port", t("mail.bind.port"))}
      <label className="ml-form-field">{t("mail.bind.security")}<select value={source.security} onChange={(event) => setSource({ ...source, security: event.target.value })}>
        <option value="tls">{t("mail.bind.tls")}</option><option value="starttls">{t("mail.bind.starttls")}</option><option value="none">{t("mail.bind.none")}</option>
      </select></label></div>
    {field("login", t("mail.bind.login"))}
    {field("password", t("mail.import.password"), "password")}
    <p className="ml-hint">{t("mail.import.passwordNote")}</p>
    <label className="ml-form-field">{t("mail.import.target")}<select value={target} onChange={(event) => setTarget(event.target.value)}>
      {mailboxes.map((entry) => <option key={entry.id} value={entry.id}>{entry.address}</option>)}
    </select></label>
  </FormDialog>;
}
