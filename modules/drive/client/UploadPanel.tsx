import { useState } from "react";
import { ChevronDown, ChevronUp, CircleAlert, CircleCheck, FolderOpen, RefreshCw, X } from "@open-workspace/client-core/ui/icons";
import { useT } from "@open-workspace/client-core/i18n";
import { uploadIcon, uploadTone } from "@open-workspace/client-core/uploads";

/*
 * The panel of uploads at the bottom right, after Google Drive's: a header that counts what is uploading or done, a
 * minimize and a close button, the time left with a way to cancel everything, and a row for each file with its
 * progress ring, its check once it is in Drive, and on hover a way to cancel it, try it again or show where it went.
 */

export type UploadState = "queued" | "uploading" | "waiting" | "done" | "failed" | "canceled";
export interface UploadItem {
  key: string;
  name: string;
  size: number;
  sent: number;
  state: UploadState;
  /** The server's words, or the id of a message of the page's own. */
  error?: { text?: string; id?: string };
  /** The file in Drive, once it has one, and its folder. */
  fileId?: string;
  folder?: string | null;
  startedAt?: number;
}

const active = (item: UploadItem) => item.state === "queued" || item.state === "uploading" || item.state === "waiting";
const RING = 2 * Math.PI * 9;

function Ring({ fraction, label }: { fraction: number; label: string }) {
  return <svg className="dr-up-ring" width={24} height={24} viewBox="0 0 24 24" role="progressbar" aria-label={label}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
    <circle cx={12} cy={12} r={9} className="dr-up-track"/>
    <circle cx={12} cy={12} r={9} className="dr-up-done" strokeDasharray={RING} strokeDashoffset={RING * (1 - fraction)}/>
  </svg>;
}

export function UploadPanel({ items, onCancel, onRetry, onShow, onClear }: {
  items: UploadItem[];
  onCancel(keys: string[]): void;
  onRetry(key: string): void;
  onShow(item: UploadItem): void;
  onClear(): void;
}) {
  const t = useT();
  const [collapsed, setCollapsed] = useState(false);
  const [asking, setAsking] = useState(false);
  if (!items.length) return null;
  const going = items.filter(active);
  const done = items.filter((item) => item.state === "done").length;
  const failed = items.filter((item) => item.state === "failed").length;
  const title = going.length ? t("drive.upload.uploading", { count: going.length })
    : failed ? t("drive.upload.failed", { count: failed })
      : done ? t("drive.upload.complete", { count: done }) : t("drive.upload.canceled", { count: items.length });
  // The time left, from how fast the bytes went so far.
  const total = going.reduce((sum, item) => sum + item.size, 0);
  const sent = going.reduce((sum, item) => sum + item.sent, 0);
  const since = Math.min(...going.map((item) => item.startedAt ?? Date.now()));
  const rate = sent / Math.max(1, Date.now() - since);
  const left = rate > 0 ? (total - sent) / rate / 1000 : Infinity;
  const timeLeft = going.some((item) => item.state === "waiting") ? t("drive.upload.reconnecting")
    : !sent ? t("drive.upload.starting") : left < 60 ? t("drive.upload.lessThanAMinute") : t("drive.upload.minutesLeft", { count: Math.ceil(left / 60) });
  const close = () => { if (going.length) setAsking(true); else onClear(); };

  return <section className="dr-uploads" aria-label={t("drive.upload.panel")}>
    <header className="dr-up-head">
      <h2 aria-live="polite">{title}</h2>
      <button type="button" className="dr-icon" aria-label={t(collapsed ? "drive.upload.expand" : "drive.upload.minimize")} title={t(collapsed ? "drive.upload.expand" : "drive.upload.minimize")}
        aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? <ChevronUp size={24}/> : <ChevronDown size={24}/>}</button>
      <button type="button" className="dr-icon" aria-label={t("drive.upload.close")} title={t("drive.upload.close")} onClick={close}><X size={24}/></button>
    </header>
    {asking && <div className="dr-up-ask" role="alertdialog" aria-label={t("drive.upload.cancelAllQuestion")}>
      <p>{t("drive.upload.cancelAllQuestion")}</p>
      <div>
        <button type="button" className="dr-text" onClick={() => setAsking(false)}>{t("drive.upload.keepUploading")}</button>
        <button type="button" className="dr-text" onClick={() => { setAsking(false); onCancel(going.map((item) => item.key)); onClear(); }}>{t("drive.upload.cancelUploads")}</button>
      </div>
    </div>}
    {!collapsed && <>
      {going.length > 0 && <div className="dr-up-left"><span>{timeLeft}</span>
        <button type="button" className="dr-text" onClick={() => onCancel(going.map((item) => item.key))}>{t("drive.upload.cancel")}</button></div>}
      <ul className="dr-up-list">
        {items.map((item) => {
          const Icon = uploadIcon({ name: item.name });
          const fraction = item.size ? Math.min(1, item.sent / item.size) : 0;
          const error = item.error?.id ? t(item.error.id) : item.error?.text;
          return <li key={item.key} className={`dr-up-row is-${item.state}`} aria-label={item.name}>
            <Icon size={24} strokeWidth={2} className={`dr-mark tone-${uploadTone({ name: item.name })}`} aria-hidden/>
            <span className="dr-up-name" title={error ?? item.name}>{item.name}{error && <small>{error}</small>}</span>
            <span className="dr-up-state">
              {active(item) && <>
                <Ring fraction={fraction} label={t("drive.upload.percent", { name: item.name, percent: Math.round(fraction * 100) })}/>
                <button type="button" className="dr-icon dr-up-action" aria-label={t("drive.upload.cancelItem", { name: item.name })} title={t("drive.upload.cancel")}
                  onClick={() => onCancel([item.key])}><X size={20}/></button>
              </>}
              {item.state === "done" && <>
                <CircleCheck size={24} className="dr-up-ok" aria-label={t("drive.upload.uploaded", { name: item.name })}/>
                <button type="button" className="dr-icon dr-up-action" aria-label={t("drive.upload.showLocation")} title={t("drive.upload.showLocation")}
                  onClick={() => onShow(item)}><FolderOpen size={20}/></button>
              </>}
              {item.state === "failed" && <>
                <CircleAlert size={24} className="dr-up-error" aria-hidden/>
                <button type="button" className="dr-icon dr-up-action" aria-label={t("drive.upload.retryItem", { name: item.name })} title={t("drive.upload.retry")}
                  onClick={() => onRetry(item.key)}><RefreshCw size={20}/></button>
              </>}
              {item.state === "canceled" && <small className="dr-up-note">{t("drive.upload.canceledOne")}</small>}
            </span>
          </li>;
        })}
      </ul>
    </>}
  </section>;
}
