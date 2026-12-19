import { useState } from "react";
import { describe } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { formatBytes, isDocument } from "@open-workspace/client-core/model";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CircleAlert, Lock, ProgressActivity, X } from "@open-workspace/client-core/ui/icons";
import { extension, uploadFormatLabel, uploadIcon, uploadTone, viewerFor } from "@open-workspace/client-core/uploads";
import { routes } from "@open-workspace/core/api";
import { documentRoute } from "@open-workspace/core/navigation";
import type { RunAttachment } from "@open-workspace/copilot-contracts";

/** Maximum number of Drive files that can be attached to a single Copilot turn. */
export const MAX_COPILOT_ATTACHMENTS = 10;

export interface PendingAttachment {
  key: string;
  id?: string;
  name: string;
  kind: string;
  mediaType?: string;
  size?: number;
  localPreviewUrl?: string;
  uploading?: boolean;
  error?: string;
}

export function isImageAttachment(file: { name: string; kind: string; mediaType?: string }): boolean {
  return file.kind === "upload" && viewerFor({ name: file.name, mediaType: file.mediaType }) === "image";
}

export function attachmentMeta(
  file: { name: string; kind: string; mediaType?: string; size?: number },
  fallbackLabel: string,
): string {
  if (isDocument(file.kind)) return describe(file.kind).label;
  const suffix = uploadFormatLabel(file) ?? extension(file.name).toUpperCase();
  const label = suffix || fallbackLabel;
  return typeof file.size === "number" && file.size >= 0 ? `${label} · ${formatBytes(file.size)}` : label;
}

export function AttachmentIcon({ file, size = 20 }: { file: { name: string; kind: string; mediaType?: string }; size?: number }) {
  if (isDocument(file.kind)) return <ProductIcon kind={file.kind} size={size}/>;
  const Icon = uploadIcon({ name: file.name, mediaType: file.mediaType });
  return <Icon size={size} className={`cp-att-icon cp-att-tone-${uploadTone({ name: file.name, mediaType: file.mediaType })}`} aria-hidden/>;
}

