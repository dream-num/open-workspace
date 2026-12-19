import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDate } from "@open-workspace/client-core/model";
import { useCallback, useEffect, useId, useState } from "react";
import { callCapability as capability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import {
  DATA_EXPORT_DEFAULT_RETENTION_DAYS, DATA_EXPORT_MAX_RETENTION_DAYS, dataExportCapabilities,
  type DataExportJob, type DataExportSource, type DataExportStatus,
} from "@open-workspace/core/data-export";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import "./data-export.css";

/*
 * Security › Data export (BP18; ADP-050): starts queued organization-wide data exports per app on the worker, shows
 * progress and history, inspects SHA-256 manifests, downloads archives while ready and unexpired, and cancels or
 * deletes exports. Follows the Admin console's existing tables, buttons and dialogs (docs/ui/admin.md).
 */

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function statusClass(status: DataExportStatus): string {
  if (status === "ready") return "ad-status";
  if (status === "queued") return "ad-status task-queued";
  if (status === "running") return "ad-status task-running";
  if (status === "failed") return "ad-status refused";
  return "ad-status task-cancelled";
}

export default function DataExport() {
  const t = useT();
  const locale = useLocale();
  const headingId = useId();
  const [sources, setSources] = useState<DataExportSource[]>();
  const [exports, setExports] = useState<DataExportJob[]>();
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [inspecting, setInspecting] = useState<DataExportJob>();
  const [deleting, setDeleting] = useState<DataExportJob>();

  const formatDate = useCallback(
    (time: number | undefined) => time ? displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" }) : "—",
    [locale],
  );

  const load = useCallback(async () => {
    try {
      const [listedSources, listedExports] = await Promise.all([
        capability<DataExportSource[]>(dataExportCapabilities.sources.id, {}),
        capability<DataExportJob[]>(dataExportCapabilities.list.id, { limit: 50 }),
      ]);
      setSources(listedSources);
      setExports(listedExports);
      setFailure("");
    } catch (error) {
      setFailure(errorText(error));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const hasActive = Boolean(exports?.some((job) => job.status === "queued" || job.status === "running"));
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => { void load(); }, 1_500);
    return () => clearInterval(timer);
  }, [hasActive, load]);

  async function cancelExport(id: string) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<DataExportJob>(dataExportCapabilities.cancel.id, { id });
      setNotice(t("admin.dataExport.cancelledNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function deleteExport(id: string) {
    setBusy(true);
    setFailure("");
    setNotice("");
    try {
      await capability<{ deleted: string }>(dataExportCapabilities.delete.id, { id });
      setDeleting(undefined);
      setNotice(t("admin.dataExport.deletedNotice"));
      await load();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function inspectExport(id: string) {
    setFailure("");
    try {
      setInspecting(await capability<DataExportJob>(dataExportCapabilities.get.id, { id }));
    } catch (error) {
      setFailure(errorText(error));
    }
  }

  const sourceNames = new Map((sources ?? []).map((entry) => [entry.id, entry.name]));

  return <>
    <h1>{t("admin.dataExport.title")}</h1>
    <p className="ad-lead">{t("admin.dataExport.lead")}</p>
    <div className="ad-actions">
      <button type="button" className="ad-button primary" disabled={!sources || busy} onClick={() => { setFailure(""); setNotice(""); setStarting(true); }}>
        {t("admin.dataExport.start")}
      </button>
      <button type="button" className="ad-button" disabled={busy} onClick={() => void load()}>
        {t("admin.dataExport.refresh")}
      </button>
      <a className="ad-button" href="#/admin/p/console.audit/q?family=takeout">
        {t("admin.dataExport.viewAudit")}
      </a>
    </div>
    <p className="ad-hint">{t("admin.dataExport.privacyNote")}</p>
    {failure && !starting && !deleting && <p className="ad-error" role="alert">{failure}</p>}
    {notice && !failure && <p className="ad-message" role="status">{notice}</p>}

    <section className="ad-section" aria-labelledby={headingId}>
      <h2 id={headingId}>{t("admin.dataExport.history")}</h2>
      {!exports && !failure && <LoadingBar label={t("admin.loading")}/>}
      {exports && exports.length === 0 && <p className="ad-message">{t("admin.dataExport.none")}</p>}
      {exports && exports.length > 0 && <div className="de-scroll">
        <table className="ad-table ad-records" aria-label={t("admin.dataExport.history")}>
          <thead>
            <tr>
              <th>{t("admin.dataExport.created")}</th>
              <th>{t("admin.dataExport.apps")}</th>
              <th>{t("admin.dataExport.status")}</th>
              <th>{t("admin.dataExport.archive")}</th>
              <th>{t("admin.dataExport.expires")}</th>
              <th>{t("admin.dataExport.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {exports.map((job) => <tr key={job.id}>
              <td className="ad-record-title">
                <div>{formatDate(job.createdAt)}</div>
                <div className="ad-hint"><PersonChip id={job.requestedBy.id} name={job.requestedBy.name} size={22}/> · {t(job.scope === "personal" ? "admin.audit.takeoutScope.personal" : "admin.audit.takeoutScope.organization")}</div>
              </td>
              <td data-label={t("admin.dataExport.apps")}>{job.apps.map((appId) => sourceNames.get(appId) ?? appId).join(", ")}</td>
              <td className="ad-record-status">
                <span className={statusClass(job.status)}>{t(`admin.dataExport.status.${job.status}`)}</span>
                {job.error && <div className="ad-hint">{job.error}</div>}
              </td>
              <td data-label={t("admin.dataExport.archive")}>
                {job.status === "ready" || job.fileCount !== undefined
                  ? t("admin.dataExport.archiveSummary", { files: job.fileCount ?? 0, size: formatBytes(job.archiveSize) })
                  : "—"}
              </td>
              <td data-label={t("admin.dataExport.expires")}>{formatDate(job.expiresAt)}</td>
              <td>
                <div className="de-row-actions">
                  {job.status === "ready" && job.downloadUrl && (
                    <a className="ad-button primary" href={job.downloadUrl} download={`open-workspace-export-${job.id}.zip`}>
                      {t("admin.dataExport.download")}
                    </a>
                  )}
                  {job.status === "ready" && (
                    <button type="button" className="ad-button" disabled={busy} onClick={() => void inspectExport(job.id)}>
                      {t("admin.dataExport.manifest")}
                    </button>
                  )}
                  {(job.status === "queued" || job.status === "running") && (
                    <button type="button" className="ad-button" disabled={busy} onClick={() => void cancelExport(job.id)}>
                      {t("admin.dataExport.cancel")}
                    </button>
                  )}
                  {(job.status === "ready" || job.status === "failed" || job.status === "expired" || job.status === "cancelled") && (
                    <button type="button" className="ad-button" disabled={busy} onClick={() => setDeleting(job)}>
                      {t("admin.dataExport.delete")}
                    </button>
                  )}
                </div>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </section>

    {starting && sources && <StartExportDialog
      sources={sources}
      onClose={() => setStarting(false)}
      onStarted={() => {
        setStarting(false);
        setNotice(t("admin.dataExport.startedNotice"));
        void load();
      }}
    />}

    {inspecting && <Dialog title={t("admin.dataExport.manifestTitle")} onClose={() => setInspecting(undefined)}>
      <p className="ad-hint">{t("admin.dataExport.archiveSha256")}: <code className="de-hash">{inspecting.archiveSha256 ?? "—"}</code></p>
      {inspecting.manifest && <div className="de-manifest-list">
        <table className="ad-table" aria-label={t("admin.dataExport.manifestTitle")}>
          <thead>
            <tr>
              <th>{t("admin.dataExport.entryPath")}</th>
              <th>{t("admin.dataExport.entrySize")}</th>
              <th>{t("admin.dataExport.entrySha256")}</th>
            </tr>
          </thead>
          <tbody>
            {inspecting.manifest.entries.map((entry) => <tr key={entry.path}>
              <td><code className="ad-code">{entry.path}</code></td>
              <td>{formatBytes(entry.size)}</td>
              <td><code className="de-hash">{entry.sha256}</code></td>
            </tr>)}
          </tbody>
        </table>
      </div>}
      <div className="ad-actions">
        <button type="button" className="ad-button primary" onClick={() => setInspecting(undefined)}>{t("admin.dataExport.close")}</button>
      </div>
    </Dialog>}

    {deleting && <Dialog title={t("admin.dataExport.deleteTitle")} onClose={() => { if (!busy) setDeleting(undefined); }}>
      <p>{t("admin.dataExport.deleteLead")}</p>
      {failure && <p className="ad-error" role="alert">{failure}</p>}
      <div className="ad-actions">
        <button type="button" className="ad-button" disabled={busy} onClick={() => setDeleting(undefined)}>{t("admin.cancel")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => void deleteExport(deleting.id)}>{t("admin.dataExport.delete")}</button>
      </div>
    </Dialog>}
  </>;
}

function StartExportDialog({ sources, onClose, onStarted }: { sources: DataExportSource[]; onClose(): void; onStarted(): void }) {
  const t = useT();
  const [selected, setSelected] = useState<string[]>(() => sources.filter((entry) => entry.enabled).map((entry) => entry.id));
  const [retentionDays, setRetentionDays] = useState(DATA_EXPORT_DEFAULT_RETENTION_DAYS);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  function toggle(id: string) {
    setSelected((current) => current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]);
  }

  async function submit() {
    setBusy(true);
    setFailure("");
    try {
      await capability<DataExportJob>(dataExportCapabilities.create.id, { apps: selected, retentionDays });
      onStarted();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("admin.dataExport.startTitle")} onClose={() => { if (!busy) onClose(); }}>
    <p>{t("admin.dataExport.startLead")}</p>
    <fieldset className="de-apps">
      <legend>{t("admin.dataExport.selectApps")}</legend>
      {sources.map((source) => <label key={source.id} className="de-app">
        <input
          type="checkbox"
          disabled={!source.enabled || busy}
          checked={selected.includes(source.id)}
          onChange={() => toggle(source.id)}
        />
        <span>
          <strong>{source.name}</strong>
          <span className="de-app-desc">
            {source.enabled ? source.description : t("admin.dataExport.appDisabled")}
          </span>
        </span>
      </label>)}
    </fieldset>
    <label className="ad-field">
      {t("admin.dataExport.retentionDays")}
      <input
        type="number"
        className="ad-input"
        min={1}
        max={DATA_EXPORT_MAX_RETENTION_DAYS}
        value={retentionDays}
        disabled={busy}
        onChange={(event) => setRetentionDays(Number(event.target.value) || DATA_EXPORT_DEFAULT_RETENTION_DAYS)}
      />
    </label>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    <div className="ad-actions">
      <button type="button" className="ad-button" disabled={busy} onClick={onClose}>{t("admin.cancel")}</button>
      <button type="button" className="ad-button primary" disabled={busy || selected.length === 0} onClick={() => void submit()}>
        {t("admin.dataExport.startConfirm")}
      </button>
    </div>
  </Dialog>;
}
