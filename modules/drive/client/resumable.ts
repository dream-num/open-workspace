import {
  PART_BYTES, PART_TYPE, UPLOAD_OFFSET, uploadRoutes, type UploadSession, type UploadStart,
} from "@open-workspace/drive-contracts/uploads";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { sha256Of } from "@open-workspace/client-core/sha256";

/*
 * The page's side of a resumable upload (K4): a large file is sent in parts of 8 MiB, each acknowledged with the
 * offset the server kept. When the connection drops, or the server answers that it is busy or somewhere else, the
 * page asks the offset again and goes on from there, waiting longer each time it fails in a row: one second, then
 * twice as long, up to 64 seconds, as Google's guidance for resumable uploads backs off. It gives up after eight
 * failures in a row and says why; the server keeps what it was sent for a week.
 */

export interface PartsOptions {
  name: string;
  parentId: string | null;
  mediaType?: string;
  /** The page's cover of the file. */
  preview?: string;
  /** An editor's kind, for an Office file the editor converts on first opening. */
  kind?: string;
  importName?: string;
  /** How far it got, in bytes kept by the server. */
  onProgress?(sent: number, total: number): void;
  /** The connection broke; it goes on once the server answers again. */
  onRetry?(sent: number, total: number): void;
  /** For tests: the network and the clock. */
  fetch?: typeof fetch;
  origin?: string;
  wait?(milliseconds: number): Promise<void>;
}

const RETRIES = 8;
const FIRST_WAIT = 1000;
const LONGEST_WAIT = 64 * 1000;

/** The server's words for a refusal, or its status. */
async function reason(response: Response) {
  const message: unknown = await response.json().then((body) => body?.message, () => undefined);
  return typeof message === "string" ? message : `The workspace server answered ${response.status}.`;
}

/** A refusal that trying again would not change. */
class Refused extends Error {}

export async function uploadInParts(blob: Blob, options: PartsOptions): Promise<WorkspaceFile> {
  const call = options.fetch ?? ((input, init) => fetch(input, init));
  const origin = options.origin ?? window.location.origin;
  const pause = options.wait ?? ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const start: UploadStart & { preview?: string } = {
    name: options.name, folder: options.parentId, size: blob.size, sha256: await sha256Of(blob),
    ...(options.mediaType ? { mediaType: options.mediaType } : {}), ...(options.preview ? { preview: options.preview } : {}),
    ...(options.kind ? { kind: options.kind } : {}), ...(options.importName ? { importName: options.importName } : {}),
  };
  const begun = await call(origin + uploadRoutes.uploads, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(start) });
  if (!begun.ok) throw new Error(await reason(begun));
  const session: UploadSession = await begun.json();
  const url = origin + session.url;
  // A part is 8 MiB, or the next multiple of what the server keeps at a time.
  const part = Math.max(session.partSize, Math.ceil(PART_BYTES / session.partSize) * session.partSize);
  let offset = session.offset;
  let failures = 0;

  /** The offset the server kept, asked after a break. */
  async function kept() {
    const response = await call(url, { method: "HEAD", cache: "no-store" });
    if (response.status === 404) throw new Refused("The upload expired or was given up. Upload the file again.");
    if (!response.ok) throw new Error(`The workspace server answered ${response.status}.`);
    return Number(response.headers.get(UPLOAD_OFFSET));
  }

  for (;;) {
    try {
      const end = Math.min(offset + part, blob.size);
      const response = await call(url, {
        method: "PATCH", headers: { "Content-Type": PART_TYPE, [UPLOAD_OFFSET]: String(offset) }, body: blob.slice(offset, end),
      });
      if (response.status === 200) {
        options.onProgress?.(blob.size, blob.size);
        return await response.json();
      }
      if (response.status === 204) {
        offset = Number(response.headers.get(UPLOAD_OFFSET));
        failures = 0;
        options.onProgress?.(offset, blob.size);
        continue;
      }
      if (response.status === 409 && response.headers.has(UPLOAD_OFFSET)) {
        offset = Number(response.headers.get(UPLOAD_OFFSET));
        continue;
      }
      // Busy with another request, or the server is away for a moment: wait and ask again.
      if (response.status === 423 || response.status === 429 || response.status >= 500) throw new Error(await reason(response));
      throw new Refused(await reason(response));
    } catch (error) {
      if (error instanceof Refused || ++failures > RETRIES) throw error;
      options.onRetry?.(offset, blob.size);
      await pause(Math.min(FIRST_WAIT * 2 ** (failures - 1), LONGEST_WAIT));
      try { offset = await kept(); } catch (asked) { if (asked instanceof Refused) throw asked; }
    }
  }
}
