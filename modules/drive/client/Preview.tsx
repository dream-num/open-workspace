import { ArrowLeft, ChevronDown, Download, EllipsisVertical, Lock, Pencil, Star, Trash2, StarFilled } from "@open-workspace/client-core/ui/icons";
import { lazy, Suspense, useEffect, useState, type FormEvent } from "react";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { appById, appName, appOfKind, returnLabel, type FileViewProps } from "@open-workspace/client-core/apps";
import { PageSurface } from "@open-workspace/client-core/frames/PageSurface";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PreviewMedia } from "@open-workspace/client-core/ui/PreviewMedia";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { formatBytes, type Kind } from "@open-workspace/client-core/model";
import { AppPanels } from "@open-workspace/client-core/panels";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText, FileDialog, filePath, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { readUpload, stashPreviewSnapshot, updateFile } from "@open-workspace/client-core/storage";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { editorsFor, isOfficePreviewable, officeFormatLabel, uploadIcon, uploadTone, viewerFor } from "@open-workspace/client-core/uploads";
import { editUpload } from "./edit-upload";
import "./drive.css";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { composing, limited, limitedInput, NAME_LENGTH, UserText } from "@open-workspace/client-core/text";
import { fileLabel } from "./FileName";

// The Markdown renderer and Office read-only viewer load on demand so the entry script stays small.
// If Markdown cannot be loaded the file is still readable as the text it is.
const Markdown = lazy(() => import("./Markdown").catch(() => ({ default: ({ source }: { source: string }) => <pre>{source}</pre> })));
const OfficePreview = lazy(() => import("./OfficePreview"));
// Text beyond this is left to the download: a preview does not need to hold a whole log in the page.
const TEXT_LIMIT = 2 * 1024 * 1024;

/** What the app that opens a kind of file is called. */
const productName = (kind: Kind) => { const app = appOfKind(kind); return app ? appName(app) : ""; };

/**
 * The viewer for a file Drive keeps as it was uploaded: pictures, video, audio, PDF, Office documents, Markdown and text
 * are shown read-only; anything else offers a download. Office and PDF files can be edited by creating a collaborative copy.
 */
