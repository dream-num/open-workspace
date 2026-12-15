import { useCallback, useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  MAIL_IMPORT_PRESET_SERVERS,
  type MailImportJobView, type MailImportProviderPreset, type MailImportSourceKind, type MailSecurity,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./mail-import.css";

export function PersonalImportJobs({ mailbox }: { mailbox: string }) {
  const t = useT();
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [disabledReason, setDisabledReason] = useState<string | undefined>();
  const [jobs, setJobs] = useState<MailImportJobView[]>([]);
  const [sourceKind, setSourceKind] = useState<MailImportSourceKind>("imap");
  const [provider, setProvider] = useState<MailImportProviderPreset>("imap");
  const [sourceAddress, setSourceAddress] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [security, setSecurity] = useState<MailSecurity>("tls");
  const [password, setPassword] = useState("");
  const [targetFolder, setTargetFolder] = useState("INBOX");
  const [archiveContent, setArchiveContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const result = await mailApi.personalImportJobs();
      setEnabled(result.enabled);
      setDisabledReason(result.disabledReason);
      setJobs(result.jobs);
      setLoaded(true);
    } catch (failure) {
      setError(errorText(failure));
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function onProviderChange(next: MailImportProviderPreset) {
    setProvider(next);
    if (next !== "imap") {
      const preset = MAIL_IMPORT_PRESET_SERVERS[next];
      setHost(preset.host);
      setPort(String(preset.port));
      setSecurity(preset.security);
    }
  }

  async function onArchiveFile(file: File | undefined) {
    if (!file) return;
    setArchiveContent(await file.text());
    if (file.name.toLowerCase().endsWith(".eml")) setSourceKind("eml");
    else if (file.name.toLowerCase().endsWith(".mbox")) setSourceKind("mbox");
  }

  async function submit() {
    if (!enabled) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const created = sourceKind === "imap"
        ? await mailApi.startPersonalImportJob({
          sourceKind: "imap",
          targetAddress: mailbox,
          provider,
          host: host.trim(),
          port: Number(port),
          security,
          sourceAddress: sourceAddress.trim(),
          password,
        })
        : await mailApi.startPersonalImportJob({
          sourceKind,
          targetAddress: mailbox,
          targetFolder: targetFolder.trim() || "INBOX",
          content: archiveContent,
        });
      setJobs((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
      setPassword("");
      setArchiveContent("");
      setNotice(t("mail.import.personal.done", { copied: created.messagesCopied, skipped: created.messagesSkipped }));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function onCancel(jobId: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await mailApi.cancelPersonalImportJob(jobId);
      setJobs((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const canSubmit = loaded && enabled && !busy && (
    sourceKind === "imap"
      ? Boolean(sourceAddress.trim() && host.trim() && password)
      : Boolean(archiveContent.trim())
  );

  return <section className="mail-personal-jobs" aria-label={t("mail.import.personal.heading")}>
    <p>{t("mail.import.toPersonal", { address: mailbox })}</p>
    {loaded && !enabled && (
      <p id="mail-personal-disabled-reason" role="status" className="mail-wizard-disabled-banner">
        {disabledReason ?? t("mail.import.personalUnavailable")}
      </p>
    )}
    <form className="ad-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label className="ad-field">
        {t("mail.import.personal.sourceKind")}
        <SelectControl disabled={!enabled || busy} value={sourceKind} onChange={(event) => setSourceKind(event.target.value as MailImportSourceKind)}>
          <option value="imap">{t("mail.import.personal.kind.imap")}</option>
          <option value="mbox">{t("mail.import.personal.kind.mbox")}</option>
          <option value="eml">{t("mail.import.personal.kind.eml")}</option>
        </SelectControl>
      </label>

      {sourceKind === "imap" ? <>
        <label className="ad-field">
          {t("mail.import.imapProvider")}
          <SelectControl disabled={!enabled || busy} value={provider} onChange={(event) => onProviderChange(event.target.value as MailImportProviderPreset)}>
            <option value="imap">{t("mail.import.customImap")}</option>
            <option value="gmail">{t("mail.add.gmail")}</option>
            <option value="microsoft">{t("mail.add.microsoft")}</option>
          </SelectControl>
        </label>
        <label className="ad-field">
          {t("mail.import.oldAddress")}
          <input required disabled={!enabled || busy} type="email" value={sourceAddress} onChange={(event) => setSourceAddress(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.host")}
          <input required disabled={!enabled || busy} readOnly={provider !== "imap"} value={host} onChange={(event) => setHost(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.transport")}
          <SelectControl disabled={!enabled || busy || provider !== "imap"} value={security} onChange={(event) => {
            const next = event.target.value as MailSecurity;
            setSecurity(next);
            setPort(next === "tls" ? "993" : "143");
          }}>
            <option value="tls">TLS</option>
            <option value="starttls">STARTTLS</option>
            <option value="none">{t("mail.import.loopback")}</option>
          </SelectControl>
        </label>
        <label className="ad-field">
          {t("mail.import.port")}
          <input required disabled={!enabled || busy} readOnly={provider !== "imap"} type="number" min="1" max="65535" value={port} onChange={(event) => setPort(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.credential")}
          <input required disabled={!enabled || busy} type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)}/>
        </label>
      </> : <>
        <label className="ad-field">
          {t("mail.import.personal.targetFolder")}
          <input disabled={!enabled || busy} value={targetFolder} onChange={(event) => setTargetFolder(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.personal.uploadFile")}
          <input type="file" disabled={!enabled || busy} accept=".mbox,.eml,message/rfc822,text/plain" onChange={(event) => void onArchiveFile(event.target.files?.[0])}/>
        </label>
        <label className="ad-field">
          {t("mail.import.personal.archiveContent")}
          <textarea className="mail-wizard-textarea" disabled={!enabled || busy} rows={5} value={archiveContent} onChange={(event) => setArchiveContent(event.target.value)}/>
        </label>
      </>}

      <button type="submit" className="ad-button" disabled={!canSubmit} aria-describedby={!enabled ? "mail-personal-disabled-reason" : undefined}>
        {t("mail.import.start")}
      </button>
    </form>

    {notice && <p role="status" className="mail-wizard-notice">{notice}</p>}
    {error && <p role="alert" className="ad-error">{error}</p>}

    {jobs.length > 0 && <div className="mail-wizard-jobs">
      {jobs.map((job) => <article key={job.id} className="mail-wizard-job" data-job-id={job.id}>
        <header className="mail-wizard-job-head">
          <h4>{job.name}</h4>
          <span className="ad-status">{t(`mail.import.jobState.${job.state}`)}</span>
        </header>
        <p className="ad-hint">{t("mail.import.wizard.summary", {
          completed: job.completedItems, total: job.totalItems, copied: job.messagesCopied, skipped: job.messagesSkipped, failed: job.messagesFailed,
        })}</p>
        {job.items?.some((item) => item.folders.length > 0) && <div className="mail-wizard-folders">
          {job.items.flatMap((item) => item.folders.map((folder) => <span key={`${item.id}-${folder.sourceFolder}`} className="mail-wizard-chip">
            {folder.targetFolder}: {folder.copied} / {folder.total}
          </span>))}
        </div>}
        {(job.state === "queued" || job.state === "running") && (
          <div className="ad-actions">
            <button type="button" className="ad-button" disabled={busy} onClick={() => void onCancel(job.id)}>{t("mail.import.cancel")}</button>
          </div>
        )}
      </article>)}
    </div>}
  </section>;
}
