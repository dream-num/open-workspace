import { SelectControl } from "../ui/Select";
import { displayDate } from "../model";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  EXPORT_IMPORT_MAX_ARCHIVE_BYTES,
  EXPORT_IMPORT_MAX_ENTRIES,
  EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES,
  EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES,
  exportImportCapabilities,
  exportImportSources,
  type ExportImportFileInput,
  type ExportImportItem,
  type ExportImportItemStatus,
  type ExportImportJob,
  type ExportImportSource,
  type ExportImportStatus,
} from "@open-workspace/core/export-import";
import { formatStorageBytes } from "@open-workspace/core/storage-quota";
import { callCapability } from "../capabilities";
import { useLocale, useT } from "../i18n";
import { errorText } from "../shell";
import "./import-wizard.css";

/*
 * File-based export import wizard (BP53): shared by Drive (member self-service) and Admin › Security ›
 * Data import (administrator importing on behalf of a selected member).
 *
 * Strictly follows dry-run preview -> explicit confirmation -> queued background job -> live per-item report.
 */

export interface ImportTargetMember {
  id: string;
  name: string;
  email?: string;
}

export interface ImportWizardProps {
  mode: "member" | "admin";
  members?: readonly ImportTargetMember[];
  defaultTargetUserId?: string;
  onCompleted?: (job: ExportImportJob) => void;
}

type ItemFilter = "all" | "importable" | "skipped" | "failed";

