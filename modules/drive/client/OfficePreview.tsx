import { Download, ProgressActivity, RefreshCw } from "@open-workspace/client-core/ui/icons";
import { useEffect, useRef, useState } from "react";
import { kindById } from "@open-workspace/client-core/apps";
import type { EditorSession } from "@open-workspace/client-core/editor/session";
import { formFactor as currentFormFactor } from "@open-workspace/client-core/form-factor";
import { getLocale, loadLocale, useT } from "@open-workspace/client-core/i18n";
import type { Kind, WorkspaceFile } from "@open-workspace/client-core/model";
import { serverStatus } from "@open-workspace/client-core/server";
import { errorText } from "@open-workspace/client-core/shell";
import { uploadIcon } from "@open-workspace/client-core/uploads";

export interface OfficePreviewProps {
  file: WorkspaceFile;
  blob: Blob;
  editorKind: Kind;
  onSnapshot: (snapshot: unknown) => void;
  onDownload: () => void;
  onEdit: () => void;
}

type PreviewState = "loading" | "ready" | "error";

/**
 * Inline read-only viewer for original uploaded Office files (DOCX/DOC/XLSX/XLS/PPTX/PPT).
 * Loads the product editor dynamically through the platform app registry (preserving module boundaries),
 * converts the uploaded bytes into a snapshot once in a short-lived off-screen instance, hands the snapshot back to
 * `Preview.tsx` for reuse on "Create copy & edit", and mounts the viewer strictly read-only.
 */
export default function OfficePreview({ file, blob, editorKind, onSnapshot, onDownload, onEdit }: OfficePreviewProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;
  void onEdit;

  const [state, setState] = useState<PreviewState>("loading");
  const [offline, setOffline] = useState(false);
  const [errorDetail, setErrorDetail] = useState("");
  const [attempt, setAttempt] = useState(0);
  const Icon = uploadIcon(file);

  useEffect(() => {
    let alive = true;
    let session: EditorSession | undefined;
    const host = hostRef.current;

    setState("loading");
    setOffline(false);
    setErrorDetail("");

    void (async () => {
      try {
        const status = await serverStatus(true);
        if (!alive) return;
        if (!status?.ok) {
          setOffline(true);
          setState("error");
          return;
        }

        const mod = await kindById(editorKind)?.editor?.();
        if (!alive) return;
        if (!mod) throw new Error(t("drive.preview.officeUnavailable"));
        await loadLocale();
        if (!alive) return;

        const previewFile: WorkspaceFile = { ...file, kind: editorKind, id: `preview:${file.id}` };
        const locale = getLocale();
        const form = currentFormFactor();

        // Convert the uploaded binary in a short-lived off-screen editor instance so the original file stays untouched.
        const converterHost = document.createElement("div");
        converterHost.className = "univer-mount dv-office-converter";
        converterHost.style.position = "fixed";
        converterHost.style.inset = "-9999px";
        converterHost.style.width = "800px";
        converterHost.style.height = "600px";
        converterHost.style.pointerEvents = "none";
        converterHost.style.opacity = "0";
        converterHost.setAttribute("aria-hidden", "true");
        document.body.appendChild(converterHost);

        let snapshot: unknown;
        let converter: EditorSession | undefined;
        try {
          converter = await mod.mount(converterHost, previewFile, undefined, { locale, formFactor: form });
          snapshot = await converter.exchange?.importFile?.(new File([blob], file.name));
        } finally {
          try {
            converter?.dispose();
          } catch {
            // Best-effort cleanup of the temporary converter instance.
          }
          converterHost.remove();
        }
        if (!alive) return;
        if (!snapshot) throw new Error(t("drive.preview.officeUnavailable"));

        onSnapshotRef.current(snapshot);

        if (!host) return;
        const mountNode = document.createElement("div");
        mountNode.className = "univer-mount";
        host.replaceChildren(mountNode);

        session = await mod.mount(mountNode, previewFile, snapshot, {
          locale,
          formFactor: form,
          readOnly: true,
        });
        if (!alive) {
          try {
            session.dispose();
          } finally {
            host.replaceChildren();
          }
          session = undefined;
          return;
        }

        void session.readOnly?.(true);
        setState("ready");
      } catch (error) {
        if (!alive) return;
        setErrorDetail(errorText(error));
        setState("error");
      }
    })();

    return () => {
      alive = false;
      const active = session;
      session = undefined;
      try {
        active?.dispose();
      } catch {
        // Ignore cleanup errors on unmount.
      }
      host?.replaceChildren();
    };
    // `t` is derived from locale which triggers a full remount via parent when changed; avoid re-converting on label re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.savedAt, blob, editorKind, attempt]);

  return (
    <div className={`dv-office-stage ${state === "error" ? "is-error" : ""}`}>
      <div
        ref={hostRef}
        className="dv-office-host"
        data-testid="drive-office-preview-host"
        data-readonly="true"
        data-state={state}
        hidden={state === "error"}
      />
      {state === "loading" && (
        <div className="dv-office-loading" role="status" data-testid="drive-office-preview-loading">
          <ProgressActivity size={24} className="dv-spinner" aria-hidden/>
          <span>{t("drive.preview.loadingOffice", { name: file.name })}</span>
        </div>
      )}
      {state === "error" && (
        <div className="dv-card dv-office-error" role="alert" data-testid="drive-office-preview-error">
          <Icon size={48} aria-hidden/>
          <strong>{t("drive.preview.officeUnavailable")}</strong>
          <span>{offline ? t("drive.startTheWorkspaceServerPnpmServe") : (errorDetail && errorDetail !== t("drive.preview.officeUnavailable") ? errorDetail : "")}</span>
          <div>
            <button type="button" className="secondary" onClick={() => setAttempt((count) => count + 1)}>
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
