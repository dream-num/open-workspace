import { kindById } from "@open-workspace/client-core/apps";
import { useOfficePreview } from "@open-workspace/client-core/editor/office-preview";
import { useT } from "@open-workspace/client-core/i18n";
import { can, formatBytes, type WorkspaceFile } from "@open-workspace/client-core/model";
import { fileAsNow, readContent } from "@open-workspace/client-core/storage";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { PreviewMedia } from "@open-workspace/client-core/ui/PreviewMedia";
import { ExternalLink, Play, ProgressActivity, X } from "@open-workspace/client-core/ui/icons";
import { editorsFor, isOfficePreviewable, uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import { routes } from "@open-workspace/core/api";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ImageLightbox, releaseMediaElement } from "./MediaViewer";
import type { QueuedAttachment } from "./upload-queue";

const TEXT_LIMIT = 2 * 1024 * 1024;
const nativeOffice = new Set(["doc", "smartdoc", "sheet", "slide"]);

// The standalone preview cannot enforce the Drive editor's watermark or copy and print restrictions.
function canPreview(file: WorkspaceFile) {
  return !file.protected && !file.watermark && can(file, "canRead") && can(file, "canPrint")
    && can(file, "canCopy") && can(file, "canDownload") && can(file, "canExport") && can(file, "canDuplicate");
}

type Preview = { file: WorkspaceFile; state: "checking" | "unavailable" | "ready"; src?: string };

type DocumentContent =
  | { type: "office"; source: Blob | { snapshot: unknown }; kind: string }
  | { type: "pdf"; url: string }
  | { type: "text"; text: string; truncated: boolean }
  | { type: "unavailable" };

async function loadDocument(file: WorkspaceFile, local?: File): Promise<DocumentContent> {
  const native = file.kind !== "upload";
  let office: string | undefined;
  if (native && nativeOffice.has(file.kind)) office = file.kind;
  else if (!native && isOfficePreviewable(file)) office = editorsFor(file)[0];
  const viewer = viewerFor(file);
  if (!office && (native || !["text", "markdown", "pdf"].includes(viewer))) return { type: "unavailable" };
  const content = local ?? await readContent(file.id);
  if (office && (native || content instanceof Blob)) {
    return { type: "office", kind: office, source: content instanceof Blob ? content : { snapshot: content } };
  }
  if (!(content instanceof Blob)) return { type: "unavailable" };
  if (viewer === "pdf") {
    // A filename is not a safe MIME type for an iframe. Only embed PDF bytes with an explicit PDF type.
    if (await content.slice(0, 5).text() !== "%PDF-") return { type: "unavailable" };
    return { type: "pdf", url: URL.createObjectURL(content.slice(0, content.size, "application/pdf")) };
  }
  return { type: "text", text: await content.slice(0, TEXT_LIMIT).text(), truncated: content.size > TEXT_LIMIT };
}

function OfficePreview({ file, content }: { file: WorkspaceFile; content: Extract<DocumentContent, { type: "office" }> }) {
  const t = useT();
  const { hostRef, state } = useOfficePreview(file, content.source, content.kind, t("chat.media.noPreview"));
  return <>
    <div ref={hostRef} className="ch-preview-office" data-state={state} hidden={state === "error"}/>
    {state === "loading" && <LoadingBar placement="overlay" label={t("chat.loading")}/>}
    {state === "error" && <p role="alert">{t("chat.media.noPreview")}</p>}
  </>;
}