/** Encodes raw bytes to standard base64 in fixed chunks so large files never hit call-stack limits. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function statusPillTone(status: ExportImportStatus | ExportImportItemStatus): string {
  if (status === "completed" || status === "succeeded" || status === "will_import") return "ow-iw-pill ow-iw-ok";
  if (status === "failed" || status === "completed_with_errors") return "ow-iw-pill ow-iw-err";
  if (status === "will_skip" || status === "skipped" || status === "cancelled" || status === "expired") return "ow-iw-pill ow-iw-warn";
  return "ow-iw-pill";
}

function isJobActive(status: ExportImportStatus): boolean {
  return status === "queued" || status === "running";
}

export default function ImportWizard({ mode, members, defaultTargetUserId, onCompleted }: ImportWizardProps) {
  const t = useT();
  const locale = useLocale();
  const fileInputId = useId();
  const sourceId = useId();
  const memberSelectId = useId();
  const folderInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const completedNotifiedRef = useRef<string | undefined>(undefined);

  const [source, setSource] = useState<ExportImportSource>("auto");
  const [targetUserId, setTargetUserId] = useState<string>(defaultTargetUserId ?? "");
  const [destinationFolderName, setDestinationFolderName] = useState<string>("");
  const [convertOffice, setConvertOffice] = useState<boolean>(true);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [activeJob, setActiveJob] = useState<ExportImportJob>();
  const [history, setHistory] = useState<ExportImportJob[]>();
  const [filter, setFilter] = useState<ItemFilter>("all");
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  useEffect(() => {
    if (defaultTargetUserId && !targetUserId) {
      setTargetUserId(defaultTargetUserId);
    }
  }, [defaultTargetUserId, targetUserId]);

  const formatDate = useCallback(
    (time: number | undefined) => time ? displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" }) : "—",
    [locale],
  );

  const loadHistory = useCallback(async () => {
    try {
      const jobs = await callCapability<ExportImportJob[]>(exportImportCapabilities.list.id, { limit: 20 });
      setHistory(jobs);
    } catch {
      // Leave history empty when unauthenticated or unavailable.
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Poll active queued/running jobs until completion.
  useEffect(() => {
    if (!activeJob || !isJobActive(activeJob.status)) return;
    const jobId = activeJob.id;
    let cancelled = false;
    const poll = async () => {
      try {
        const latest = await callCapability<ExportImportJob>(exportImportCapabilities.get.id, { id: jobId });
        if (cancelled) return;
        setActiveJob(latest);
        if (!isJobActive(latest.status)) {
          void loadHistory();
          if (completedNotifiedRef.current !== latest.id && (latest.status === "completed" || latest.status === "completed_with_errors")) {
            completedNotifiedRef.current = latest.id;
            onCompleted?.(latest);
          }
        }
      } catch (err) {
        if (!cancelled) setError(errorText(err));
      }
    };
    const timer = window.setInterval(() => { void poll(); }, 750);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJob, loadHistory, onCompleted]);

  const totalSelectedBytes = useMemo(
    () => selectedFiles.reduce((sum, file) => sum + file.size, 0),
    [selectedFiles],
  );

  async function runPreview() {
    if (selectedFiles.length === 0) {
      setError(t("workspace.import.pickFilesFirst"));
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        source,
        convertOffice,
        ...(destinationFolderName.trim() ? { destinationFolderName: destinationFolderName.trim() } : {}),
        ...(mode === "admin" && targetUserId ? { targetUserId } : {}),
      };

      if (selectedFiles.length === 1 && selectedFiles[0].name.toLowerCase().endsWith(".zip")) {
        const archive = selectedFiles[0];
        if (archive.size > EXPORT_IMPORT_MAX_ARCHIVE_BYTES) {
          setError(t("workspace.import.archiveTooLarge", { limit: formatStorageBytes(EXPORT_IMPORT_MAX_ARCHIVE_BYTES) }));
          return;
        }
        const bytes = new Uint8Array(await archive.arrayBuffer());
        payload.archiveName = archive.name;
        payload.archiveBase64 = bytesToBase64(bytes);
      } else {
        if (selectedFiles.length > EXPORT_IMPORT_MAX_ENTRIES) {
          setError(t("workspace.import.tooManyFiles", { limit: String(EXPORT_IMPORT_MAX_ENTRIES) }));
          return;
        }
        if (totalSelectedBytes > EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES) {
          setError(t("workspace.import.batchTooLarge", { limit: formatStorageBytes(EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES) }));
          return;
        }
        for (const file of selectedFiles) {
          if (file.size > EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES) {
            setError(t("workspace.import.fileTooLarge", { name: file.name, limit: formatStorageBytes(EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES) }));
            return;
          }
        }
        const files: ExportImportFileInput[] = [];
        for (const file of selectedFiles) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const relPath = (file.webkitRelativePath && file.webkitRelativePath.trim()) || file.name;
          files.push({
            path: relPath,
            contentBase64: bytesToBase64(bytes),
            ...(file.type ? { mediaType: file.type } : {}),
          });
        }
        payload.archiveName = selectedFiles.length === 1 ? selectedFiles[0].name : `${selectedFiles.length} files`;
        payload.files = files;
      }

      const previewed = await callCapability<ExportImportJob>(exportImportCapabilities.preview.id, payload);
      setActiveJob(previewed);
      setFilter("all");
      setNotice(t("workspace.import.previewReadyNotice"));
      void loadHistory();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function startQueuedImport() {
    if (!activeJob) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const started = await callCapability<ExportImportJob>(exportImportCapabilities.start.id, { id: activeJob.id });
      setActiveJob(started);
      setNotice(t("workspace.import.startedNotice"));
      void loadHistory();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function cancelJob(id: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const cancelled = await callCapability<ExportImportJob>(exportImportCapabilities.cancel.id, { id });
      if (activeJob?.id === id) {
        setActiveJob({ ...cancelled, items: activeJob.items });
      }
      setNotice(t("workspace.import.cancelledNotice"));
      void loadHistory();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function inspectJob(id: string) {
    setError("");
    setNotice("");
    try {
      const loaded = await callCapability<ExportImportJob>(exportImportCapabilities.get.id, { id });
      setActiveJob(loaded);
      setFilter("all");
    } catch (err) {
      setError(errorText(err));
    }
  }

  function resetWizard() {
    setActiveJob(undefined);
    setSelectedFiles([]);
    setError("");
    setNotice("");
    setFilter("all");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const filteredItems = useMemo(() => {
    const items: ExportImportItem[] = activeJob?.items ?? [];
    if (filter === "all") return items;
    if (filter === "importable") return items.filter((item) => item.status === "will_import" || item.status === "succeeded");
    if (filter === "skipped") return items.filter((item) => item.status === "will_skip" || item.status === "skipped");
    return items.filter((item) => item.status === "failed");
  }, [activeJob, filter]);

  return <div className="ow-iw">
    <section className="ow-iw-card" aria-label={t("workspace.import.stepUpload")}>
      <p className="ow-iw-lead">{t("workspace.import.lead")}</p>
      <div className="ow-iw-grid">
        <label className="ow-iw-field" htmlFor={sourceId}>
          <span>{t("workspace.import.sourceLabel")}</span>
          <SelectControl
            id={sourceId}
            value={source}
            disabled={busy}
            onChange={(event) => setSource(event.target.value as ExportImportSource)}
          >
            {exportImportSources.map((src) => (
              <option key={src} value={src}>{t(`workspace.import.source.${src}`)}</option>
            ))}
          </SelectControl>
        </label>

        {mode === "admin" && members && (
          <label className="ow-iw-field" htmlFor={memberSelectId}>
            <span>{t("workspace.import.targetMember")}</span>
            <SelectControl
              id={memberSelectId}
              value={targetUserId}
              disabled={busy}
              onChange={(event) => setTargetUserId(event.target.value)}
            >
              <option value="">{t("workspace.import.targetSelf")}</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.email ? `${member.name} (${member.email})` : member.name}
                </option>
              ))}
            </SelectControl>
          </label>
        )}

        <label className="ow-iw-field" htmlFor={folderInputId}>
          <span>{t("workspace.import.destinationFolder")}</span>
          <input
            id={folderInputId}
            type="text"
            value={destinationFolderName}
            disabled={busy}
            placeholder={t("workspace.import.destinationFolderPlaceholder")}
            onChange={(event) => setDestinationFolderName(event.target.value)}
          />
        </label>
      </div>

      <label className="ow-iw-field" htmlFor={fileInputId}>
        <span>{t("workspace.import.filePickerLabel")}</span>
        <input
          ref={fileInputRef}
          id={fileInputId}
          type="file"
          multiple
          disabled={busy}
          accept=".zip,.ics,.vcf,.vcard,.csv,.xlsx,.xls,.docx,.doc,.pptx,.ppt,.md,.html,.htm,.txt,.pdf,.png,.jpg,.jpeg,.gif,.webp,.json"
          onChange={(event) => {
            setSelectedFiles(Array.from(event.target.files ?? []));
            setError("");
          }}
        />
      </label>

      {selectedFiles.length > 0 && (
        <p className="ow-iw-hint">
          {t("workspace.import.selectedSummary", {
            count: String(selectedFiles.length),
            size: formatStorageBytes(totalSelectedBytes),
          })}
        </p>
      )}

      <label className="ow-iw-check">
        <input
          type="checkbox"
          checked={convertOffice}
          disabled={busy}
          onChange={(event) => setConvertOffice(event.target.checked)}
        />
        <span>{t("workspace.import.convertOffice")}</span>
      </label>

      <p className="ow-iw-hint">{t("workspace.import.chatExcludedNote")}</p>

      <div className="ow-iw-actions">
        <button
          type="button"
          className="ow-iw-btn primary"
          disabled={busy || selectedFiles.length === 0}
          onClick={() => void runPreview()}
        >
          {busy ? t("workspace.import.previewing") : t("workspace.import.runPreview")}
        </button>
        {activeJob && (
          <button type="button" className="ow-iw-btn" disabled={busy} onClick={resetWizard}>
            {t("workspace.import.reset")}
          </button>
        )}
      </div>
    </section>

    {error && <p className="ow-iw-alert error" role="alert">{error}</p>}
    {notice && !error && <p className="ow-iw-alert ow-iw-info" role="status">{notice}</p>}

    {activeJob && (
      <section className="ow-iw-card" aria-label={t("workspace.import.previewReportSection")}>
        <div className="ow-iw-job-head">
          <div>
            <h3 className="ow-iw-job-title">{activeJob.archiveName}</h3>
            <p className="ow-iw-hint">
              {t("workspace.import.jobMeta", {
                source: t(`workspace.import.source.${activeJob.sourceDetected}`),
                target: activeJob.targetUser.name,
              })}
            </p>
          </div>
          <div className="ow-iw-badges">
            <span className={statusPillTone(activeJob.status)}>
              {t(`workspace.import.status.${activeJob.status}`)}
            </span>
          </div>
        </div>

        <div className="ow-iw-stats">
          <div className="ow-iw-stat">
            <strong>{activeJob.counts.driveFiles}</strong>
            <span>{t("workspace.import.statDriveFiles")}</span>
          </div>
          <div className="ow-iw-stat">
            <strong>{activeJob.counts.calendarEvents}</strong>
            <span>{t("workspace.import.statCalendarEvents")}</span>
          </div>
          <div className="ow-iw-stat">
            <strong>{activeJob.counts.contacts}</strong>
            <span>{t("workspace.import.statContacts")}</span>
          </div>
          <div className="ow-iw-stat">
            <strong>{activeJob.status === "preview" ? activeJob.counts.willSkip : activeJob.counts.skipped}</strong>
            <span>{t("workspace.import.statSkipped")}</span>
          </div>
          {activeJob.status !== "preview" && (
            <div className="ow-iw-stat">
              <strong>{activeJob.counts.succeeded}</strong>
              <span>{t("workspace.import.statSucceeded")}</span>
            </div>
          )}
          {activeJob.status !== "preview" && (
            <div className="ow-iw-stat">
              <strong>{activeJob.counts.failed}</strong>
              <span>{t("workspace.import.statFailed")}</span>
            </div>
          )}
        </div>

        {activeJob.quotaCheck && !activeJob.quotaCheck.allowed && (
          <p className="ow-iw-alert error" role="alert">
            {activeJob.quotaCheck.reason ?? t("workspace.import.quotaExceededFallback")}
          </p>
        )}

        {activeJob.error && (
          <p className="ow-iw-alert error" role="alert">{activeJob.error}</p>
        )}

        {activeJob.warnings.length > 0 && (
          <div className="ow-iw-alert ow-iw-warn" role="status">
            {activeJob.warnings.join(" • ")}
          </div>
        )}

        <div className="ow-iw-actions">
          {activeJob.status === "preview" && (
            <>
              <button
                type="button"
                className="ow-iw-btn primary"
                disabled={busy || activeJob.counts.willImport === 0}
                onClick={() => void startQueuedImport()}
              >
                {t("workspace.import.startQueuedImport")}
              </button>
              <button
                type="button"
                className="ow-iw-btn"
                disabled={busy}
                onClick={() => void cancelJob(activeJob.id)}
              >
                {t("workspace.import.cancelPreview")}
              </button>
            </>
          )}
          {isJobActive(activeJob.status) && (
            <button
              type="button"
              className="ow-iw-btn"
              disabled={busy}
              onClick={() => void cancelJob(activeJob.id)}
            >
              {t("workspace.import.cancelJob")}
            </button>
          )}
        </div>

        <div className="ow-iw-tabs" role="group" aria-label={t("workspace.import.filterItems")}>
          {(["all", "importable", "skipped", "failed"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className="ow-iw-tab"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {t(`workspace.import.filter.${key}`)}
            </button>
          ))}
        </div>

        <div className="ow-iw-table-wrap">
          <table className="ow-iw-table" aria-label={t("workspace.import.itemsTable")}>
            <thead>
              <tr>
                <th>{t("workspace.import.colSourcePath")}</th>
                <th>{t("workspace.import.colDestination")}</th>
                <th>{t("workspace.import.colStatus")}</th>
                <th>{t("workspace.import.colReason")}</th>
              </tr>
            </thead>
            <tbody>
              {filteredItems.map((item) => (
                <tr key={item.id}>
                  <td>
                    <span className="ow-iw-code">{item.sourcePath}</span>
                  </td>
                  <td>
                    <div>{t(`workspace.import.targetApp.${item.targetApp}`)}</div>
                    {item.targetPath && <div className="ow-iw-hint">{item.targetPath}</div>}
                  </td>
                  <td>
                    <span className={statusPillTone(item.status)}>
                      {t(`workspace.import.itemStatus.${item.status}`)}
                    </span>
                  </td>
                  <td>{item.reason ?? (item.createdCount !== undefined ? t("workspace.import.createdCountLabel", { count: String(item.createdCount) }) : "—")}</td>
                </tr>
              ))}
              {filteredItems.length === 0 && (
                <tr>
                  <td colSpan={4}>{t("workspace.import.noMatchingItems")}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    )}

    {history && history.length > 0 && (
      <section className="ow-iw-card" aria-label={t("workspace.import.historyTitle")}>
        <h3 className="ow-iw-section-head">{t("workspace.import.historyTitle")}</h3>
        <div className="ow-iw-table-wrap">
          <table className="ow-iw-table" aria-label={t("workspace.import.historyTitle")}>
            <thead>
              <tr>
                <th>{t("workspace.import.colDate")}</th>
                <th>{t("workspace.import.colArchive")}</th>
                <th>{t("workspace.import.colTarget")}</th>
                <th>{t("workspace.import.colStatus")}</th>
                <th>{t("workspace.import.colSummary")}</th>
                <th>{t("workspace.import.colActions")}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((job) => (
                <tr key={job.id}>
                  <td>{formatDate(job.createdAt)}</td>
                  <td>
                    <div>{job.archiveName}</div>
                    <div className="ow-iw-hint">{t(`workspace.import.source.${job.sourceDetected}`)}</div>
                  </td>
                  <td>{job.targetUser.name}</td>
                  <td>
                    <span className={statusPillTone(job.status)}>
                      {t(`workspace.import.status.${job.status}`)}
                    </span>
                  </td>
                  <td>
                    {job.status === "preview"
                      ? t("workspace.import.historyPreviewCounts", {
                        willImport: String(job.counts.willImport),
                        willSkip: String(job.counts.willSkip),
                      })
                      : t("workspace.import.historyDoneCounts", {
                        succeeded: String(job.counts.succeeded),
                        skipped: String(job.counts.skipped),
                        failed: String(job.counts.failed),
                      })}
                  </td>
                  <td>
                    <button type="button" className="ow-iw-btn" onClick={() => void inspectJob(job.id)}>
                      {t("workspace.import.viewReport")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    )}
  </div>;
}
