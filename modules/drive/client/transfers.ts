import { useSyncExternalStore } from "react";
import { routes } from "@open-workspace/core/api";
import type { Kind, WorkspaceFile } from "@open-workspace/client-core/model";
import { createFile, filesChanged, sharingHere } from "@open-workspace/client-core/storage";
import { UploadCanceled, UploadRefused, uploadInParts } from "./uploader";
import type { UploadItem } from "./UploadPanel";

/*
 * The uploads of this page, kept apart from Drive's component so that they go on, and the panel shows them again,
 * while the person opens a file and comes back, as Google Drive's do. Files go one after another; on the workspace
 * server each in parts that go on where they broke off (uploader.ts), in a browser without one as before.
 */

interface Job { blob: File; target: string | null; editor?: Kind; preview?: string; controller: AbortController }

let items: UploadItem[] = [];
const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
let queue: Promise<void> = Promise.resolve();
let counter = 0;

const emit = () => listeners.forEach((listener) => listener());
function patch(key: string, change: Partial<UploadItem>) {
  items = items.map((item) => item.key === key ? { ...item, ...change } : item);
  emit();
}

/** The entry of a file whose bytes follow in parts: what the page's own store would send with them. */
async function createEntry(job: Job): Promise<WorkspaceFile> {
  const { blob, editor } = job;
  const body = editor
    ? { kind: editor, parentId: job.target, name: blob.name.replace(/\.[^.]+$/, "") || blob.name, importName: blob.name }
    : { kind: "upload", parentId: job.target, name: blob.name, preview: job.preview, mediaType: blob.type || undefined, size: blob.size };
  const response = await fetch(window.location.origin + routes.files, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new UploadRefused(typeof answer.message === "string" ? answer.message : `The workspace server answered ${response.status}.`);
  return answer;
}

/** An entry whose bytes never arrived is of no use to anyone, so it goes again. */
async function drop(id: string) {
  const at = (path: string) => window.location.origin + path;
  await fetch(at(routes.file(id)), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashedAt: Date.now() }) })
    .then(() => fetch(at(routes.file(id)), { method: "DELETE" })).catch(() => undefined);
}

async function run(key: string) {
  const job = jobs.get(key);
  if (!job || job.controller.signal.aborted) return;
  patch(key, { state: "uploading", sent: 0, error: undefined, startedAt: Date.now() });
  let entry: WorkspaceFile | undefined;
  try {
    if (!sharingHere()) {
      // A browser without the workspace server keeps the file whole, as it always did.
      entry = job.editor
        ? await createFile(job.editor, job.target, { name: job.blob.name.replace(/\.[^.]+$/, "") || job.blob.name, blob: job.blob, importName: job.blob.name })
        : await createFile("upload", job.target, { name: job.blob.name, blob: job.blob, preview: job.preview });
    } else {
      entry = await createEntry(job);
      filesChanged();
      patch(key, { fileId: entry.id });
      const id = entry.id;
      await uploadInParts(id, job.blob, ({ sent, waiting }) => patch(key, { sent, state: waiting ? "waiting" : "uploading" }), job.controller.signal);
      filesChanged();
    }
    patch(key, { state: "done", sent: job.blob.size, fileId: entry.id });
  } catch (error) {
    if (entry && sharingHere()) {
      await drop(entry.id);
      filesChanged();
    }
    if (error instanceof UploadCanceled || job.controller.signal.aborted) patch(key, { state: "canceled", fileId: undefined });
    else patch(key, {
      state: "failed", fileId: undefined,
      error: error instanceof UploadRefused ? { text: error.message } : { id: "drive.upload.unreachable" },
    });
  }
}

/** Adds a file to the uploads; it goes when those before it are done. */
export function enqueue(blob: File, target: string | null, options: { editor?: Kind; preview?: string } = {}) {
  const key = `upload-${++counter}`;
  jobs.set(key, { blob, target, ...options, controller: new AbortController() });
  items = [...items, { key, name: blob.name, size: blob.size, sent: 0, state: "queued", folder: target }];
  emit();
  queue = queue.then(() => run(key));
  return key;
}

export function cancel(keys: string[]) {
  for (const key of keys) {
    jobs.get(key)?.controller.abort();
    if (items.find((item) => item.key === key)?.state === "queued") patch(key, { state: "canceled" });
  }
}

export function retry(key: string) {
  const job = jobs.get(key);
  if (!job) return;
  job.controller = new AbortController();
  patch(key, { state: "queued", sent: 0, error: undefined });
  queue = queue.then(() => run(key));
}

/** Empties the panel; what still goes is canceled. */
export function clear() {
  for (const job of jobs.values()) job.controller.abort();
  jobs.clear();
  items = [];
  emit();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useUploads = () => useSyncExternalStore(subscribe, () => items);
