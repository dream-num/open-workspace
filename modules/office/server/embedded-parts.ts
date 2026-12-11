import { Readable } from "node:stream";
import {
  FileError, FileSource, type DirectUrl, type FileContent, type FileContext, type FileRecord, type IFileBlobStore, type IFileDatabaseAdapter,
  type PutBlobInput, type PutBlobResult,
} from "@univerjs-pro/collaboration-file-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { STORAGE_QUOTA_EXCEEDED } from "@open-workspace/core/storage-quota";
import { callerOf, type Documents, type StoredFilePart } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { REMOVED_PICTURE, REMOVED_PICTURE_TYPE } from "./removed-picture.ts";

/*
 * Office's pictures as parts of their document's Drive file (OD2, decision 0093): the Univer SDK's file service keeps
 * no record of its own for a picture. Its `database` and `blobStore` adapters are answered here, from Drive's parts,
 * for every file of `FileSource.UnitEmbedded`, which is what the editors' picture and attachment services and the
 * exchange's own picture references are; everything else, the uploads a conversion reads and the results it writes,
 * stays with the SDK's own adapters, which sweep them after two hours.
 *
 * - The unit is the Drive file: a collaboration unit of a file has the file's id. The SDK's file id is the part's name,
 *   which the SDK makes itself (a UUID) before it writes a byte; the record the SDK asks for is made from the part's row.
 * - The SDK asks for a record by its id alone, and a copy of a document owns a part of the same name as its original.
 *   So whoever asks says which unit: the editors in the query of the address they sign (`?unitID=`), which the
 *   transport puts into the call's `customData` (exchange.ts), the export through its middleware, the download through
 *   the address `signUrl` answers. Without it only a record the SDK kept before parts is found.
 * - A part is read and written under its file's own access: Drive asks it when a part is written; the SDK's middleware
 *   asks it before a record found here is signed or read (exchange.ts, `authorizeEmbeddedUnit`), which is also where a
 *   call presentation's followers may see a shown document's pictures.
 * - A part goes only with its file, or when a person frees the file's space and nothing in use names it (the owner's
 *   decision of 2026-12-11): the SDK's `delete` of a part takes nothing. An older version that names a freed picture
 *   shows `REMOVED_PICTURE` in its place, also where the SDK's own store still has the picture from before parts.
 * - Records the SDK kept before parts stay readable through its adapters until they are moved (pictures-move.ts), so
 *   existing documents keep their pictures before, during and after the move.
 */

/** Where a call of the file service names the unit it is about: the query parameter of the editors and the key of `customData`. */
export const UNIT_HINT = "unitID";

/** The prefix of a part's locator in the SDK's records, which never reaches a client. */
const PART = "part:";
const partKey = (unit: string, name: string) => `${PART}${unit}/${name}`;
const fromKey = (key: string) => {
  if (!key.startsWith(PART)) return undefined;
  const rest = key.slice(PART.length);
  const slash = rest.indexOf("/");
  return slash > 0 ? { unit: rest.slice(0, slash), name: rest.slice(slash + 1) } : undefined;
};

/** The locator of what is shown for a picture someone freed. */
const FREED = "freed:";

const contextOf = (customData: Record<string, unknown> | undefined) => customData?.context as ExecutionContext | undefined;
/** The unit a call names, when it names one in a form a file id can have. */
export function unitOf(customData: Record<string, unknown> | undefined): string | undefined {
  const given = customData?.[UNIT_HINT];
  return typeof given === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(given) ? given : undefined;
}

/** A part as the SDK's record of a picture of its unit. */
export const recordOf = (unit: string, part: Pick<StoredFilePart, "name" | "fileName" | "size" | "mediaType" | "createdAt">): FileRecord => ({
  fileID: part.name, name: part.fileName ?? part.name, size: part.size, contentType: part.mediaType,
  source: FileSource.UnitEmbedded, assign: unit, blobKey: partKey(unit, part.name), createdAt: part.createdAt,
});

/**
 * A refusal of Drive's, as the SDK's endpoint answers it: 413 with Drive's reason for a part too large or a storage that
 * is full (the bytes do not fit, which is not a matter of access), 403 with Drive's reason otherwise.
 */
