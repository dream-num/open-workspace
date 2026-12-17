import { Download, ProgressActivity, RefreshCw } from "@open-workspace/client-core/ui/icons";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { useOfficePreview } from "@open-workspace/client-core/editor/office-preview";
import { useT } from "@open-workspace/client-core/i18n";
import type { Kind, WorkspaceFile } from "@open-workspace/client-core/model";
import { uploadIcon } from "@open-workspace/client-core/uploads";
import { fileLabel } from "./FileName";

export interface OfficePreviewProps {
  file: WorkspaceFile;
  blob: Blob;
  editorKind: Kind;
  passage?: KnowledgePassage;
  onSnapshot: (snapshot: unknown) => void;
  onDownload: () => void;
  onEdit: () => void;
}


/**
 * Inline read-only viewer for original uploaded Office files (DOCX/DOC/XLSX/XLS/PPTX/PPT).
 * Loads the product editor dynamically through the platform app registry (preserving module boundaries),
 * converts the uploaded bytes into a snapshot once in a short-lived off-screen instance, hands the snapshot back to
 * `Preview.tsx` for reuse on "Create copy & edit", and mounts the viewer strictly read-only.
 */
export default function OfficePreview({ file, blob, editorKind, passage, onSnapshot, onDownload }: OfficePreviewProps) {
  const t = useT();
  const Icon = uploadIcon(file);
  const { hostRef, state, offline, errorDetail, passageStatus, retry } = useOfficePreview(file, blob, editorKind, t("drive.preview.officeUnavailable"), onSnapshot, passage);
  return (
    <div className={`dv-office-stage ${state === "error" ? "is-error" : ""}`}>
      <div
        ref={hostRef}
        className="dv-office-host"
        data-testid="drive-office-preview-host"
        data-readonly="true"
        data-passage-status={passageStatus}
        data-state={state}
        hidden={state === "error"}
      />
      {passageStatus === "unavailable" && <p role="status" className="dv-note">{t("drive.citationChanged")}</p>}
      {state === "loading" && (
        <div className="dv-office-loading" role="status" data-testid="drive-office-preview-loading">
          <ProgressActivity size={24} className="dv-spinner" aria-hidden/>
          <span>{t("drive.preview.loadingOffice", { name: fileLabel(file).name })}</span>
        </div>
      )}
      {state === "error" && (
        <div className="dv-card dv-office-error" role="alert" data-testid="drive-office-preview-error">
          <Icon size={48} aria-hidden/>
          <strong>{t("drive.preview.officeUnavailable")}</strong>
          <span>{offline ? t("drive.startTheWorkspaceServerPnpmServe") : (errorDetail && errorDetail !== t("drive.preview.officeUnavailable") ? errorDetail : "")}</span>
          <div>
            <button type="button" className="secondary" onClick={retry}>
              <RefreshCw size={16} aria-hidden/>
              {t("drive.preview.retry")}
            </button>
            <button type="button" className="secondary" onClick={onDownload}>
              <Download size={16} aria-hidden/>
              {t("drive.download")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
