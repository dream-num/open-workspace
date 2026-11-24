import { API } from "@open-workspace/core/api";

/*
 * Resumable uploads (K4; ENT-003; design/clients.md, section 2): a file sent in parts, each acknowledged with the
 * offset the server kept, so that a page or a phone that loses its network goes on where it stopped.
 *
 * The parts follow tus 1.0's core protocol: HEAD answers the offset in `Upload-Offset`; PATCH sends bytes at the
 * offset the caller names, as `application/offset+octet-stream`, and is answered with the new offset; an offset that
 * is not the server's is refused with 409, and the caller asks again. A tus client is not required, and the start is
 * not tus's: it is a capability, `drive.upload.start`, since the workspace asks for the size and the SHA-256 of the
 * whole file and the place of the file before the first byte, and checks the caller's limits then. What tus leaves
 * open is taken from Google Drive's resumable upload: a part that is not the last is a multiple of a size the
 * server names (`partSize`), the server may keep less than it was sent and says how much, and a session lasts a week.
 */

/** Where the sessions are. */
export const uploadRoutes = {
  /** POST an `UploadStart` as JSON: answers 201 with the `UploadSession`, and its address in `Location`. */
  uploads: `${API}/uploads`,
  /**
   * HEAD: the offset kept, in `Upload-Offset`, with `Upload-Length` and `Upload-Expires`. GET: the `UploadSession`.
   * PATCH: the bytes from `Upload-Offset`, answered 204 with the new `Upload-Offset`, or, once the last byte arrived
   * and the whole was verified, 200 with the file. DELETE: gives the upload up, and what was sent of it goes.
   */
  upload: (id: string) => `${API}/uploads/${id}`,
} as const;

/** The headers of the parts, as tus 1.0 names them. */
export const UPLOAD_OFFSET = "Upload-Offset";
export const UPLOAD_LENGTH = "Upload-Length";
export const UPLOAD_EXPIRES = "Upload-Expires";
/** What a part is sent as, as tus 1.0 names it. `application/octet-stream` is taken too. */
export const PART_TYPE = "application/offset+octet-stream";

/** What starts an upload: a new file, or new bytes for an uploaded file the caller may edit. */
export interface UploadStart {
  /** The new file's name. Needed unless `file` is given. */
  name?: string;
  /** The folder or shared drive the new file goes into; at the top when left out. */
  folder?: string | null;
  /** What the bytes are, as a media type. */
  mediaType?: string;
  /** The size of the whole file in bytes. */
  size: number;
  /** The SHA-256 of the whole file, in hexadecimal. The bytes become the file only when theirs is this one. */
  sha256: string;
  /** An uploaded file whose bytes this upload replaces, instead of making a new file. */
  file?: string;
  /** The kind of the new file: `upload`, or an editor that converts the bytes on first opening, with `importName`. */
  kind?: string;
  /** For an editor's file: the name of the Office file its bytes are. */
  importName?: string;
}

/** An upload as its caller sees it. Nobody else does. */
export interface UploadSession {
  /** Unguessable, and of use to its caller only. */
  id: string;
  /** The address of its parts. */
  url: string;
  size: number;
  /** How many bytes the server kept: where the next part starts. */
  offset: number;
  /** A part that is not the last is a multiple of this many bytes: 1 on the data directory, a part of the object store on S3. */
  partSize: number;
  /** When an upload that is not finished is given up and what was sent of it removed. */
  expiresAt: number;
  /** Whether the last byte arrived and the whole became the file's, once. */
  finished: boolean;
  /** The file it makes, or whose bytes it replaces. */
  fileId: string;
}

/** A file larger than this is sent in parts by the page: Google Drive's API takes a simple upload for files of 5 MB or less. */
export const RESUMABLE_ABOVE = 5 * 1024 * 1024;

/** What the page sends in one part, rounded up to the server's `partSize`: 8 MiB, the part Amazon's and Google's clients send by default. */
export const PART_BYTES = 8 * 1024 * 1024;