export function fileErrorOf(error: unknown): unknown {
  if (error instanceof FileError || !isWorkspaceError(error)) return error;
  const detail = error.toBody().detail as { reason?: string } | undefined;
  if (detail?.reason === "too_large" || detail?.reason === STORAGE_QUOTA_EXCEEDED) return new FileError("PAYLOAD_TOO_LARGE", error.message, { cause: error });
  if (error.code === "invalid_input") return new FileError("INVALID_REQUEST", error.message, { cause: error });
  if (error.code === "unauthenticated") return new FileError("UNAUTHENTICATED", error.message, { cause: error });
  return new FileError("PERMISSION_DENIED", error.message, { cause: error });
}

/**
 * Reads what is left of an upload that was refused before its bytes were, and drops it. The SDK's endpoint ends the
 * connection of a request it did not read whole, which takes the answer away from whoever is still sending: an editor
 * may see a broken connection instead of the reason. Drive reads a file that is too large to its end likewise (`capped`
 * in its blobs.ts).
 */
async function readRest(content: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    for await (const _chunk of content) { /* dropped */ }
  } catch { /* whoever was sending has gone, or what was read before closed it: there is nothing left to read */ }
}

/**
 * Where the export's middleware says that this call of the file service reads pictures for an export, and which
 * document it checked the caller may export: the empty string when it named none (exchange.ts).
 */
export const EXPORT_READS = "open-workspace.exportReads";

/**
 * An export reads only pictures its caller may read (`exportReadsGuarded`): the exchange reads its pictures without the
 * file service's middleware, so the check is made here. When the
 * export names a document of the caller's organization that the caller may export, its middleware checked it, and a
 * picture of that document is answered as before. Otherwise each picture is answered only when the document it
 * belongs to is one the caller may export, and the export simply has no other picture. A picture inline in the
 * snapshot is never read from here, so it exports as it did.
 *
 * Who exports with no document of the caller's organization named, and what they still get:
 * - a program posting a snapshot of its own to `/universer-api/exchange/{type}/export` (as `scripts/exchange-smoke.mjs`
 *   does): its inline pictures, and the pictures of the caller's documents it names;
 * - Drive's preview of an uploaded Office file, whose unit is `preview:<file>`: it offers no export, and its pictures
 *   are inline from the conversion;
 * - an editor's snapshot whose unit is not a Drive file (none today: the editors export their file's snapshot under
 *   the file's id, and Sites, Mail, Copilot, Meet and Drive's previews do not export through the exchange).
 * The server's own exports name their file: `office.document.export` and the queued conversions by `unitID`, the board
 * and the additional formats with `exportToBuffer` from the file's snapshot, covers from a snapshot with no file
 * service, and organization templates, whose pictures are inline from publish (templates.ts).
 */
export function exportReadsGuarded(database: IFileDatabaseAdapter, mayExport: (customData: Record<string, unknown>, unit: string) => Promise<boolean>): IFileDatabaseAdapter {
  return {
    create: (record, context) => database.create(record, context),
    async get(fileID, context) {
      const record = await database.get(fileID, context);
      const checked = context.customData?.[EXPORT_READS];
      if (!record || typeof checked !== "string" || record.source !== FileSource.UnitEmbedded) return record;
      if (checked && checked === record.assign) return record;
      return record.assign && await mayExport(context.customData, record.assign) ? record : null;
    },
    delete: (fileID, context) => database.delete(fileID, context),
    list: (query, context) => database.list(query, context),
    dispose: () => database.dispose(),
  };
}

export interface PartsFileStoreOptions {
  /** The SDK's own adapters, which keep conversion files and the records of pictures from before parts. */
  legacy: { database: IFileDatabaseAdapter; blobStore: IFileBlobStore };
  documents: Pick<Documents, "partEntry" | "putPart" | "freedPart">;
  /** Drive's area of the store of bytes, where a part's bytes are (`blobs`). */
  blobs: Pick<BlobStorage, "read">;
  /** The prefix of the SDK's routes, for the address of a part's bytes. */
  routePrefix?: string;
  /** How long an address `signUrl` answers stands, in milliseconds: the page asks again after it. */
  signedForMs?: number;
  now?: () => number;
}

