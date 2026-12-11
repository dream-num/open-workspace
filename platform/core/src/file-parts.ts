/*
 * The parts of a file (OD1, decision 0093): named bytes a file owns beside its content, such as a picture placed in
 * a document or the source of an image file. A part is written once and never rewritten, is read and written under
 * its file's own access, is copied with the file and goes with it. The page reaches parts through the client core,
 * server modules through the documents port, programs through the capabilities named here; all of them meet in
 * these types, which is why they are the platform's and not one module's.
 *
 * A part is removed only with its file (the owner, 2026-12-11, issue #1287). The automatic removal of unused parts
 * decided on 2026-12-10 was dropped then; its contracts here reached main afterwards and stay until the owner settles
 * whether they do. In it, whoever saves a file's content says which parts that version uses, the page in the body
 * of its save (`FILE_PARTS_USED_FIELD`), a server module through the documents port; a part neither the current
 * content nor a kept version names is marked (`unusedSince`), removed after a period of grace, or at once by
 * `drive.file.part.clean`. A file whose content never said which parts it uses loses none, and no editor says it.
 *
 * A part is not a chunk of a resumable upload, which Drive's upload protocol also calls a part: the names here say
 * `FilePart` throughout.
 */
import type { EventDefinition } from "./event.ts";
import { FILE_RESOURCE_TYPE } from "./files.ts";

/**
 * What a part may be called: the SHA-256 of its bytes as 64 lower-case hexadecimal digits, which is what the page
 * and programs always get, or an id a server module gave through the documents port, which is never of the shape of
 * a hash unless it is the hash of the bytes. It is one path segment of the part's address and one name in its file,
 * so it holds no slash and does not start with a dot.
 */
export const FILE_PART_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** The same rule as text, for a route's parameters and a capability's input. */
export const FILE_PART_NAME_PATTERN = FILE_PART_NAME.source;

/** The SHA-256 of a part's bytes, as it is written everywhere: 64 lower-case hexadecimal digits. */
export const FILE_PART_SHA256 = /^[0-9a-f]{64}$/;

/** Named bytes a file owns. */
export interface FilePart {
  /** Its name in its file: the SHA-256 of its bytes unless a server module named it. */
  name: string;
  /** The SHA-256 of its bytes, as they were counted on arrival. */
  sha256: string;
  /** How many bytes it holds. */
  size: number;
  /** What the bytes are, as its writer said: a media type. */
  mediaType: string;
  /** The name of the file the bytes came from, when its writer gave one. */
  fileName?: string;
  /** When its bytes were first written, in milliseconds since 1970. A copied file's part keeps the time of the part it was copied from. */
  createdAt: number;
  /**
   * Since when no kept version of the file's content names it, in milliseconds since 1970 (OD2, the removal of unused
   * parts the owner dropped on 2026-12-11). Present only on a part that is unused, in a file whose content declares its
   * parts, which no editor does: it would be removed once the organization's period of grace has passed since then,
   * and loses the mark when a save names it again.
   */
  unusedSince?: number;
}

export const filePartSchema = {
  type: "object",
  description: "Named bytes a file owns beside its content.",
  additionalProperties: false,
  required: ["name", "sha256", "size", "mediaType", "createdAt"],
  properties: {
    name: { type: "string", pattern: FILE_PART_NAME_PATTERN, description: "The part's name in its file: the SHA-256 of its bytes unless a server module named it." },
    sha256: { type: "string", pattern: FILE_PART_SHA256.source, description: "The SHA-256 of the bytes, as 64 hexadecimal digits." },
    size: { type: "integer", minimum: 0, description: "How many bytes it holds." },
    mediaType: { type: "string", description: "What the bytes are, as a media type.", examples: ["image/png"] },
    fileName: { type: "string", description: "The name of the file the bytes came from, when one was given." },
    createdAt: { type: "number", description: "When its bytes were first written, in milliseconds since 1970." },
    unusedSince: { type: "number", description: "Present on a part no kept version of the file's content names, in a file whose content declared which parts it uses: since when, in milliseconds since 1970. Such a part is removed after the organization's period of grace, or at once by drive.file.part.clean; a save that names it again takes the mark away. This removal was dropped by the owner (parts are removed only with their file) and no editor declares, so no part carries it today." },
  },
} as const;

/** What a program is told of one part: the part, where its bytes are read over HTTP, and the bytes themselves when they are few. */
export interface FilePartContent extends FilePart {
  /** The address of the bytes: `GET` it whole or with `Range`. */
  url: string;
  /** The bytes in base64, when the part is no larger than `FILE_PART_INLINE_BYTES`. */
  data?: string;
}

/** The most bytes a capability's answer carries of a part: what `drive.file.read` reads of an upload. A larger part is read at its address. */
export const FILE_PART_INLINE_BYTES = 1024 * 1024;

/**
 * The capabilities of parts, served over HTTP, MCP, the command line and flows. `clean` removes at once the parts of
 * a file that no kept version of its content names, in a file whose content declared its parts (OD2, a removal the
 * owner dropped on 2026-12-11, which finds nothing while no editor declares); no capability removes a part that is in
 * use, which goes with its file.
 */
export const filePartOperations = {
  list: "drive.file.part.list",
  get: "drive.file.part.get",
  put: "drive.file.part.put",
  clean: "drive.file.part.clean",
} as const;

