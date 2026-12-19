import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import type { OrgTemplateSummary, TemplateCover } from "@open-workspace/core/document-management";
import { callCapability } from "./capabilities";
import { kindById } from "./apps";
import { Miniature } from "./Miniature";
import { uploadTone } from "./uploads";
import { contentRevision, isDocument, type Kind, type WorkspaceFile } from "./model";
import { COVER_CROP, coverTargetFor, routes, serverStatus } from "./server";
import { readContent, readCover, readFile, saveCover } from "./storage";
import { Lock } from "./ui/icons";
import "./covers.css";

/*
 * File covers (T5, DS2). A cover is a picture of a file's first page, rendered and persisted on the workspace
 * server (modules/office/server/covers) in BLOB_STORAGE, and cached locally in the browser as a lightweight WebP.
 *
 * When backed by the workspace server (`modules.files`), the browser asks `GET /workspace-api/files/:id/cover`
 * without downloading the document's full snapshot — supporting native Univer files, native PDFs, uploaded Office
 * originals (`.docx`, `.xlsx`, `.pptx`, `.csv`, `.tsv`), and uploaded `.pdf` files across Drive, Search, Product
 * Homes, Mail attachments, and Chat link cards. Browser-only local mode keeps the `POST /workspace-api/cover/:unit`
 * fallback for local IndexedDB snapshots.
 */

/** How a file is framed as a cover, combining app manifest settings with shared core cover targets. */
const coverOf = (file: Pick<WorkspaceFile, "kind" | "name" | "mediaType">) =>
  kindById(file.kind)?.cover ?? coverTargetFor(file);

/** Returns true when a file kind or specific Drive file (including Office/PDF uploads) can render a cover. */
export const hasCover = (kindOrFile: Kind | Pick<WorkspaceFile, "kind" | "name" | "mediaType">) =>
  typeof kindOrFile === "string"
    ? kindById(kindOrFile)?.cover !== undefined || coverTargetFor({ kind: kindOrFile }) !== undefined
    : coverOf(kindOrFile) !== undefined;

/** Covers are stored up to 960px wide so Drive cards and 412px Chat ResourceCards stay crisp on 2x Retina screens. */
const WIDTH = 960;
/** A cover taller than this many widths is cut off: no frame shows more of a page than that. */
const TALLEST = 1.5;
/** High-quality WebP keeps crisp typography and grid lines without JPEG ringing artifacts. */
const WEBP_QUALITY = 0.88;
/** A cover that is out of date is redrawn once its file has gone this long without another save. */
const SETTLE = 4000;
/** How long to wait before asking again for a cover the server could not draw because it was busy. */
const RETRY = 5000;

interface Shown { url: string; revision: number; edge: string; width: number; height: number }
interface QueuedItem { revision: number; file: WorkspaceFile }
const shown = new Map<string, Shown>();
const listeners = new Map<string, Set<() => void>>();
const queued = new Map<string, QueuedItem>();
// A revision that could not be drawn (an empty board, protected file, or unsupported content) is not tried again until the content changes.
const failed = new Map<string, number>();
const retries = new Map<string, { revision: number; file: WorkspaceFile; delay: number; timer?: number }>();
let working = false;
let refreshedAt = 0;

// Another tab may draw a cover; this one then reads it from storage instead of asking the server again.
const channel = new BroadcastChannel("open-workspace-covers");
channel.onmessage = ({ data }: MessageEvent<string>) => void load(data, true);

function emit(id: string) {
  listeners.get(id)?.forEach((listener) => listener());
}

function clearRetry(id: string) {
  window.clearTimeout(retries.get(id)?.timer);
  retries.delete(id);
}

/** Retry only while a card using this revision is mounted. Large outages reach one retry per minute. */
function retry(id: string, item: QueuedItem) {
  if (!listeners.get(id)?.size) return;
  const previous = retries.get(id);
  if (previous?.revision === item.revision && previous.timer !== undefined) return;
  clearRetry(id);
  const delay = previous?.revision === item.revision ? Math.min(previous.delay * 2, 60_000) : RETRY;
  const entry = { revision: item.revision, file: item.file, delay, timer: undefined as number | undefined };
  entry.timer = window.setTimeout(() => {
    entry.timer = undefined;
    queued.set(id, { revision: entry.revision, file: entry.file });
    void work();
  }, delay);
  retries.set(id, entry);
}

