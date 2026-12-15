import { useCallback, useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  MAIL_IMPORT_MAX_MAILBOXES, MAIL_IMPORT_PRESET_SERVERS, parseMailboxMappingCsv,
  type MailImportJobView, type MailImportProviderPreset, type MailOverview, type MailSecurity,
} from "@open-workspace/mail-contracts";
import { mailApi } from "./api";
import "./mail-import.css";

interface MappingRow {
  key: string;
  sourceAddress: string;
  targetAddress: string;
  sourceUser: string;
  password: string;
}

const emptyRow = (): MappingRow => ({ key: crypto.randomUUID(), sourceAddress: "", targetAddress: "", sourceUser: "", password: "" });

function parseFolderMap(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of text.split(/[\r\n,]+/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const from = part.slice(0, eq).trim();
    const to = part.slice(eq + 1).trim();
    if (from && to) result[from] = to;
  }
  return result;
}

export function MailImportWizard({ overview }: { overview: MailOverview }) {
  const t = useT();
  const [jobs, setJobs] = useState<MailImportJobView[]>([]);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<MailImportProviderPreset>("imap");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("993");
  const [security, setSecurity] = useState<MailSecurity>("tls");
  const [folderMapText, setFolderMapText] = useState("");
  const [rows, setRows] = useState<MappingRow[]>([emptyRow()]);
  const [csvText, setCsvText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const targets = [...new Set([...(overview.bindings ?? []), ...(overview.testMailboxes ?? [])].map((m) => m.address))];

  const loadJobs = useCallback(async () => {
    try {
      setJobs(await mailApi.importJobs());
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => { void loadJobs(); }, [loadJobs]);

  function onProviderChange(next: MailImportProviderPreset) {
    setProvider(next);
    if (next !== "imap") {
      const preset = MAIL_IMPORT_PRESET_SERVERS[next];
      setHost(preset.host);
      setPort(String(preset.port));
      setSecurity(preset.security);
    }
  }

  function applyCsv(raw: string) {
    const parsed = parseMailboxMappingCsv(raw);
    if (!parsed.length) {
      setError(t("mail.import.wizard.csvEmpty"));
      return;
    }
    if (parsed.length > MAIL_IMPORT_MAX_MAILBOXES) {
      setError(t("mail.import.wizard.tooMany", { max: MAIL_IMPORT_MAX_MAILBOXES }));
      return;
    }
    setError("");
    setRows(parsed.map((item) => ({
      key: crypto.randomUUID(),
      sourceAddress: item.sourceAddress,
      targetAddress: item.targetAddress,
      sourceUser: item.sourceUser === item.sourceAddress ? "" : item.sourceUser,
      password: item.password ?? "",
    })));
    setNotice(t("mail.import.wizard.csvLoaded", { count: parsed.length }));
  }

  async function onCsvFile(file: File | undefined) {
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
    applyCsv(text);
  }

  function updateRow(key: string, patch: Partial<MappingRow>) {
    setRows((current) => current.map((row) => row.key === key ? { ...row, ...patch } : row));
  }

  function addRow() {
    if (rows.length >= MAIL_IMPORT_MAX_MAILBOXES) return;
    setRows((current) => [...current, emptyRow()]);
  }

  function removeRow(key: string) {
    setRows((current) => current.length > 1 ? current.filter((row) => row.key !== key) : [emptyRow()]);
  }

  async function startMigration(runNow: boolean) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const validItems = rows
        .filter((row) => row.sourceAddress.trim() && row.targetAddress.trim())
        .map((row) => ({
          sourceAddress: row.sourceAddress.trim(),
          targetAddress: row.targetAddress.trim(),
          ...(row.sourceUser.trim() ? { sourceUser: row.sourceUser.trim() } : {}),
          ...(row.password ? { password: row.password } : {}),
        }));
      const created = await mailApi.createImportJob({
        ...(name.trim() ? { name: name.trim() } : {}),
        provider,
        host: host.trim(),
        port: Number(port),
        security,
        folderMap: parseFolderMap(folderMapText),
        items: validItems,
        runNow,
      });
      setJobs((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
      // Clear passwords immediately from browser state after submission.
      setRows((current) => current.map((row) => ({ ...row, password: "" })));
      setCsvText("");
      setNotice(t("mail.import.wizard.started", { name: created.name }));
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
      const updated = await mailApi.cancelImportJob(jobId);
      setJobs((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function onRetry(jobId: string) {
    setBusy(true);
    setError("");
    try {
      const updated = await mailApi.retryImportJob(jobId);
      setJobs((current) => current.map((entry) => entry.id === updated.id ? updated : entry));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  const readyRows = rows.filter((row) => row.sourceAddress.trim() && row.targetAddress.trim()).length;

  return <div className="mail-wizard">
    <form className="mail-wizard-form" onSubmit={(event) => { event.preventDefault(); void startMigration(true); }}>
      <div className="mail-wizard-grid">
        <label className="ad-field">
          {t("mail.import.wizard.jobName")}
          <input className="ad-input" value={name} placeholder={t("mail.import.wizard.jobNamePlaceholder")} onChange={(event) => setName(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.imapProvider")}
          <SelectControl className="ad-input" value={provider} onChange={(event) => onProviderChange(event.target.value as MailImportProviderPreset)}>
            <option value="imap">{t("mail.import.customImap")}</option>
            <option value="gmail">{t("mail.add.gmail")}</option>
            <option value="microsoft">{t("mail.add.microsoft")}</option>
          </SelectControl>
        </label>
        <label className="ad-field">
          {t("mail.import.host")}
          <input className="ad-input" required value={host} readOnly={provider !== "imap"} placeholder={t("mail.import.wizard.hostPlaceholder")} onChange={(event) => setHost(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.transport")}
          <SelectControl className="ad-input" disabled={provider !== "imap"} value={security} onChange={(event) => {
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
          <input className="ad-input" required type="number" min="1" max="65535" readOnly={provider !== "imap"} value={port} onChange={(event) => setPort(event.target.value)}/>
        </label>
        <label className="ad-field">
          {t("mail.import.wizard.folderMap")}
          <input className="ad-input" value={folderMapText} placeholder={t("mail.import.wizard.folderMapPlaceholder")} onChange={(event) => setFolderMapText(event.target.value)}/>
        </label>
      </div>

      <div className="mail-wizard-section-head">
        <h4>{t("mail.import.wizard.mappings")}</h4>
        <span className="mail-wizard-badge">{t("mail.import.wizard.mailboxCount", { count: readyRows, max: MAIL_IMPORT_MAX_MAILBOXES })}</span>
      </div>

      <details className="mail-wizard-csv">
        <summary>{t("mail.import.wizard.csvToggle")}</summary>
        <div className="mail-wizard-csv-body">
          <p className="ad-hint">{t("mail.import.wizard.csvHelp")}</p>
          <label className="ad-field">
            {t("mail.import.wizard.csvFile")}
            <input type="file" accept=".csv,text/csv" onChange={(event) => void onCsvFile(event.target.files?.[0])}/>
          </label>
          <label className="ad-field">
            {t("mail.import.wizard.csvPaste")}
            <textarea className="ad-input mail-wizard-textarea" rows={3} value={csvText} placeholder={t("mail.import.wizard.csvPlaceholder")} onChange={(event) => setCsvText(event.target.value)}/>
          </label>
          <button type="button" className="ad-button" onClick={() => applyCsv(csvText)} disabled={!csvText.trim()}>{t("mail.import.wizard.csvApply")}</button>
        </div>
      </details>

      <div className="mail-wizard-rows">
        {rows.map((row, index) => <div className="mail-wizard-row" key={row.key}>
          <label className="ad-field">
            {t("mail.import.oldAddress")} #{index + 1}
            <input className="ad-input" required type="email" value={row.sourceAddress} placeholder={t("mail.import.wizard.sourcePlaceholder")} onChange={(event) => updateRow(row.key, { sourceAddress: event.target.value })}/>
          </label>
          <label className="ad-field">
            {t("mail.import.target")} #{index + 1}
            <input className="ad-input" required type="email" list="mail-wizard-targets" value={row.targetAddress} placeholder={t("mail.import.wizard.targetPlaceholder")} onChange={(event) => updateRow(row.key, { targetAddress: event.target.value })}/>
          </label>
          <label className="ad-field">
            {t("mail.import.wizard.password")} #{index + 1}
            <input className="ad-input" type="password" autoComplete="new-password" value={row.password} onChange={(event) => updateRow(row.key, { password: event.target.value })}/>
          </label>
          <button type="button" className="ad-link mail-wizard-remove" onClick={() => removeRow(row.key)}>{t("mail.import.wizard.removeRow")}</button>
        </div>)}
        <datalist id="mail-wizard-targets">{targets.map((address) => <option key={address} value={address}/>)}</datalist>
      </div>

      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy || rows.length >= MAIL_IMPORT_MAX_MAILBOXES} onClick={addRow}>{t("mail.import.wizard.addRow")}</button>
        <button type="submit" className="ad-button" disabled={busy || !host.trim() || readyRows === 0}>{t("mail.import.wizard.start")}</button>
        <button type="button" className="ad-button" disabled={busy || !host.trim() || readyRows === 0} onClick={() => void startMigration(false)}>{t("mail.import.wizard.queue")}</button>
        <button type="button" className="ad-button" disabled={busy} onClick={() => void loadJobs()}>{t("mail.import.wizard.refresh")}</button>
      </div>
    </form>

    {notice && <p role="status" className="mail-wizard-notice">{notice}</p>}
    {error && <p role="alert" className="ad-error">{error}</p>}

    {jobs.length > 0 && <div className="mail-wizard-jobs" aria-label={t("mail.import.wizard.jobsList")}>
      {jobs.map((job) => <article key={job.id} className="mail-wizard-job" data-job-id={job.id}>
        <header className="mail-wizard-job-head">
          <div>
            <h4>{job.name}</h4>
            <p className="ad-hint">{job.sourceHost ? `${job.sourceHost}:${job.sourcePort ?? 993}` : job.sourceKind.toUpperCase()} · {t("mail.import.wizard.summary", {
              completed: job.completedItems, total: job.totalItems, copied: job.messagesCopied, skipped: job.messagesSkipped, failed: job.messagesFailed,
            })}</p>
          </div>
          <span className={`ad-status${job.state === "failed" || job.state === "cancelled" ? " refused" : job.state === "completed_with_errors" || job.state === "queued" || job.state === "running" ? " not_loaded" : ""}`}>
            {t(`mail.import.jobState.${job.state}`)}
          </span>
        </header>

        {job.items && job.items.length > 0 && <div className="mail-wizard-table-wrap">
          <table className="ad-table mail-import-counts">
            <thead><tr>
              <th>{t("mail.import.source")}</th>
              <th>{t("mail.import.target")}</th>
              <th>{t("mail.admin.state")}</th>
              <th>{t("mail.import.copied")}</th>
              <th>{t("mail.import.skipped")}</th>
              <th>{t("mail.import.failed")}</th>
            </tr></thead>
            <tbody>{job.items.map((item) => <tr key={item.id}>
              <th scope="row">{item.sourceAddress}</th>
              <td>{item.targetAddress}</td>
              <td>{t(`mail.import.itemState.${item.state}`)}</td>
              <td><span className="mail-import-count-label" aria-hidden="true">{t("mail.import.copied")}</span>{item.messagesCopied}</td>
              <td><span className="mail-import-count-label" aria-hidden="true">{t("mail.import.skipped")}</span>{item.messagesSkipped}</td>
              <td><span className="mail-import-count-label" aria-hidden="true">{t("mail.import.failed")}</span>{item.messagesFailed}</td>
            </tr>)}</tbody>
          </table>
        </div>}

        {job.items?.some((item) => item.folders.length > 0) && <div className="mail-wizard-folders">
          {job.items.flatMap((item) => item.folders.map((folder) => <span key={`${item.id}-${folder.sourceFolder}`} className="mail-wizard-chip">
            {folder.sourceFolder} → {folder.targetFolder}: {folder.copied}/{folder.total}
          </span>))}
        </div>}

        {job.items?.some((item) => item.errors.length > 0) && <ul className="mail-wizard-errors">
          {job.items.flatMap((item) => item.errors.map((err, idx) => <li key={`${item.id}-err-${idx}`}>
            {item.sourceAddress}{err.folder ? ` · ${err.folder}` : ""}{err.uid ? ` · UID ${err.uid}` : ""}: {err.message}
          </li>))}
        </ul>}

        {job.state !== "cancelled" && <div className="ad-actions">
          {(job.state === "queued" || job.state === "failed" || job.state === "completed_with_errors") && (
            <button type="button" className="ad-button" disabled={busy} onClick={() => void onRetry(job.id)}>{t("mail.import.wizard.retry")}</button>
          )}
          {job.state !== "completed" && (
            <button type="button" className="ad-button" disabled={busy} onClick={() => void onCancel(job.id)}>{t("mail.import.cancel")}</button>
          )}
        </div>}
      </article>)}
    </div>}
  </div>;
}
