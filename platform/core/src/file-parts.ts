/*
 * The parts of a file (OD1, decision 0093): named bytes a file owns beside its content, such as a picture placed in
 * a document or the source of an image file. A part is written once and never rewritten, is read and written under
 * its file's own access, is copied with the file and goes with it. The page reaches parts through the client core,
 * server modules through the documents port, programs through the capabilities named here; all of them meet in
 * these types, which is why they are the platform's and not one module's.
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

/** The capabilities of parts, served over HTTP, MCP, the command line and flows. No capability removes a part: it goes with its file. */
export const filePartOperations = {
  list: "drive.file.part.list",
  get: "drive.file.part.get",
  put: "drive.file.part.put",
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