/** Pending attachment cards rendered inside `.cp-composer` right above the textarea when files are staged. */
export function PendingAttachmentTray({ items, onRemove, disabled }: {
  items: PendingAttachment[];
  onRemove: (key: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  if (!items.length) return null;
  return <div className="cp-attachments-tray" role="list" aria-label={t("copilot.attachments.attached")}>
    {items.map((item) => {
      const state = item.error ? "error" : item.uploading ? "uploading" : "ready";
      const previewSrc = item.localPreviewUrl || (item.id ? routes.fileContent(item.id) : undefined);
      if (isImageAttachment(item) && previewSrc) {
        return <div
          key={item.key}
          className="cp-att-thumb"
          role="listitem"
          data-state={state}
          title={item.error ? `${item.name} — ${item.error}` : item.name}
        >
          <img src={previewSrc} alt={item.name}/>
          {item.uploading && <span className="cp-att-thumb-overlay" role="status" aria-label={t("copilot.attachments.uploading")}>
            <ProgressActivity size={18} className="cp-spin" aria-hidden/>
          </span>}
          {item.error && <span className="cp-att-thumb-overlay cp-att-thumb-error" role="alert" title={item.error}>
            <CircleAlert size={18} aria-hidden/>
          </span>}
          <button
            type="button"
            className="cp-att-remove"
            disabled={disabled}
            aria-label={t("copilot.attachments.remove", { name: item.name })}
            title={t("copilot.attachments.remove", { name: item.name })}
            onClick={() => onRemove(item.key)}
          >
            <X size={14} aria-hidden/>
          </button>
        </div>;
      }
      return <div
        key={item.key}
        className="cp-att-card"
        role="listitem"
        data-state={state}
        title={item.error ? `${item.name} — ${item.error}` : item.name}
      >
        <span className="cp-att-card-icon">
          {item.error
            ? <CircleAlert size={18} className="cp-att-icon-error" aria-hidden/>
            : item.uploading
              ? <ProgressActivity size={18} className="cp-spin cp-att-icon-busy" aria-hidden/>
              : <AttachmentIcon file={item} size={20}/>}
        </span>
        <span className="cp-att-card-body">
          <span className="cp-att-card-name"><UserText>{item.name}</UserText></span>
          <span className="cp-att-card-meta">
            {item.error ? item.error : item.uploading ? t("copilot.attachments.uploading") : attachmentMeta(item, t("copilot.attachments.file"))}
          </span>
        </span>
        <button
          type="button"
          className="cp-att-remove cp-att-card-remove"
          disabled={disabled}
          aria-label={t("copilot.attachments.remove", { name: item.name })}
          title={t("copilot.attachments.remove", { name: item.name })}
          onClick={() => onRemove(item.key)}
        >
          <X size={14} aria-hidden/>
        </button>
      </div>;
    })}
  </div>;
}

function TurnImageAttachment({ att }: { att: RunAttachment }) {
  const t = useT();
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const href = `#${documentRoute(att.id)}`;
  if (broken) {
    return <a className="cp-turn-att-card" role="listitem" href={href} target="_blank" rel="noopener noreferrer" title={att.name} aria-label={t("copilot.attachments.openFile", { name: att.name })}>
      <span className="cp-att-card-icon"><AttachmentIcon file={att} size={20}/></span>
      <span className="cp-att-card-body">
        <span className="cp-att-card-name"><UserText>{att.name}</UserText></span>
        <span className="cp-att-card-meta">{attachmentMeta(att, t("copilot.attachments.file"))}</span>
      </span>
    </a>;
  }
  return <a className="cp-turn-att-image" role="listitem" href={href} target="_blank" rel="noopener noreferrer" title={att.name} aria-label={t("copilot.attachments.openFile", { name: att.name })}>
    {!loaded && <LoadingBar placement="overlay" label={t("workspace.resourceCard.loading")}/>}
    <img src={routes.fileContent(att.id)} alt={att.name} loading="lazy" onLoad={() => setLoaded(true)} onError={() => setBroken(true)}/>
  </a>;
}

/** Sent attachments rendered above the user's prompt bubble inside a conversation turn. */
export function TurnAttachments({ attachments }: { attachments?: RunAttachment[] }) {
  const t = useT();
  if (!attachments?.length) return null;
  return <div className="cp-turn-attachments" role="list" aria-label={t("copilot.attachments.attached")}>
    {attachments.map((att) => {
      if (att.state && att.state !== "ok") {
        return <div key={att.id} className="cp-turn-att-card cp-turn-att-unavailable" role="listitem" data-state={att.state}>
          <span className="cp-att-card-icon">
            {att.state === "restricted" ? <Lock size={16} aria-hidden/> : <CircleAlert size={16} aria-hidden/>}
          </span>
          <span className="cp-att-card-body">
            <span className="cp-att-card-name"><UserText>{att.name}</UserText></span>
            <span className="cp-att-card-meta">{t(`copilot.attachments.state.${att.state}`)}</span>
          </span>
        </div>;
      }
      if (isImageAttachment(att)) return <TurnImageAttachment key={att.id} att={att}/>;
      return <a
        key={att.id}
        className="cp-turn-att-card"
        role="listitem"
        href={`#${documentRoute(att.id)}`}
        target="_blank" rel="noopener noreferrer"
        title={att.name}
        aria-label={t("copilot.attachments.openFile", { name: att.name })}
      >
        <span className="cp-att-card-icon"><AttachmentIcon file={att} size={20}/></span>
        <span className="cp-att-card-body">
          <span className="cp-att-card-name"><UserText>{att.name}</UserText></span>
          <span className="cp-att-card-meta">{attachmentMeta(att, t("copilot.attachments.file"))}</span>
        </span>
      </a>;
    })}
  </div>;
}