/** The SDK's `database` and `blobStore` for a `UniverFileService` whose pictures are parts. */
export function partsFileStore(options: PartsFileStoreOptions): { database: IFileDatabaseAdapter; blobStore: IFileBlobStore } {
  const { legacy, documents, blobs } = options;
  const prefix = options.routePrefix ?? "/universer-api";
  const now = options.now ?? Date.now;

  /** The part a call names, by its unit and name, in the caller's organization. */
  async function partFor(customData: Record<string, unknown>, unit: string, name: string) {
    const workspace = contextOf(customData)?.workspace;
    if (!workspace || !documents.partEntry) return undefined;
    return documents.partEntry(workspace, unit, name);
  }

  const database: IFileDatabaseAdapter = {
    async create(record, context) {
      // A picture's row was written with its bytes, by Drive, in `put`.
      if (record.source === FileSource.UnitEmbedded && fromKey(record.blobKey)) return;
      await legacy.database.create(record, context);
    },
    async get(fileID, context) {
      const unit = unitOf(context.customData);
      const part = unit ? await partFor(context.customData, unit, fileID) : undefined;
      if (unit && part) return recordOf(unit, part);
      const workspace = contextOf(context.customData)?.workspace;
      const freed = unit && workspace ? await documents.freedPart?.(workspace, unit, fileID) : undefined;
      if (unit && freed) {
        // An attachment of another kind has nothing to show: it is not found, as Drive answers for its part.
        if (!freed.mediaType.startsWith("image/")) return null;
        return { ...recordOf(unit, { ...freed, size: REMOVED_PICTURE.length, mediaType: REMOVED_PICTURE_TYPE }), blobKey: `${FREED}${partKey(unit, fileID)}` };
      }
      // A picture of before parts, or a conversion's file.
      return legacy.database.get(fileID, context);
    },
    // A part goes with its file only: deleting one through the SDK takes nothing. The SDK's own records go as before.
    delete: (fileID, context) => legacy.database.delete(fileID, context),
    list: (query, context) => legacy.database.list(query, context),
    // The adapters are the storage's, which closes them.
    async dispose() { /* nothing of its own */ },
  };

  const blobStore: IFileBlobStore = {
    async put(input: PutBlobInput, context: FileContext): Promise<PutBlobResult> {
      const request = context.request as { source?: number; assign?: string; name?: string; size?: number; flate?: boolean };
      if (request.source !== FileSource.UnitEmbedded) return legacy.blobStore.put(input, context);
      const caller = contextOf(context.customData);
      if (!caller) throw new FileError("UNAUTHENTICATED", "Sign in to add a picture.");
      if (!documents.putPart || !request.assign) throw new FileError("PERMISSION_DENIED", "Pictures are kept with their document, which this workspace cannot do here.");
      try {
        // The SDK's id is the part's name; the size it was told is asked of the quota and the limit before the first byte.
        const part = await documents.putPart(callerOf(caller), request.assign, {
          bytes: input.content, mediaType: input.contentType, name: input.fileID, ...(request.name ? { fileName: request.name } : {}),
          ...(typeof request.size === "number" && Number.isSafeInteger(request.size) && request.size > 0 && !request.flate ? { size: request.size } : {}),
        });
        return { blobKey: partKey(request.assign, part.name), size: part.size };
      } catch (error) {
        await readRest(input.content);
        throw fileErrorOf(error);
      }
    },
    async open(blobKey, context): Promise<FileContent> {
      if (blobKey.startsWith(FREED)) return Readable.from([REMOVED_PICTURE]) as FileContent;
      const at = fromKey(blobKey);
      if (!at) return legacy.blobStore.open(blobKey, context);
      const part = await partFor(context.customData, at.unit, at.name);
      if (!part) throw new FileError("FILE_NOT_FOUND", `File ${at.name} does not exist`);
      return await blobs.read(part.key) as FileContent;
    },
    async delete(blobKey, context) {
      if (fromKey(blobKey)) return;
      await legacy.blobStore.delete(blobKey, context);
    },
    // The download names its unit, so that the record it reads is the one that was signed (a copy owns the same names).
    async signUrl(input, context): Promise<DirectUrl | null> {
      const at = fromKey(input.blobKey.startsWith(FREED) ? input.blobKey.slice(FREED.length) : input.blobKey);
      if (!at) return legacy.blobStore.signUrl ? legacy.blobStore.signUrl(input, context) : null;
      return {
        url: `${prefix}/file/${encodeURIComponent(input.record.fileID)}/download?${UNIT_HINT}=${encodeURIComponent(at.unit)}`,
        expiresAt: now() + (options.signedForMs ?? 5 * 60_000),
      };
    },
    async dispose() { /* nothing of its own */ },
  };
  return { database, blobStore };
}
