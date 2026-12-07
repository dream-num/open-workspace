import { ArrowLeft, Download, EllipsisVertical, Pencil, Star, Trash2, StarFilled } from "@open-workspace/client-core/ui/icons";
import { lazy, Suspense, useEffect, useState } from "react";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { appName, appOfKind, returnLabel, type FileViewProps } from "@open-workspace/client-core/apps";
import { formatBytes, type Kind } from "@open-workspace/client-core/model";
import { AppPanels } from "@open-workspace/client-core/panels";
import { serverStatus } from "@open-workspace/client-core/server";
import { download, errorText, FileDialog, filePath, Popover, ProductIcon } from "@open-workspace/client-core/shell";
import { createFromUpload, readUpload, updateFile } from "@open-workspace/client-core/storage";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { editorsFor, uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import "./drive.css";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { UserText } from "@open-workspace/client-core/text";

// The Markdown renderer is the largest part of the viewer; it loads when a Markdown file opens.
// If it cannot be loaded the file is still readable as the text it is.
const Markdown = lazy(() => import("./Markdown").catch(() => ({ default: ({ source }: { source: string }) => <pre>{source}</pre> })));
// Text beyond this is left to the download: a preview does not need to hold a whole log in the page.
const TEXT_LIMIT = 2 * 1024 * 1024;

/** What the app that opens a kind of file is called. */
const productName = (kind: Kind) => { const app = appOfKind(kind); return app ? appName(app) : ""; };

/**
 * The viewer for a file Drive keeps as it was uploaded: pictures, video, audio, PDF, Markdown and text are shown,
 * anything else offers a download. Office and PDF files can be opened with an editor, which converts a copy.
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
  const [citation, setCitation] = useState<{ page?: number; stale?: boolean }>();
  const hash = location.hash;
  useEffect(() => {
    let live = true;
    const params = new URLSearchParams(hash.split("?")[1]), id = params.get("passage"), revision = params.get("revision");
    setCitation(undefined);
    if (id && revision) void callCapability<KnowledgePassage>("knowledge.passage.get", { id }).then(hit => {
      if (live) setCitation(hit.resource.id === file.id && hit.revision === revision
        ? { page: hit.anchor.kind === "page" ? hit.anchor.page : undefined } : { stale: true });
    }, () => { if (live) setCitation({ stale: true }); });
    return () => { live = false; };
  }, [hash, file.id, file.savedAt]);
  const [renaming, setRenaming] = useState(false);
  const viewer = viewerFor(file);
  const editors = editorsFor(file);
  const awaitingBytes = waiting || (!blob && (!file.savedAt || Boolean(error)));
  const Icon = uploadIcon(file);

  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    setBlob(undefined);
    setText(undefined);
    setUrl(undefined);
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

  async function openWith(kind: Kind) {
    setError("");
    try {
      // The conversion runs on the workspace server; without it the new file could never open.
      if (!(await serverStatus(true))?.ok) throw new Error(t("drive.startTheWorkspaceServerPnpmServe"));
      window.location.hash = filePath(await createFromUpload(file.id, kind));
    } catch (error) {
      setError(errorText(error));
    }
  }
  const act = (operation: () => Promise<unknown>) => { setError(""); void operation().catch((error: unknown) => setError(errorText(error))); };

  return <main className="dv">
    <header className="dv-bar">
      {/* Opened from a Chat thread, the arrow leads back there (CHAT-043). */}
      {returnTo ? <a className="dv-button" href={`#${returnTo.route}`} aria-label={t(returnLabel(returnTo))} title={t(returnLabel(returnTo))}><ArrowLeft size={22} className="ow-mirror"/></a>
        : <a className="dv-button" href={back} aria-label={t("drive.close")} title={t("drive.close")}><ArrowLeft size={22} className="ow-mirror"/></a>}
      <Icon size={22} className="dv-kind" aria-hidden/>
      <h1 title={file.name}><UserText>{file.name}</UserText></h1>
      {file.aiDisclosure?.containsAiGenerated && <span className="dr-ai-badge" data-testid="drive-preview-ai-badge" title={t("drive.aiDisclosure.means")}>{t("drive.aiDisclosure.containsAi")}</span>}
      {editors.length > 0 && <div className="dv-open">
        <button type="button" disabled={awaitingBytes} onClick={() => void openWith(editors[0])}>
          <ProductIcon kind={editors[0]} size={20}/>{t("drive.openWithApp", { app: productName(editors[0]) })}
        </button>
        {editors.slice(1).map((kind) => <button type="button" key={kind} disabled={awaitingBytes} onClick={() => void openWith(kind)}>
          <ProductIcon kind={kind} size={20}/>{t(productName(kind))}
        </button>)}
      </div>}
      <span className="dv-space"/>
      {viewer === "pdf" && <AppPanels current="drive"/>}
      <button type="button" className="dv-button" aria-label={t("drive.download")} title={t("drive.download")} disabled={!blob}
        onClick={() => { if (blob) download(blob, file.name); }}><Download size={21}/></button>
      <Popover className="dv-menu" label={t("drive.moreActions")} icon={<EllipsisVertical size={21}/>}>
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
    <div className={`dv-stage dv-${viewer}`}>
      {waiting && <p role="status">{t("drive.waitingForFileContent")}</p>}
      {viewer === "image" && url && <img src={url} alt={file.name}/>}
      {viewer === "video" && url && <video src={url} controls/>}
      {viewer === "audio" && url && <div className="dv-card"><Icon size={56} strokeWidth={1.2}/><audio src={url} controls/></div>}
      {viewer === "pdf" && url && <iframe src={citation?.page ? url + "#page=" + citation.page : url} title={file.name}/>}
      {viewer === "markdown" && text !== undefined && <article className="dv-paper dv-prose">
        <Suspense fallback={null}><Markdown source={text}/></Suspense></article>}
      {viewer === "text" && text !== undefined && <article className="dv-paper"><pre>{text}</pre>
        {(blob?.size ?? 0) > TEXT_LIMIT && <p className="dv-note">{t("drive.thePreviewShowsTheBeginningOf")}</p>}</article>}
      {viewer === "none" && !waiting && <div className="dv-card">
        <Icon size={56} strokeWidth={1.2}/>
        <strong>{t("drive.noPreviewAvailable")}</strong>
        <span>{formatBytes(file.size ?? 0)}</span>
        <div>
          {editors[0] && <button type="button" className="primary" disabled={awaitingBytes} onClick={() => void openWith(editors[0])}>
            {t("drive.openWithApp", { app: productName(editors[0]) })}</button>}
          <button type="button" className="secondary" disabled={!blob} onClick={() => { if (blob) download(blob, file.name); }}>
            <Download size={16}/> {t("drive.download")}</button>
        </div>
      </div>}
    </div>
    {renaming && <FileDialog action={{ type: "name", file }} files={files} onClose={() => setRenaming(false)}
      onSubmit={async (value) => { await updateFile(file.id, { name: value }); }}/>}
  </main>;
}
