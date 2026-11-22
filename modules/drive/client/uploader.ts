import { routes } from "@open-workspace/core/api";
import { UPLOAD_RANGE, type FileView, type UploadSession } from "@open-workspace/core/files";

/*
 * Sends a file's bytes to the workspace server in parts (K4), as Google Drive's uploader does: each part is answered
 * with how much the server kept, and a part that fails, because the connection dropped or the server was away, is
 * sent again from what the server says it has, after a pause that doubles each time, as Google advises for its own
 * resumable uploads. Only a refusal that a new try cannot change ends an upload.
 */

/** Pauses between tries: 1 s, doubling to 32 s, eight tries in all, then the upload fails and can be retried. */
const PAUSES = [1, 2, 4, 8, 16, 32, 32, 32].map((seconds) => seconds * 1000);

export class UploadRefused extends Error {}
export class UploadCanceled extends Error {}

interface Answer { status: number; body: Record<string, unknown> & Partial<UploadSession> }

const at = (path: string) => window.location.origin + path;
const json = async (response: Response) => response.json().catch(() => ({})) as Promise<Answer["body"]>;
const message = (answer: Answer) => typeof answer.body.message === "string" ? answer.body.message : `The workspace server answered ${answer.status}.`;

/** One part, with the progress of its bytes; XMLHttpRequest, because fetch tells nothing of what it sent. */
function sendPart(url: string, part: Blob, range: string, onSent: (bytes: number) => void, signal: AbortSignal) {
  return new Promise<Answer>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader(UPLOAD_RANGE, range);
    request.upload.onprogress = (event) => onSent(event.loaded);
    request.onload = () => {
      let body: Answer["body"] = {};
      try { body = JSON.parse(request.responseText || "{}"); } catch { /* an answer without a body */ }
      resolve({ status: request.status, body });
    };
    // The connection dropped: a new try asks where to go on from.
    request.onerror = () => resolve({ status: 0, body: {} });
    request.ontimeout = () => resolve({ status: 0, body: {} });
    const abort = () => { request.abort(); reject(new UploadCanceled()); };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    request.onloadend = () => signal.removeEventListener("abort", abort);
    request.send(part);
  });
}

const pause = (milliseconds: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = window.setTimeout(resolve, milliseconds);
  signal.addEventListener("abort", () => { window.clearTimeout(timer); reject(new UploadCanceled()); }, { once: true });
});

/** A status a new try can change: no connection, a server that is restarting or busy. */
const passing = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

export interface UploadProgress {
  /** Bytes the server has, or is receiving now. */
  sent: number;
  /** Waiting to try again after a part failed. */
  waiting: boolean;
}

/**
 * Uploads `blob` as the bytes of `fileId`, an entry made before, and answers the file once they are its content.
 * `signal` gives the upload up, and the server forgets what was sent.
 */
export async function uploadInParts(fileId: string, blob: Blob, onProgress: (progress: UploadProgress) => void, signal: AbortSignal): Promise<FileView> {
  const begun = await fetch(at(routes.fileUploads(fileId)), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ size: blob.size }), signal,
  }).catch((error: unknown) => { throw signal.aborted ? new UploadCanceled() : error; });
  const first = { status: begun.status, body: await json(begun) };
  if (begun.status !== 201) throw new UploadRefused(message(first));
  const session = first.body as unknown as UploadSession;
  const url = at(routes.fileUpload(fileId, session.id));
  let offset = 0;
  let failures = 0;
  const giveUp = () => { void fetch(url, { method: "DELETE" }).catch(() => undefined); };
  try {
    for (;;) {
      const end = Math.min(blob.size, offset + session.chunkSize);
      const range = blob.size === 0 ? "bytes */0" : `bytes ${offset}-${end - 1}/${blob.size}`;
      onProgress({ sent: offset, waiting: false });
      const answer = await sendPart(url, blob.slice(offset, end), range, (bytes) => onProgress({ sent: offset + bytes, waiting: false }), signal);
      if (answer.status === 200 && answer.body.file) return answer.body.file;
      if (answer.status === 200 || answer.status === 409) {
        // Where to go on from, as the server says: the part kept whole, in part, or not at all.
        if (typeof answer.body.offset === "number") {
          if (answer.body.offset > offset) failures = 0;
          offset = answer.body.offset;
          continue;
        }
      }
      if (!passing(answer.status)) throw new UploadRefused(message(answer));
      if (failures >= PAUSES.length) throw new UploadRefused("The workspace server could not be reached. Try the upload again.");
      onProgress({ sent: offset, waiting: true });
      await pause(PAUSES[failures++], signal);
      // Ask what arrived before going on.
      let status: Response | undefined;
      try {
        status = await fetch(url, { cache: "no-store", signal });
      } catch {
        // Still no connection: the next pass tries the part and pauses again.
        if (signal.aborted) throw new UploadCanceled();
      }
      if (status?.status === 200) offset = (await json(status)).offset ?? offset;
      else if (status?.status === 404) throw new UploadRefused("The upload can no longer go on. Upload the file again.");
    }
  } catch (error) {
    if (error instanceof UploadCanceled || signal.aborted) giveUp();
    throw signal.aborted ? new UploadCanceled() : error;
  }
}