export default function Preview({ file, files, back, returnTo }: FileViewProps) {
  const t = useT();
  const session = useSession();
  const workspace = session?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const [blob, setBlob] = useState<Blob>();
  const [url, setUrl] = useState<string>();
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [citation, setCitation] = useState<{ passage?: KnowledgePassage; stale?: boolean }>();
  const [previewSnapshot, setPreviewSnapshot] = useState<unknown>(undefined);
  const [copyDialog, setCopyDialog] = useState<{ kind: Kind; name: string } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState("");
  const hash = location.hash;
  useEffect(() => {
    let live = true;
    const params = new URLSearchParams(hash.split("?")[1]), id = params.get("passage"), revision = params.get("revision");
    setCitation(undefined);
    if (id && revision) void callCapability<KnowledgePassage>("knowledge.passage.get", { id }).then(hit => {
      if (live) setCitation(hit.resource.workspace === workspace && hit.resource.type === FILE_RESOURCE && hit.resource.id === file.id && hit.revision === revision
        ? { passage: hit } : { stale: true });
    }, () => { if (live) setCitation({ stale: true }); });
    return () => { live = false; };
  }, [hash, file.id, file.savedAt, workspace]);
  const page = citation?.passage?.anchor.kind === "page" ? citation.passage.anchor.page : undefined;
  const [renaming, setRenaming] = useState(false);
  // A picture the browser cannot decode, such as a TIFF or a HEIC, has no preview rather than a broken picture.
  const [undecoded, setUndecoded] = useState<string>();
  const broken = undecoded === `${file.id}:${file.savedAt}`;
  const viewer = viewerFor(file);
  const editors = editorsFor(file);
  const officePreview = isOfficePreviewable(file) && editors.length > 0;
  const format = officeFormatLabel(file);
  const { name } = fileLabel(file);
  const awaitingBytes = waiting || (!blob && (!file.savedAt || Boolean(error)));
  const Icon = uploadIcon(file);

  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    setBlob(undefined);
    setText(undefined);
    setUrl(undefined);
    setPreviewSnapshot(undefined);
    setError("");
    setWaiting(false);
    void readUpload(file.id).then(async (stored) => {
      if (!live) return;
      if (stored === undefined) { setWaiting(true); return; }
      setBlob(stored);
      if (viewer === "markdown" || viewer === "text") {
        const content = await stored.slice(0, TEXT_LIMIT).text();
        if (live) setText(content);
      } else if (viewer !== "none") {
        // A PDF is given its type explicitly: the browser's viewer needs it, and uploads often arrive without one.
        objectUrl = URL.createObjectURL(viewer === "pdf" ? stored.slice(0, stored.size, "application/pdf") : stored);
        setUrl(objectUrl);
      }
    }).catch((error: unknown) => { if (live) setError(errorText(error)); });
    return () => { live = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [file.id, file.savedAt, viewer]);

  useEffect(() => {
    if (viewer !== "pdf" || file.trashedAt) return;
    const resource = { workspace, type: FILE_RESOURCE, id: file.id };
    return provideSurface(() => ({
      moduleId: "drive",
      surfaceId: `drive:pdf:${file.id}`,
      providerId: providerId("drive", "pdf"),
      resources: [resource],
      contentRefs: [{ resource, ...capability("drive.pdf.read", { id: file.id }, "the open PDF") }],
      viewState: { pdf: { id: file.id, name: file.name, kind: file.kind, mediaType: file.mediaType } },
    }), "editor");
  }, [viewer, file.id, file.name, file.kind, file.mediaType, file.trashedAt, workspace]);

  useEffect(() => {
    let live = true;
    void updateFile(file.id, { openedAt: Date.now() }).catch((error: unknown) => { if (live) setError(errorText(error)); });
    return () => { live = false; };
  }, [file.id]);

  function openCopyDialog(kind: Kind) {
    setCopyError("");
    setCopyDialog({ kind, name: file.name.replace(/\.[^.]+$/, "") || file.name });
  }

  async function submitCopy(event: FormEvent) {
    event.preventDefault();
    if (!copyDialog || copyBusy) return;
    const copyName = limited(copyDialog.name.trim(), NAME_LENGTH);
    if (!copyName) return;
    setCopyBusy(true);
    setCopyError("");
    try {
      // The conversion runs on the workspace server; without it the new file could never open.
      if (!(await serverStatus(true))?.ok) throw new Error(t("drive.startTheWorkspaceServerPnpmServe"));
      const copy = await editUpload(file, copyDialog.kind, copyName);
      if (previewSnapshot !== undefined && copyDialog.kind === editors[0]) {
        stashPreviewSnapshot(copy.id, previewSnapshot);
      }
      setCopyDialog(null);
      window.location.hash = filePath(copy);
    } catch (err) {
      setCopyError(errorText(err));
    } finally {
      setCopyBusy(false);
    }
  }
  const act = (operation: () => Promise<unknown>) => { setError(""); void operation().catch((error: unknown) => setError(errorText(error))); };

  return <PageSurface mode="file" app={appById("drive")} title={file.name} chrome={{ bar: false }}>
  <main className="dv">
    <header className="dv-bar">
      {/* Opened from a Chat thread, the arrow leads back there (CHAT-043). */}
      {returnTo ? <a className="dv-button" href={`#${returnTo.route}`} aria-label={t(returnLabel(returnTo))} title={t(returnLabel(returnTo))}><ArrowLeft size={20} className="ow-mirror"/></a>
        : <a className="dv-button" href={back} aria-label={t("drive.close")} title={t("drive.close")}><ArrowLeft size={20} className="ow-mirror"/></a>}
      <Icon size={20} className="dv-kind" aria-hidden/>
      <h1 title={file.name} aria-label={file.name}><UserText>{name}</UserText></h1>
      {file.aiDisclosure?.containsAiGenerated && <span className="dr-ai-badge" data-testid="drive-preview-ai-badge" title={t("drive.aiDisclosure.means")}>{t("drive.aiDisclosure.containsAi")}</span>}
      {format && <span className={`dv-original-badge tone-${uploadTone(file)}`} data-testid="drive-preview-original-badge" title={t("drive.preview.originalTooltip")}>
        <Lock size={16} aria-hidden/>
        <span>{t("drive.preview.originalBadge", { format })}</span>
      </span>}
      <span className="dv-space"/>
      {viewer === "pdf" && <AppPanels current="drive"/>}
      {editors.length > 0 && (
        <div className={`dv-edit-group ${editors.length > 1 ? "dv-edit-group-split" : ""}`}>
          <button
            type="button"
            className="primary dv-edit-btn"
            data-testid="drive-preview-edit-btn"
            disabled={awaitingBytes}
            title={t("drive.preview.editWithApp", { app: productName(editors[0]) })}
            onClick={() => openCopyDialog(editors[0])}
          >
            <Pencil size={16} aria-hidden/>
            <span>{t("drive.preview.edit")}</span>
          </button>
          {editors.length > 1 && (
            <Popover
              className={`dv-edit-split ${awaitingBytes ? "is-disabled" : ""}`}
              label={t("drive.preview.editOptions")}
              icon={<ChevronDown size={16}/>}
            >
              {editors.map((kind) => (
                <button key={kind} type="button" disabled={awaitingBytes} onClick={() => openCopyDialog(kind)}>
                  <ProductIcon kind={kind} size={20}/>
                  <span>{t("drive.preview.editAsCopy", { app: productName(kind) })}</span>
                </button>
              ))}
            </Popover>
          )}
        </div>
      )}
      <button type="button" className="dv-button" aria-label={t("drive.download")} title={t("drive.download")} disabled={!blob}
        onClick={() => { if (blob) download(blob, file.name); }}><Download size={20}/></button>
      <Popover className="dv-menu" label={t("drive.moreActions")} icon={<EllipsisVertical size={20}/>}>
        <button type="button" onClick={() => setRenaming(true)}><Pencil size={16}/> {t("drive.rename")}</button>
        <button type="button" onClick={() => act(() => updateFile(file.id, { starred: !file.starred }))}>
          {file.starred ? <StarFilled size={16}/> : <Star size={16}/>} {t(file.starred ? "drive.removeStar" : "drive.addStar")}</button>
        <button type="button" className="destructive" onClick={() => act(async () => {
          await updateFile(file.id, { trashedAt: Date.now() });
          window.location.hash = back;
        })}><Trash2 size={16}/> {t("drive.moveToTrash2")}</button>
      </Popover>
    </header>
    {citation?.stale && <p role="status" className="dv-note">{t("drive.citationChanged")}</p>}
    {error && <p className="error dv-error" role="alert">{error}</p>}
    <div className={`dv-stage ${officePreview ? "dv-office" : `dv-${broken ? "none" : viewer}`}`}>
      {!error && (waiting || (!officePreview && viewer !== "none" && !blob)) &&
        <LoadingBar placement="overlay" label={t("drive.waitingForFileContent")}/>}
      {viewer === "image" && url && !broken && <PreviewMedia kind="image" src={url} name={file.name} onError={() => setUndecoded(`${file.id}:${file.savedAt}`)}/>}
      {viewer === "video" && url && <PreviewMedia kind="video" src={url} name={file.name}/>}
      {viewer === "audio" && url && <div className="dv-card"><Icon size={48}/><PreviewMedia kind="audio" src={url} name={file.name}/></div>}
      {viewer === "pdf" && url && <PreviewMedia kind="pdf" src={page ? url + "#page=" + page : url} name={file.name}/>}
      {viewer === "markdown" && text !== undefined && <Suspense fallback={<LoadingBar placement="overlay"/>}>
        <Markdown source={text} offset={citation?.passage?.anchor.kind === "paragraph" ? citation.passage.anchor.start : undefined}/>
      </Suspense>}
      {viewer === "text" && text !== undefined && <article className="dv-paper"><pre>{text}</pre>
        {(blob?.size ?? 0) > TEXT_LIMIT && <p className="dv-note">{t("drive.thePreviewShowsTheBeginningOf")}</p>}</article>}
      {/* A single indicator spans the download, the viewer chunk and conversion of the original. */}
      {officePreview && !waiting && !error && <div className="dv-office-loading" data-testid="drive-office-preview-loading">
        <LoadingBar label={t("drive.preview.loadingOffice", { name })}/>
      </div>}
      {officePreview && !waiting && blob && (
        <Suspense fallback={null}>
          <OfficePreview
            file={file}
            blob={blob}
            editorKind={editors[0]}
            passage={citation?.passage}
            onSnapshot={setPreviewSnapshot}
            onDownload={() => download(blob, file.name)}
            onEdit={() => openCopyDialog(editors[0])}
          />
        </Suspense>
      )}
      {(viewer === "none" || broken) && !officePreview && !waiting && <div className="dv-card">
        <Icon size={48}/>
        <strong>{t("drive.noPreviewAvailable")}</strong>
        <span>{formatBytes(file.size ?? 0)}</span>
        <div>
          {editors[0] && <button type="button" className="primary" disabled={awaitingBytes} onClick={() => openCopyDialog(editors[0])}>
            {t("drive.preview.editWithApp", { app: productName(editors[0]) })}</button>}
          <button type="button" className="secondary" disabled={!blob} onClick={() => { if (blob) download(blob, file.name); }}>
            <Download size={16}/> {t("drive.download")}</button>
        </div>
      </div>}
    </div>
    {copyDialog && <Dialog title={t("drive.copyDialog.title")} className="dv-copy-dialog" onClose={() => { if (!copyBusy) setCopyDialog(null); }}>
      <form className="dv-copy-form" data-testid="drive-edit-copy-dialog" onSubmit={(event) => void submitCopy(event)}>
        <p className="dv-copy-body">{t("drive.copyDialog.body", { name: file.name, app: productName(copyDialog.kind) })}</p>
        <label className="dv-copy-field">
          <span>{t("drive.copyDialog.nameLabel")}</span>
          <input
            type="text"
            value={copyDialog.name}
            dir="auto"
            disabled={copyBusy}
            autoFocus
            required
            onChange={(event) => setCopyDialog((current) => current ? { ...current, name: limitedInput(event, NAME_LENGTH) } : current)}
            onKeyDown={(event) => { if (event.key === "Enter" && composing(event)) event.preventDefault(); }}
          />
        </label>
        {editors.length > 1 && <div className="dv-copy-apps" role="radiogroup" aria-label={t("drive.copyDialog.appLabel")}>
          <span className="dv-copy-apps-label">{t("drive.copyDialog.appLabel")}</span>
          <div className="dv-copy-app-pills">
            {editors.map((kind) => (
              <button
                key={kind}
                type="button"
                role="radio"
                aria-checked={copyDialog.kind === kind}
                className={`dv-copy-app-pill ${copyDialog.kind === kind ? "active" : ""}`}
                disabled={copyBusy}
                onClick={() => setCopyDialog((current) => current ? { ...current, kind } : current)}
              >
                <ProductIcon kind={kind} size={18}/>
                <span>{productName(kind)}</span>
              </button>
            ))}
          </div>
        </div>}
        {copyError && <p className="error" role="alert">{copyError}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={copyBusy} onClick={() => setCopyDialog(null)}>
            {t("workspace.cancel")}
          </button>
          <button type="submit" className="primary" data-testid="drive-edit-copy-confirm" disabled={copyBusy || !copyDialog.name.trim()}>
            {t(copyBusy ? "drive.copyDialog.creating" : "drive.copyDialog.confirm")}
          </button>
        </div>
      </form>
    </Dialog>}
    {renaming && <FileDialog action={{ type: "name", file }} files={files} onClose={() => setRenaming(false)}
      onSubmit={async (value) => { await updateFile(file.id, { name: value }); }}/>}
  </main>
  </PageSurface>;
}