/** Reads a stored cover into memory once, as an object URL an image can show. */
async function load(id: string, refresh = false) {
  if (shown.has(id) && !refresh) return shown.get(id);
  const cover = await readCover(id).catch(() => undefined);
  if (!cover) return undefined;
  const previous = shown.get(id);
  if (previous?.revision === cover.revision) return previous;
  const next = { url: URL.createObjectURL(cover.blob), revision: cover.revision, edge: cover.edge, width: cover.width, height: cover.height };
  shown.set(id, next);
  if (retries.get(id)?.revision === cover.revision) clearRetry(id);
  if (previous) window.setTimeout(() => URL.revokeObjectURL(previous.url), 1000);
  emit(id);
  return next;
}

/**
 * Turns the server's cover image into the locally cached cover: when the server already delivered a crisp WebP
 * within bounds and no crop or edge-color sampling is needed, stores it directly without Canvas re-encoding;
 * otherwise crops, scales to at most `WIDTH` (960px), and encodes high-quality WebP.
 */
async function shrink(image: Blob, crop: string | null, needsEdge = false) {
  const bitmap = await createImageBitmap(image);
  if (!crop && !needsEdge && image.type === "image/webp" && bitmap.width <= WIDTH && bitmap.height <= Math.ceil(bitmap.width * TALLEST)) {
    const result = { blob: image, width: bitmap.width, height: bitmap.height, edge: "rgb(255 255 255)" };
    bitmap.close();
    return result;
  }
  const [left = 0, top = 0, width = bitmap.width, height = bitmap.height] = crop?.split(",").map(Number).filter(Number.isFinite) ?? [];
  const scale = Math.min(1, WIDTH / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(Math.min(height, width * TALLEST) * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  // A transparent area shows as white paper.
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, left, top, width, canvas.height / scale, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // The color in the corner is what surrounds a cover that is shown whole in a frame of another shape.
  const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
  const edge = `rgb(${red} ${green} ${blue})`;
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", WEBP_QUALITY));
  if (!blob) throw new Error("The cover could not be encoded.");
  return { blob, width: canvas.width, height: canvas.height, edge };
}

async function draw(id: string, hintedFile: WorkspaceFile) {
  const status = await serverStatus();
  if (status?.modules.files) {
    // Server-backed workspace (DS2): fetch the persisted cover directly by file id without downloading snapshots.
    const file = (await readFile(id).catch(() => undefined)) ?? hintedFile;
    if (!file || !hasCover(file) || file.trashedAt || file.protected) return;
    if (file.kind !== "upload" && !file.savedAt) return;
    const revision = contentRevision(file);
    if ((await readCover(id))?.revision === revision) return void load(id, true);
    const response = await fetch(window.location.origin + routes.fileCover(encodeURIComponent(id)), { cache: "no-store" });
    // 403/404/422 mean protected, empty, missing, or unrenderable: stop retrying until the file changes.
    if (response.status === 403 || response.status === 404 || response.status === 422) {
      return void failed.set(id, revision);
    }
    if (!response.ok) throw new Error(`The cover could not be loaded (${response.status}).`);
    const target = coverOf(file);
    await saveCover(id, { ...await shrink(await response.blob(), response.headers.get(COVER_CROP), Boolean(target?.ownBackground)), revision });
    await load(id, true);
    channel.postMessage(id);
    return;
  }

  // Browser-only local storage fallback: send the locally stored snapshot to POST /workspace-api/cover/:unit.
  const file = await readFile(id);
  const target = file && coverOf(file);
  if (!file || !target || file.trashedAt || file.protected || file.kind === "upload" || file.kind === "pdf") return;
  const revision = contentRevision(file);
  if ((await readCover(id))?.revision === revision) return void load(id, true);
  const content = await readContent(id);
  if (content === undefined || content instanceof Blob) return;
  const response = await fetch(window.location.origin + routes.cover(target.unit), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(content),
  });
  if (response.status === 422) return void failed.set(id, revision);
  if (!response.ok) throw new Error(`The cover could not be drawn (${response.status}).`);
  await saveCover(id, { ...await shrink(await response.blob(), response.headers.get(COVER_CROP)), revision });
  await load(id, true);
  channel.postMessage(id);
}

async function work() {
  if (working) return;
  working = true;
  try {
    while (queued.size) {
      // Leave the file's icon in place during an outage. A new request after the retry interval
      // checks readiness again so a service that recovers can supply covers without a page reload.
      let state = (await serverStatus())?.modules.covers;
      if (state && !state.ready && state.reason !== "unconfigured" && Date.now() - refreshedAt >= RETRY) {
        refreshedAt = Date.now();
        state = (await serverStatus(true))?.modules.covers;
      }
      if (!state?.ready) {
        if (state && state.reason !== "unconfigured") {
          for (const [id, item] of queued) retry(id, item);
        } else {
          for (const id of queued.keys()) clearRetry(id);
        }
        queued.clear();
        break;
      }
      const [id] = queued.keys();
      const item = queued.get(id)!;
      queued.delete(id);
      try {
        await draw(id, item.file);
        if (retries.get(id)?.revision === item.revision) clearRetry(id);
      } catch { retry(id, item); }
    }
  } finally {
    working = false;
  }
}

/** Asks for a new cover when the stored one was drawn from older content. Safe to call often. */
export function requestCover(file: WorkspaceFile) {
  if (!hasCover(file) || file.importName || file.protected) return;
  if (file.kind !== "upload" && !file.savedAt) return;
  const revision = contentRevision(file);
  if (shown.get(file.id)?.revision === revision || failed.get(file.id) === revision || queued.get(file.id)?.revision === revision) return;
  if (retries.get(file.id)?.revision === revision) return;
  clearRetry(file.id);
  queued.set(file.id, { revision, file });
  void work();
}

/** Called when an editor closes: draws the cover from what was just saved. */
export function coverAfterEditing(id: string) {
  // The editor's last save is still on its way to storage when it unmounts.
  window.setTimeout(() => void readFile(id).then((file) => { if (file) requestCover(file); }).catch(() => {}), 1200);
}

/** The stored cover of a file, or `undefined` while it has none. Asks for a new one when it is out of date. */
export function useCover(file: WorkspaceFile) {
  const [, setVersion] = useState(0);
  const revision = contentRevision(file);
  const supported = hasCover(file) && !file.protected;
  useEffect(() => {
    if (!supported) return;
    const listener = () => setVersion((version) => version + 1);
    const set = listeners.get(file.id) ?? new Set();
    listeners.set(file.id, set.add(listener));
    let timer = 0;
    void load(file.id).then((cover) => {
      if (!set.has(listener) || cover?.revision === revision) return;
      // A file with an older cover may be open in another tab and saving as its author types: the list keeps
      // that cover until the saves stop. A file with no cover gets one right away.
      if (cover) timer = window.setTimeout(() => requestCover(file), SETTLE);
      else requestCover(file);
    });
    return () => {
      window.clearTimeout(timer);
      set.delete(listener);
      if (!set.size) { listeners.delete(file.id); clearRetry(file.id); }
    };
  // The file object is new on every catalog read; only its identity, name, and content version matter here.
  }, [file.id, file.name, file.mediaType, revision, supported]);
  return supported ? shown.get(file.id) : undefined;
}

/** The same inset for native sheets and their uploaded counterparts on every file card. */
export function coverMargins(file: WorkspaceFile) {
  return kindById(file.kind)?.margins || (file.kind === "upload" && uploadTone(file) === "sheet");
}

/** Restricted cards show the same lock without looking up the file or its cached cover. */
export function RestrictedFileCover() {
  return <span className="ow-restricted-file-cover" aria-hidden="true"><Lock size={48}/></span>;
}

/** Drive's catalog preview. Keep protected content out of both the renderer and the inline image path. */
export function CatalogThumbnail({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  if (isDocument(file.kind)) {
    if (file.protected) return <Miniature kind={file.kind} templateId={file.templateId}/>;
    return <Cover file={file}>{file.preview || file.templateId
      ? <Miniature kind={file.kind} templateId={file.templateId} preview={file.preview}/>
      : children}</Cover>;
  }
  if (file.protected) return <>{children}</>;
  if (file.preview?.startsWith("data:image/")) return <img src={file.preview} alt="" loading="lazy" draggable={false}/>;
  return hasCover(file) ? <Cover file={file}>{children}</Cover> : <>{children}</>;
}

/** Use the file kind's icon or fallback children until a saved file has a rendered image. */
export function Cover({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  const SavedCover = kindById(file.kind)?.SavedCover;
  if (SavedCover) return <Suspense fallback={children}><SavedCover file={file}>{children}</SavedCover></Suspense>;
  return <SnapshotCover file={file}>{children}</SnapshotCover>;
}

function SnapshotCover({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  const cover = useCover(file);
  if (!cover) {
    if (file.kind === "upload") return <>{children}</>;
    const kind = kindById(file.kind);
    if (!kind?.cover || !file.savedAt) return <>{children}</>;
    const Icon = kind.icon;
    return <span className="file-cover-icon" aria-hidden="true" style={{ color: kind.color }}><Icon size={40}/></span>;
  }
  return coverImage(coverOf(file), cover);
}

function coverImage(drawn: ReturnType<typeof coverOf>, cover: Omit<Shown, "revision">) {
  // A slide/PPTX that is actually a tall portrait canvas/flowchart (`height > width * 1.15`) fills the card width
  // from the top instead of shrinking into a thin centered vertical strip.
  const whole = Boolean(drawn?.whole && !(drawn.unit === "slide" && cover.width > 0 && cover.height > cover.width * 1.15));
  return whole
    ? <img className="file-cover whole" src={cover.url} alt="" draggable={false} style={drawn?.ownBackground ? { background: cover.edge } : undefined}/>
    : <img className="file-cover" src={cover.url} alt="" draggable={false}/>;
}

/** Template images are authorized per version and never enter the Drive file cache. */
export function TemplatePicture({ template, manage = false, onState }: {
  template: OrgTemplateSummary;
  manage?: boolean;
  onState?: (state: TemplateCover["state"]) => void;
}) {
  const { kind, id, version } = template;
  const ref = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<Shown>();
  const drawn = coverOf({ kind, name: template.title });
  const sampleEdge = !!drawn?.ownBackground;
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    let timer: number | undefined;
    let delay = 1000;
    async function loadPicture() {
      try {
        const cover = await callCapability<TemplateCover>("office.template.org.cover", { id, version, managedOnly: manage });
        if (!active) return;
        if (cover.state === "queued") {
          onState?.("queued");
          timer = window.setTimeout(loadPicture, delay);
          delay = Math.min(15000, delay * 2);
          return;
        }
        if (!cover.image || cover.state !== "ready") {
          onState?.(cover.state);
          return;
        }
        const [header, data] = cover.image.split(",");
        const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
        const type = header.startsWith("data:image/webp") ? "image/webp" : "image/png";
        const { blob, edge, width, height } = await shrink(new Blob([bytes], { type }), cover.crop ?? null, sampleEdge);
        if (!active) return;
        url = URL.createObjectURL(blob);
        setImage({ url, edge, width, height, revision: version });
        onState?.("ready");
      } catch {
        if (active) onState?.("failed");
      }
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void loadPicture();
    }, { rootMargin: "160px" });
    observer.observe(ref.current!);
    return () => {
      active = false;
      observer.disconnect();
      window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, version, manage, sampleEdge, onState]);

  const ready = image?.revision === version;
  return <span ref={ref} className={ready && kindById(kind)?.margins ? "template-cover-inset" : undefined}
    style={{ display: "block", width: "100%", height: "100%", overflow: "hidden" }}>
    {ready ? coverImage(drawn, image) : <Miniature kind={kind} preview={template.preview}/>}
  </span>;
}

export { SavedFileCover } from "./saved-cover";
