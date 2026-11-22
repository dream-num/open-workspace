import { useEffect, useState, type ReactNode } from "react";
import { kindById } from "./apps";
import { contentRevision, type Kind, type WorkspaceFile } from "./model";
import { COVER_CROP, routes, serverStatus } from "./server";
import { readContent, readCover, readFile, saveCover } from "./storage";

/*
 * File covers. A cover is a picture of a file's first page, drawn by the workspace server from the saved
 * snapshot (modules/office/server/covers) and kept in the browser next to the file.
 *
 * When a cover is drawn follows what file services generally do: derive it from saved content, in the
 * background, and never while a file is being opened. Two things ask for one:
 *  - leaving the editor, once the last save has landed;
 *  - a file list showing a file whose cover is missing or older than its content, which catches files that
 *    were imported, converted, or edited in a tab that was closed before the cover was drawn.
 * Until the new cover arrives the old one stays up.
 */

/** How the server draws a kind, as its app declares it; a kind without this keeps its drawn miniature. */
const coverOf = (kind: Kind) => kindById(kind)?.cover;
export const hasCover = (kind: Kind) => coverOf(kind) !== undefined;

/** Covers are stored at this width, twice a card's, so they stay sharp on a dense screen. */
const WIDTH = 640;
/** A cover taller than this many widths is cut off: no frame shows more of a page than that. */
const TALLEST = 1.5;
/** A cover that is out of date is redrawn once its file has gone this long without another save. */
const SETTLE = 4000;
/** How long to wait before asking again for a cover the server could not draw because it was busy. */
const RETRY = 5000;

interface Shown { url: string; revision: number; edge: string }
const shown = new Map<string, Shown>();
const listeners = new Map<string, Set<() => void>>();
const queued = new Map<string, number>();
// A revision that could not be drawn (an empty board, say) is not tried again until the content changes.
const failed = new Map<string, number>();
const retries = new Map<string, { revision: number; delay: number; timer?: number }>();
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
function retry(id: string, revision: number) {
  if (!listeners.get(id)?.size) return;
  const previous = retries.get(id);
  if (previous?.revision === revision && previous.timer !== undefined) return;
  clearRetry(id);
  const delay = previous?.revision === revision ? Math.min(previous.delay * 2, 60_000) : RETRY;
  const entry = { revision, delay, timer: undefined as number | undefined };
  entry.timer = window.setTimeout(() => {
    entry.timer = undefined;
    queued.set(id, revision);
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
  const next = { url: URL.createObjectURL(cover.blob), revision: cover.revision, edge: cover.edge };
  shown.set(id, next);
  if (retries.get(id)?.revision === cover.revision) clearRetry(id);
  if (previous) window.setTimeout(() => URL.revokeObjectURL(previous.url), 1000);
  emit(id);
  return next;
}

/**
 * Turns the server's PNG into the stored cover: the part named by `crop` ("left,top,width,height"), scaled down
 * to the stored width and re-encoded, which makes it several times smaller.
 */
async function shrink(image: Blob, crop: string | null) {
  const bitmap = await createImageBitmap(image);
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
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.82));
  if (!blob) throw new Error("The cover could not be encoded.");
  return { blob, width: canvas.width, height: canvas.height, edge };
}

async function draw(id: string) {
  // The file is read again here: by the time its turn comes it may have been saved again, or removed.
  const file = await readFile(id);
  const unit = file && coverOf(file.kind)?.unit;
  if (!file || !unit || file.trashedAt) return;
  const revision = contentRevision(file);
  if ((await readCover(id))?.revision === revision) return void load(id, true);
  const content = await readContent(id);
  // A file that was never opened has no snapshot yet, and an upload waiting to be converted is still bytes.
  if (content === undefined || content instanceof Blob) return;
  const response = await fetch(window.location.origin + routes.cover(unit), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(content),
  });
  // 422 says this content cannot be drawn. Anything else is the renderer's trouble, and is worth another try.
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
          for (const [id, revision] of queued) retry(id, revision);
        } else {
          for (const id of queued.keys()) clearRetry(id);
        }
        queued.clear();
        break;
      }
      const [id] = queued.keys();
      const revision = queued.get(id)!;
      queued.delete(id);
      try {
        await draw(id);
        if (retries.get(id)?.revision === revision) clearRetry(id);
      } catch { retry(id, revision); }
    }
  } finally {
    working = false;
  }
}

/** Asks for a new cover when the stored one was drawn from older content. Safe to call often. */
export function requestCover(file: WorkspaceFile) {
  if (!hasCover(file.kind) || file.importName) return;
  const revision = contentRevision(file);
  if (shown.get(file.id)?.revision === revision || failed.get(file.id) === revision || queued.get(file.id) === revision) return;
  if (retries.get(file.id)?.revision === revision) return;
  clearRetry(file.id);
  queued.set(file.id, revision);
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
  const supported = hasCover(file.kind);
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
  // The file object is new on every catalog read; only its identity and content version matter here.
  }, [file.id, revision, supported]);
  return supported ? shown.get(file.id) : undefined;
}

/** Use the file kind's icon until a saved file has a rendered image; new templates retain their miniature. */
export function Cover({ file, children }: { file: WorkspaceFile; children: ReactNode }) {
  const cover = useCover(file);
  if (!cover) {
    const kind = kindById(file.kind);
    if (!kind?.cover || !file.savedAt) return <>{children}</>;
    const Icon = kind.icon;
    return <span className="file-cover-icon" aria-hidden="true" style={{ color: kind.color }}><Icon size={40}/></span>;
  }
  const drawn = coverOf(file.kind);
  // A cover fills the width of its frame from the top. One that is shown whole sits on the frame's white, or
  // on the color of its own edge when the picture has a background that should carry on.
  return drawn?.whole
    ? <img className="file-cover whole" src={cover.url} alt="" draggable={false} style={drawn.ownBackground ? { background: cover.edge } : undefined}/>
    : <img className="file-cover" src={cover.url} alt="" draggable={false}/>;
}