/**
 * A part was added to a file that exists. A copied file's parts come with `files.file.created`, and a deleted
 * file's go with `files.file.deleted`: neither is told part by part.
 */
export const filePartAddedEvent = {
  type: "files.file.part.added", version: 1, resource: FILE_RESOURCE_TYPE,
  description: "A part was added to a file: named bytes the file owns beside its content, such as a picture placed in a document. It names the part and what it holds, not the bytes.",
  data: {
    type: "object", required: ["id", "kind", "name", "sha256", "size", "mediaType"],
    properties: {
      id: { type: "string", description: "The file." },
      kind: { type: "string", description: "The file's kind." },
      name: { type: "string", description: "The part's name in the file." },
      sha256: { type: "string", description: "The SHA-256 of the part's bytes." },
      size: { type: "integer", description: "How many bytes the part holds." },
      mediaType: { type: "string", description: "What the bytes are, as a media type." },
    },
  },
} as const satisfies EventDefinition;

/**
 * Parts were removed from a file that stays (OD2, by the removal of unused parts the owner dropped on 2026-12-11, which
 * removes nothing while no content declares its parts): no kept version of its content named them. `reason` says whether
 * the period of grace ran out (`expired`) or someone removed them at once with `drive.file.part.clean` (`cleaned`).
 * One event names every part a removal took, never their bytes. A deleted file's parts go with `files.file.deleted`.
 */
export const filePartsRemovedEvent = {
  type: "files.file.part.removed", version: 1, resource: FILE_RESOURCE_TYPE,
  description: "Parts were removed from a file because no kept version of its content names them any more: after the organization's period of grace (reason expired) or at once by drive.file.part.clean (reason cleaned). It names the parts and how many bytes left the file's storage, not the bytes. Only a file whose content declared which parts it uses loses any, and no editor declares, so it is not published today: parts are removed only with their file.",
  data: {
    type: "object", required: ["id", "kind", "reason", "names", "bytes"],
    properties: {
      id: { type: "string", description: "The file." },
      kind: { type: "string", description: "The file's kind." },
      reason: { type: "string", enum: ["expired", "cleaned"], description: "expired: the period of grace passed. cleaned: removed at once by drive.file.part.clean." },
      names: { type: "array", items: { type: "string" }, description: "The names of the parts removed." },
      bytes: { type: "integer", description: "How many bytes the removed parts held together, which left the file's storage." },
    },
  },
} as const satisfies EventDefinition;

/** Why parts were removed, as `filePartsRemovedEvent` says it. */
export type FilePartsRemovedReason = "expired" | "cleaned";

/** What `drive.file.part.clean` answers: the parts it removed and the bytes that left the file's storage. */
export interface FilePartsCleaned {
  /** The file. */
  id: string;
  /** The parts removed, the oldest first. Empty when every part is in use, or the file's content never declared its parts. */
  removed: FilePart[];
  /** How many bytes they held together. */
  bytes: number;
}

/**
 * Where the page's save of a file's content says which parts that content uses (OD2): a list of part names beside
 * `content` and `preview` in the body of `PUT` on the content's address. Left out, the save says nothing of parts
 * and what Drive knows of the file's parts stays as it is; an empty list says the content uses none. It serves the
 * removal of unused parts the owner dropped on 2026-12-11, so no editor gives it.
 */
export const FILE_PARTS_USED_FIELD = "parts";

/**
 * The names a save declares, as they are kept: each once, in the order given. Answers `undefined` when one of them
 * is no name a part could have, so that a save with such a list is refused whole instead of being kept without it.
 */
export function filePartNames(given: unknown): string[] | undefined {
  if (!Array.isArray(given)) return undefined;
  const names = new Set<string>();
  for (const name of given) {
    if (typeof name !== "string" || !FILE_PART_NAME.test(name)) return undefined;
    names.add(name);
  }
  return [...names];
}

/**
 * What the page sends with a part's bytes, in the address's query: the bytes themselves are the body, as
 * `application/octet-stream`, so their type and the name they came under travel beside them.
 */
export const FILE_PART_TYPE_PARAMETER = "type";
export const FILE_PART_FILE_NAME_PARAMETER = "fileName";

/** A media type as a part keeps it: `type/subtype` in lower case, without parameters. Anything else is kept as bytes of no stated kind. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
export const UNKNOWN_PART_TYPE = "application/octet-stream";

/** The media type a part is kept with: what its writer said, without parameters, or `application/octet-stream`. */
export function filePartMediaType(given: string | undefined | null): string {
  const type = (given ?? "").split(";")[0].trim().toLowerCase();
  return MEDIA_TYPE.test(type) ? type : UNKNOWN_PART_TYPE;
}

/** The longest name of the file a part came from that is kept: 255, the longest name common file systems take (POSIX `NAME_MAX`, NTFS). */
export const FILE_PART_FILE_NAME_LENGTH = 255;

/** The file name a part is kept with: its last path segment without control characters, cut to what is kept, or none. */
export function filePartFileName(given: string | undefined | null): string | undefined {
  // A browser gives a bare name, a program may give a path: only the name is kept, and nothing that could break a header.
  const name = (given ?? "").split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, FILE_PART_FILE_NAME_LENGTH).trim();
  return name || undefined;
}