function DocumentPreview({ file, local }: { file: WorkspaceFile; local?: File }) {
  const t = useT();
  const [content, setContent] = useState<DocumentContent>();
  useEffect(() => {
    let live = true;
    let url: string | undefined;
    void loadDocument(file, local).then(result => {
      if (result.type === "pdf") {
        if (!live) { URL.revokeObjectURL(result.url); return; }
        url = result.url;
      }
      if (live) setContent(result);
    }, () => { if (live) setContent({ type: "unavailable" }); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [file, local]);
  if (!content) return <LoadingBar placement="overlay" label={t("chat.loading")}/>;
  if (content.type === "office") return <OfficePreview file={file} content={content}/>;
  if (content.type === "pdf") return <PreviewMedia kind="pdf" src={content.url} name={file.name}/>;
  if (content.type === "text") return <article><pre>{content.text}</pre>{content.truncated && <p>{t("chat.media.truncated")}</p>}</article>;
  return <p role="status">{t("chat.media.noPreview")}</p>;
}

function PreviewDialog({ file, state, local, src, driveHref, onClose }: Preview & {
  local?: File; driveHref?: string; onClose(): void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);
  const video = src && viewerFor(file) === "video";
  const close = t(video ? "chat.media.closeVideo" : "chat.close");
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const media = dialog.current?.querySelector<HTMLMediaElement>("video, audio");
    return () => releaseMediaElement(media ?? null);
  }, [src]);
  return createPortal(<dialog ref={dialog} className="ch-file-preview" aria-label={file.name} onCancel={onClose}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header className="ch-lightbox-bar">
      <span className="ch-lightbox-title" title={file.name}>{file.name}</span>
      {file.size !== undefined && <small>{formatBytes(file.size)}</small>}
      {driveHref && <a className="ch-lightbox-btn ch-lightbox-drive" href={driveHref} target="_blank" rel="noopener noreferrer"
        aria-label={t("chat.media.openInDrive")} title={t("chat.media.openInDrive")}>
        <ExternalLink size={18} aria-hidden="true"/><span>{t("chat.media.openInDrive")}</span>
      </a>}
      <button type="button" autoFocus className="ch-lightbox-btn" aria-label={close} title={close} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="ch-file-stage">
      {state === "checking" ? <LoadingBar placement="overlay" label={t("chat.loading")}/>
        : state === "unavailable" ? <p role="status">{t("chat.media.noPreview")}</p>
        : failed ? <p role="alert">{t(video ? "chat.media.videoError" : "chat.media.noPreview")}</p>
        : !src ? <DocumentPreview file={file} local={local}/>
        : <PreviewMedia kind={video ? "video" : "audio"} src={src} name={file.name} autoPlay onError={() => setFailed(true)}/>}
    </div>
  </dialog>, document.body);
}

/** Drafts preview the exact local selection even while uploading. Drive bytes are requested only on open. */
export function AttachmentButton({ entry, onEdit }: { entry: QueuedAttachment; onEdit(image: HTMLImageElement): void }) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<Preview>();
  // Escape can make a pointer-opened dialog restore :focus-visible. Keep focus without implying a selection.
  const [pointerPreview, setPointerPreview] = useState(false);
  const { drive, file, name } = entry;
  const info = drive ?? { name, mediaType: file?.type };
  const viewer = drive && drive.kind !== "upload" ? "none" : viewerFor(info);
  const Icon = (drive && drive.kind !== "upload" ? kindById(drive.kind)?.icon : undefined) ?? uploadIcon(info);
  const image = viewer === "image", video = viewer === "video";
  const label = t(image ? "chat.media.viewImage" : video ? "chat.media.playVideo" : "chat.media.preview", { name });
  const thumbnail = drive && !canPreview(drive) ? undefined : entry.preview;
  const showingImage = preview?.src && viewerFor(preview.file) === "image";

  async function open() {
    if (drive) {
      // Permissions can change while a draft is open. A late reply must not reopen a dismissed dialog.
      const pending: Preview = { file: drive, state: "checking" };
      setPreview(pending);
      const current = await fileAsNow(drive.id).catch(() => null);
      setPreview(active => {
        if (active !== pending) return active;
        if (!current || !canPreview(current)) return { file: drive, state: "unavailable" };
        const media = current.kind === "upload" && ["image", "video", "audio"].includes(viewerFor(current));
        return { file: current, state: "ready", src: media ? routes.fileContent(current.id) : undefined };
      });
      return;
    }
    if (!file) return;
    const source = { id: entry.key, kind: "upload", name, mediaType: file.type, size: file.size, parentId: null, createdAt: 0, modifiedAt: 0 };
    const src = image || video || viewer === "audio" ? URL.createObjectURL(file) : undefined;
    setPreview({ file: source, state: "ready", src });
  }
  function close() {
    setPreview(undefined);
    // The native dialog keeps the rest of the page inert until React unmounts it.
    if (!showingImage) requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  useEffect(() => () => {
    if (preview?.src && file) URL.revokeObjectURL(preview.src);
  }, [preview, file]);

  return <>
    <button type="button" ref={trigger} className="ch-queue-open" aria-label={label} aria-haspopup="dialog" title={label}
      data-pointer-preview={pointerPreview || undefined}
      onClick={event => { setPointerPreview(event.detail > 0); void open(); }}
      onBlur={() => { if (!preview) setPointerPreview(false); }}>
      <span className="ch-queue-thumb" aria-hidden="true">
        {thumbnail ? <img src={thumbnail} alt="" draggable={false}/>
          : entry.state === "uploading" ? <ProgressActivity size={16} className="ch-spin"/> : <Icon size={18}/>}
        {video && thumbnail && <span className="ch-queue-play"><Play size={18} filled/></span>}
      </span>
      <span className="ch-queue-meta">
        <span className="ch-queue-name">{name}</span>
        {entry.state === "uploading" && <small className="ch-queue-status" role="status">{t("chat.uploading")}</small>}
        {entry.state === "ready" && <small className="ch-queue-status ready">{t("chat.upload.ready")}</small>}
        {entry.state === "failed" && <small className="ch-queue-status failed" role="alert">{entry.error || t("chat.upload.failed")}</small>}
      </span>
    </button>
    {preview && (showingImage && preview.src
      ? <ImageLightbox name={preview.file.name} src={preview.src} triggerRef={trigger} onClose={close}
          onEdit={picture => { onEdit(picture); close(); }}/>
      : <PreviewDialog {...preview} local={file} driveHref={entry.id ? `#/file/${encodeURIComponent(entry.id)}` : undefined} onClose={close}/>)}
  </>;
}
