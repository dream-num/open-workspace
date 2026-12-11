import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { routes, type Scope } from "@open-workspace/core/api";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import {
  FILE_PART_FILE_NAME_PARAMETER, FILE_PART_INLINE_BYTES, FILE_PART_NAME, FILE_PART_NAME_PATTERN, FILE_PART_SHA256, FILE_PART_TYPE_PARAMETER, UNKNOWN_PART_TYPE,
  filePartAddedEvent, filePartFileName, filePartMediaType, filePartOperations, filePartSchema, type FilePart, type FilePartContent,
} from "@open-workspace/core/file-parts";
import { CatalogError, isTrashed } from "@open-workspace/core/files";
import type { ContentUse } from "@open-workspace/core/protection";
import { recordedFirst } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type NewFilePart, type PartNamesReader, type PartsInUseReader, type PartsInUseReaders, type StoredFilePart as PortPart } from "@open-workspace/server-core/documents";
import type { ProgramRoute } from "@open-workspace/server-core/module";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FileApprovalService } from "./approvals.ts";
import { byteRange, capped, newBlobKey } from "./blobs.ts";
import type { Announce } from "./documents.ts";
import type { FilesRepository, OwnedFile, StoredFilePart } from "./repository.ts";

/*
 * The parts of a file (OD1, decision 0093; the contract is platform/core/src/file-parts.ts): named bytes a file owns
 * beside its content, such as a picture placed in a document or the source of an image file.
 *
 * - A part is written once. Its name is the SHA-256 of its bytes for the page and for programs, or an id a server
 *   module gave through the documents port. The same bytes again answer the part there is; other bytes under a name
 *   the file has are refused. Nothing rewrites a part. A part goes with its file, or when no kept version of the
 *   file's content names it any more (OD2, unused-parts.ts).
 * - The bytes are an object of Drive's area of the store of bytes under a key that is this part's alone, written and
 *   verified before the row that names it is, in the transaction that tells of it (blobs.ts). A copy of a file
 *   copies its parts' bytes to keys of the copy's own, so no two rows ever name one object and a removal never has
 *   to ask who else needs it.
 * - A part has no access of its own. Whoever may read the file reads its parts, whoever may edit it adds one, and
 *   each way in holds a part to what it holds the file's content to: the page's routes and the capabilities as the
 *   content route and `drive.file.read`, the documents port as its `read`. A locked file, a file in Trash, a file an
 *   agent's changes are held for review on, a mounted file and a folder take no part; a file in Trash shows none.
 * - A part counts in full in the storage its file counts in (storage-quota.ts), and is held to the organization's
 *   limits for one part and for the number of parts of one file (the settings in index.ts).
 */

/** The limits a part is held to, for the caller's organization. */
export interface PartLimits {
  /** The most bytes of one part. */
  maxBytes: number;
  /** The most parts one file owns. */
  maxCount: number;
}

export interface PartsOptions {
  /** The repository whose transactions remove the bytes a change stops naming (blobs.ts, `releasing`). */
  repository: FilesRepository;
  access: FilesAccess;
  blobs: BlobStorage;
  announce: Announce;
  /** Removes committed bytes no row names. */
  release(keys: string[]): Promise<void>;
  limits(caller: Caller): Promise<PartLimits>;
  /** Enforces pooled, personal and shared-drive storage quotas (BP26). */
  checkQuota?: (caller: Caller, target: { fileId?: string; driveId?: string; parentId?: string | null }, deltaBytes: number, operation?: "upload") => Promise<void>;
  /** A locked file takes no part (BP55). */
  approvals?: Pick<FileApprovalService, "assertUnlocked">;
  /** Refuses an agent's part for a document whose agent changes need review (AGP-053). */
  heldForReview?(caller: Caller, id: string): Promise<void>;
  /**
   * Told in the transaction when a part was added or its bytes were handed in again (OD2, unused-parts.ts): a part
   * no kept version of the content names is unused from that moment, and has the period of grace to be named.
   */
  arrived?(store: FilesRepository, workspace: string, fileId: string, name: string): Promise<void>;
  now?: () => number;
}

export type Parts = ReturnType<typeof partsOf>;

const megabytes = (bytes: number) => Math.max(1, Math.floor(bytes / 1024 / 1024));
const invalid = (message: string, detail?: Record<string, string | number>) => new WorkspaceError("invalid_input", message, detail ? { detail } : {});
const tooLarge = (limit: number) => invalid(`The part is larger than ${megabytes(limit)} MB, the largest part a file here takes.`, { reason: "too_large", limit });
const empty = () => invalid("A part holds at least one byte.");
const tooMany = (limit: number) => new WorkspaceError("conflict", `The file already owns ${limit} parts, the most a file here takes.`, { detail: { reason: "too_many_parts", limit } });
const inTrash = () => new WorkspaceError("conflict", "The file is in Trash. Restore it to reach its parts.", { detail: { reason: "trashed" } });
const otherBytes = () => new WorkspaceError("conflict", "The file already has a part of this name with other bytes. A part is written once and never rewritten.", { detail: { reason: "part_exists" } });
const noFile = () => new WorkspaceError("not_found", "There is no such file.");
const noPart = () => new WorkspaceError("not_found", "The file has no such part.");
const isContainer = (kind: string) => kind === "folder" || kind === "project";
const mounted = () => new WorkspaceError("forbidden", "The file is kept outside the workspace and only reads here: it owns no parts.");
/**
 * A name of the shape of a hash is the hash of its bytes, also when a server module gives it: under another name of
 * that shape, the page and programs could never add the bytes that do hash to it.
 */
const misnamed = (name: string | undefined, sha256: string) => name !== undefined && FILE_PART_SHA256.test(name) && name !== sha256;
const notItsHash = () => invalid("A part named by 64 hexadecimal digits is named by the SHA-256 of its bytes.", { reason: "name_not_hash" });

/** A part as it is told: without the key of its bytes, the file it is in and who wrote it. */
export const partOf = ({ name, sha256, size, mediaType, fileName, createdAt, unusedSince }: StoredFilePart): FilePart =>
  ({ name, sha256, size, mediaType, ...(fileName !== undefined ? { fileName } : {}), createdAt, ...(unusedSince !== undefined ? { unusedSince } : {}) });

/** The parts of one file copied for another: their bytes under keys of the copy's own, and the rows to write in the copy's transaction. */
export interface StagedParts {
  /** The keys written, to release if the copy is not made after all. */
  keys: string[];
  /** Writes the rows, in the transaction that makes the copy. Refused when the source's parts changed since they were read. */
  commit(store: FilesRepository): Promise<void>;
}

/**
 * Copies a file's parts for a copy of the file (decision 0093: "copied with its file"). The bytes go first, to keys of
 * the copy's own; `commit` writes the rows in the transaction that makes the copy, and refuses when the source gained
 * a part in between, since a copy lacking a part its content names would show a hole. Parts are only ever added, so
 * the names are all there is to compare.
 */
export async function stageParts(options: { blobs: BlobStorage; workspace: string; source: StoredFilePart[]; sourceId: string; target: string; by: string }): Promise<StagedParts> {
  const { blobs, workspace, source, sourceId, target, by } = options;
  const keys: string[] = [];
  const rows: StoredFilePart[] = [];
  try {
    for (const part of source) {
      const key = newBlobKey(target);
      const copied = await blobs.copy(part.blob, key);
      if (!copied) throw new CatalogError("A part of the file is unavailable.");
      keys.push(key);
      // The copy's part keeps when its bytes were first written, so the parts keep their order; the row is the copier's.
      rows.push({ ...part, fileId: target, blob: key, size: copied.size, createdBy: by });
    }
  } catch (error) {
    for (const key of keys) await blobs.remove(key).catch(() => undefined);
    throw error;
  }
  return {
    keys,
    async commit(store) {
      const copied = new Set(rows.map((row) => row.name));
      const current = await store.parts(workspace, sourceId);
      if (current.length !== rows.length || current.some((part) => !copied.has(part.name))) {
        throw new WorkspaceError("conflict", "The source's parts changed while it was being copied. Try again.", { retryable: true });
      }
      for (const row of rows) await store.putPart(workspace, row);
    },
  };
}

export function partsOf(options: PartsOptions) {
  const { repository, access, blobs, announce, release, limits } = options;
  const now = options.now ?? Date.now;

  /** The file among its ancestors, as the catalog has it. */
  async function entryOf(workspace: string, id: string, store = repository) {
    const catalog = await store.catalog(workspace, [id]);
    const file = catalog.find((entry) => entry.id === id);
    return file && { file, trashed: isTrashed(catalog, file), driveId: driveIdOf(catalog, id) };
  }

  /**
   * A file whose parts the caller may be shown through a route or a capability: one they may read, outside Trash,
   * with a protected file's condition met and, in a shared drive, the right to take a copy, as `drive.file.read` asks.
   */
  async function shown(caller: Caller, id: string): Promise<OwnedFile> {
    await access.check(caller, id, "read");
    const found = await entryOf(caller.workspace, id);
    if (!found) throw noFile();
    if (found.trashed) throw inTrash();
    await access.guard(caller, id, "open");
    if (found.driveId) await access.check(caller, id, "download");
    return found.file;
  }

  /** The same for a server module, as the documents port's `read` finds a file: one the caller may not read, or in Trash, is not there. */
  async function found(caller: Caller, id: string, use: ContentUse) {
    if (!await access.may(caller, id, "read")) return undefined;
    const entry = await entryOf(caller.workspace, id);
    if (!entry || entry.trashed) return undefined;
    await access.guard(caller, id, use);
    return entry.file;
  }

  /** The part there is under a name, when its bytes are these; other bytes under the name are refused. */
  const same = (existing: StoredFilePart, sha256: string) => {
    if (existing.sha256 !== sha256) throw otherBytes();
    return { part: existing, added: false };
  };

  /**
   * Bytes handed in again for a part that is marked as unused are on their way back into the content, as a picture
   * pasted again is: the part is unused from now, not from when it was first left out (OD2), so the save that names
   * it has the whole period of grace to arrive. The part is found and marked anew in one transaction, under the lock
   * its removal is written in: answers `undefined` when it was removed since it was read, and the bytes are then
   * added again, never answered as a part the file no longer has.
   */
  async function again(workspace: string, answer: { part: StoredFilePart; added: boolean }, inside?: FilesRepository): Promise<{ part: StoredFilePart; added: boolean } | undefined> {
    const { arrived } = options;
    if (answer.part.unusedSince === undefined || !arrived) return answer;
    const { fileId, name, sha256 } = answer.part;
    const mark = async (store: FilesRepository) => {
      const there = await store.part(workspace, fileId, name);
      if (!there) return undefined;
      // Removed and added again under its name meanwhile: a module's name may stand for other bytes.
      if (there.sha256 !== sha256) throw otherBytes();
      await arrived(store, workspace, fileId, name);
      return { part: await store.part(workspace, fileId, name) ?? there, added: false };
    };
    return inside ? mark(inside) : repository.atomically(mark);
  }

  /**
   * Adds a part to a file, once. Answers the part and whether it was added: bytes the file already has under the
   * name answer the part there is, cost nothing and tell nobody.
   */
  async function put(caller: Caller, id: string, input: NewFilePart): Promise<{ part: StoredFilePart; added: boolean }> {
    const { workspace, user } = caller;
    await access.check(caller, id, "edit");
    const entry = await entryOf(workspace, id);
    if (!entry) throw noFile();
    if (entry.trashed) throw inTrash();
    if (isContainer(entry.file.kind)) throw invalid("A folder or a shared drive owns no parts: name a file.");
    // The authorization service refuses every change of a mounted file; said here too, for a store without it.
    if (entry.file.source) throw mounted();
    /**
     * A protected file takes a part only from a browser approved for it, as its content is only edited from one (EN2),
     * and a document whose agent changes need review takes none from an agent (AGP-053). Neither can be asked inside
     * Drive's transaction, whose lock the stores behind them are not read under, so both are asked before the bytes
     * and again once the bytes are here, right before the transaction that names them.
     */
    const stillTaken = async () => {
      await access.guard(caller, id, "collaborate");
      // A part for content kept in a worktree is reviewed with that content, which is where the hold applies.
      if (!input.forDraft) await options.heldForReview?.(caller, id);
    };
    await stillTaken();
    await options.approvals?.assertUnlocked(workspace, id);
    if (input.name !== undefined && !FILE_PART_NAME.test(input.name)) throw invalid("A part's name is up to 128 letters, digits, dots, hyphens and underscores, and does not start with a dot.");
    const mediaType = filePartMediaType(input.mediaType);
    const fileName = filePartFileName(input.fileName);
    const { maxBytes, maxCount } = await limits(caller);
    const whole = input.bytes instanceof Uint8Array ? input.bytes : undefined;
    const announced = whole ? whole.byteLength : input.size;
    if (announced !== undefined && (!Number.isSafeInteger(announced) || announced < 0)) throw invalid("A part's size is a whole number of bytes.");
    if (announced === 0) throw empty();
    if (announced !== undefined && announced > maxBytes) throw tooLarge(maxBytes);
    const quotaTarget = { fileId: id, ...(entry.driveId ? { driveId: entry.driveId } : {}) };
    if (whole) {
      // Bytes that are all here are hashed before anything is stored, so those the file already has stop here.
      const sha256 = createHash("sha256").update(whole).digest("hex");
      if (misnamed(input.name, sha256)) throw notItsHash();
      const existing = await repository.part(workspace, id, input.name ?? sha256);
      const kept = existing && await again(workspace, same(existing, sha256));
      if (kept) return kept;
      if ((await repository.partTotals(workspace, id)).count >= maxCount) throw tooMany(maxCount);
    }
    if (announced) {
      try {
        await options.checkQuota?.(caller, quotaTarget, announced, "upload");
      } catch (error) {
        // Whole bytes were looked up already. Of a stream only its end tells whether the file has these bytes, which
        // cost nothing: they are counted without being kept, and the refusal stands unless the file has them.
        if (whole) throw error;
        const counted = { bytes: 0, hash: createHash("sha256") };
        for await (const _chunk of capped(input.bytes as AsyncIterable<Uint8Array>, maxBytes, counted)) { /* unkept */ }
        const sha256 = counted.hash.digest("hex");
        const existing = counted.bytes <= maxBytes ? await repository.part(workspace, id, input.name ?? sha256) : undefined;
        const kept = existing?.sha256 === sha256 ? await again(workspace, { part: existing, added: false }) : undefined;
        if (kept) return kept;
        throw error;
      }
    }

    // The bytes land under a key no row names, and become the file's part only once they are all here and counted.
    const key = newBlobKey(id);
    const pending = await blobs.begin(key);
    let state: "pending" | "committed" | "named" = "pending";
    try {
      const counted = { bytes: 0, hash: createHash("sha256") };
      const source: AsyncIterable<Uint8Array> = whole ? (async function* () { yield whole; })() : input.bytes as AsyncIterable<Uint8Array>;
      await pending.write(capped(source, maxBytes, counted), { final: true });
      if (counted.bytes > maxBytes) throw tooLarge(maxBytes);
      if (counted.bytes === 0) throw empty();
      if (announced !== undefined && counted.bytes !== announced) throw invalid("Fewer or more bytes arrived than were announced.");
      const facts = await pending.commit({ size: counted.bytes, sha256: counted.hash.digest("hex") });
      state = "committed";
      if (misnamed(input.name, facts.sha256)) throw notItsHash();
      const name = input.name ?? facts.sha256;
      const before = await repository.part(workspace, id, name);
      // The file has these bytes: those just written are not needed, unless the part was removed meanwhile.
      const kept = before && await again(workspace, same(before, facts.sha256));
      if (kept) {
        await release([key]);
        state = "named";
        return kept;
      }
      // Bytes that were not announced are asked of the quota now that they are counted.
      if (announced === undefined && facts.size > 0) await options.checkQuota?.(caller, quotaTarget, facts.size, "upload");
      await stillTaken();
      const row: StoredFilePart = { fileId: id, name, sha256: facts.sha256, size: facts.size, mediaType, ...(fileName !== undefined ? { fileName } : {}), blob: key, createdBy: user, createdAt: now() };
      const outcome = await repository.atomically(async (store) => {
        // What was asked before the bytes is asked again where it is true: under the lock the change is written in.
        await access.checkMove(store, caller, id, null, ["edit"]);
        await options.approvals?.assertUnlocked(workspace, id, store);
        const current = await entryOf(workspace, id, store);
        if (!current) throw noFile();
        if (current.trashed) throw inTrash();
        if (isContainer(current.file.kind)) throw invalid("A folder or a shared drive owns no parts: name a file.");
        if (current.file.source) throw mounted();
        const there = await store.part(workspace, id, name);
        // Read in this transaction, the part is there until it ends: `again` answers it.
        if (there) return (await again(workspace, same(there, facts.sha256), store))!;
        if ((await store.partTotals(workspace, id)).count >= maxCount) throw tooMany(maxCount);
        if (!await store.putPart(workspace, row)) throw noFile();
        // In a file whose content declares its parts, a part is unused until a save names it (OD2).
        await options.arrived?.(store, workspace, id, name);
        await announce(caller, filePartAddedEvent.type, { id, kind: current.file.kind, name, sha256: row.sha256, size: row.size, mediaType }, id);
        return { part: await store.part(workspace, id, name) ?? row, added: true };
      });
      // Another request named the same bytes first: these are not needed.
      if (!outcome.added) await release([key]);
      state = "named";
      return outcome;
    } catch (error) {
      // Bytes no row names go at once, and the file keeps the parts it had.
      if (state === "committed") await release([key]);
      if (state === "pending") await pending.abort().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Moves bytes a module kept for a file before files had parts onto a part of the file (OD2), as the documents port's
   * `adoptPart`: nobody's access, no lock, no Trash, no quota and no limit is asked, since the bytes were the file's
   * already, and nobody is told, since nothing in the file changes for its people. The bytes are written and counted
   * as `put` writes them, under a key of the file's own, before the row that names them.
   */
  async function adopt(workspace: string, id: string, input: NewFilePart & { name: string; by: string; createdAt?: number }): Promise<StoredFilePart | undefined> {
    if (!FILE_PART_NAME.test(input.name)) throw invalid("A part's name is up to 128 letters, digits, dots, hyphens and underscores, and does not start with a dot.");
    const entry = await entryOf(workspace, id);
    if (!entry) return undefined;
    if (isContainer(entry.file.kind)) throw invalid("A folder or a shared drive owns no parts: name a file.");
    const mediaType = filePartMediaType(input.mediaType);
    const fileName = filePartFileName(input.fileName);
    const key = newBlobKey(id);
    const pending = await blobs.begin(key);
    let state: "pending" | "committed" | "named" = "pending";
    try {
      const counted = { bytes: 0, hash: createHash("sha256") };
      const whole = input.bytes instanceof Uint8Array ? input.bytes : undefined;
      const source: AsyncIterable<Uint8Array> = whole ? (async function* () { yield whole; })() : input.bytes as AsyncIterable<Uint8Array>;
      // No limit holds bytes that are the file's already; the count is only kept.
      await pending.write(capped(source, Number.MAX_SAFE_INTEGER, counted), { final: true });
      if (counted.bytes === 0) throw empty();
      const facts = await pending.commit({ size: counted.bytes, sha256: counted.hash.digest("hex") });
      state = "committed";
      if (misnamed(input.name, facts.sha256)) throw notItsHash();
      const row: StoredFilePart = {
        fileId: id, name: input.name, sha256: facts.sha256, size: facts.size, mediaType, ...(fileName !== undefined ? { fileName } : {}),
        blob: key, createdBy: input.by, createdAt: input.createdAt ?? now(),
      };
      const outcome = await repository.atomically(async (store) => {
        const there = await store.part(workspace, id, input.name);
        if (there) return same(there, facts.sha256);
        if (!await store.putPart(workspace, row)) {
          // Another move wrote the same name meanwhile (the row is kept once), or the file is gone.
          const written = await store.part(workspace, id, input.name);
          return written ? same(written, facts.sha256) : undefined;
        }
        return { part: await store.part(workspace, id, input.name) ?? row, added: true };
      });
      // The file has these bytes already, or is gone: those just written are not needed.
      if (!outcome?.added) await release([key]);
      state = "named";
      return outcome?.part;
    } catch (error) {
      if (state === "committed") await release([key]);
      if (state === "pending") await pending.abort().catch(() => undefined);
      throw error;
    }
  }

  return {
    put,
    /** Refuses unless the caller may be shown the file's parts through a route or a capability. */
    async readable(caller: Caller, id: string): Promise<void> { await shown(caller, id); },
    /** The parts of a file, for a route or a capability. */
    async list(caller: Caller, id: string): Promise<FilePart[]> {
      await shown(caller, id);
      return (await repository.parts(caller.workspace, id)).map(partOf);
    },
    /** One part with the key of its bytes, for a route or a capability. */
    async get(caller: Caller, id: string, name: string): Promise<StoredFilePart> {
      await shown(caller, id);
      const part = FILE_PART_NAME.test(name) ? await repository.part(caller.workspace, id, name) : undefined;
      if (!part) throw noPart();
      return part;
    },
    /** The documents port's three, for server modules (platform/server-core/src/documents.ts). */
    port: {
      async parts(caller: Caller, id: string): Promise<FilePart[]> {
        if (!await found(caller, id, "open")) return [];
        return (await repository.parts(caller.workspace, id)).map(partOf);
      },
      async part(caller: Caller, id: string, name: string, use: ContentUse = "open"): Promise<PortPart | undefined> {
        if (!FILE_PART_NAME.test(name) || !await found(caller, id, use)) return undefined;
        const part = await repository.part(caller.workspace, id, name);
        return part && { ...partOf(part), key: part.blob };
      },
      putPart: async (caller: Caller, id: string, part: NewFilePart): Promise<FilePart> => partOf((await put(caller, id, part)).part),
      async checkPart(caller: Caller, parentId: string | null, size: number): Promise<void> {
        // How full a place is and what it takes is said to whoever may add to it, and to nobody else.
        if (parentId) await access.check(caller, parentId, "create_child");
        const { maxBytes } = await limits(caller);
        if (size > maxBytes) throw tooLarge(maxBytes);
        if (size > 0) await options.checkQuota?.(caller, { parentId }, size, "upload");
      },
      /** A part whoever may see it, for a module whose own guard asks the caller afterwards (OD2). */
      async partEntry(workspace: string, id: string, name: string): Promise<PortPart | undefined> {
        const part = FILE_PART_NAME.test(name) ? await repository.part(workspace, id, name) : undefined;
        return part && { ...partOf(part), key: part.blob };
      },
      adoptPart: async (workspace: string, id: string, part: NewFilePart & { name: string; by: string; createdAt?: number }): Promise<FilePart | undefined> => {
        const adopted = await adopt(workspace, id, part);
        return adopted && partOf(adopted);
      },
    },
  };
}

/**
 * The readers of which parts a file's content uses, one per kind of file, which the modules that own content register
 * (OD2; server-core's `PARTS_IN_USE`). Drive asks the reader of a file's kind, then adds what the drafts it keeps of the
 * file for people use (EN1), read by the same module from the drafts' content, and the moment the reading began. A kind
 * nobody reads answers nothing, nor does a file with a kept draft whose module reads no content handed over: nothing of
 * such a file may then be judged unused.
 */
export function partsInUseReaders(
  kindOf: (workspace: string, id: string) => Promise<string | undefined>,
  keptDrafts: (workspace: string, id: string) => Promise<{ owner: string; body: string }[]> = async () => [],
  now: () => number = Date.now,
): PartsInUseReaders {
  const readers = new Map<string, { read: PartsInUseReader; namesIn?: PartNamesReader }>();
  return {
    register(kinds, reader, namesIn) {
      const taken = kinds.filter((kind) => readers.has(kind));
      if (taken.length) throw new Error(`The parts in use of ${taken.join(", ")} files have a reader already.`);
      for (const kind of kinds) readers.set(kind, { read: reader, ...(namesIn ? { namesIn } : {}) });
    },
    async inUse(workspace, id) {
      const readAt = now();
      const kind = await kindOf(workspace, id);
      const reader = kind === undefined ? undefined : readers.get(kind);
      if (!reader) return undefined;
      const answer = await reader.read(workspace, id);
      if (!answer) return undefined;
      const drafts = await keptDrafts(workspace, id);
      if (drafts.length && !reader.namesIn) return undefined;
      const names = new Set(answer.names);
      for (const draft of drafts) {
        let content: unknown;
        // A draft whose content cannot be read cannot be judged: nothing of the file is then unused.
        try { content = JSON.parse(draft.body); } catch { return undefined; }
        for (const name of await reader.namesIn!(kind!, content)) names.add(name);
      }
      return { ...answer, names: [...names], keptDrafts: drafts.map((draft) => draft.owner), readAt };
    },
  };
}

const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412, unsupported: 501,
  not_enabled: 503, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

/** A refusal as the routes answer it: 413 for a part too large, the standard body otherwise. */
function refuse(reply: FastifyReply, error: unknown) {
  if (error instanceof CatalogError) return reply.code(409).send({ code: "conflict", message: error.message });
  if (!isWorkspaceError(error) || error.code === "internal") throw error;
  const body = error.toBody();
  const reason = typeof body.detail === "object" && body.detail ? (body.detail as { reason?: string }).reason : undefined;
  return reply.code(reason === "too_large" ? 413 : statusOf[error.code]).header("Cache-Control", "no-store").send(body);
}

/** Lets what is left of a refused part go by unwritten, so that the answer reaches a client still sending. */
async function drain(body: unknown) {
  if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function") return;
  try { for await (const _chunk of body as AsyncIterable<unknown>) { /* unwritten */ } } catch { /* the client went */ }
}

/** Records that a program took a copy of the file's content (ENT-013), before it is given any (index.ts, `taken`). */
export type Taken = (caller: Caller, file: string) => Promise<void>;

/**
 * The page's routes of parts, in Drive's scope of routes, where `application/octet-stream` arrives as a stream. For a
 * program each stands for the capability that does the same and is decided and recorded as that capability is
 * (AGP-070).
 */
export function partRoutesOf(scope: FastifyInstance, parts: Parts, blobs: BlobStorage, taken: Taken, allow: (scope: Scope, programs?: ProgramRoute) => preHandlerAsyncHookHandler, me: (request: FastifyRequest) => Caller) {
  const tags = ["files"];
  const ID = "^[A-Za-z0-9_-]{1,80}$";
  const fileParams = { type: "object", properties: { id: { type: "string", pattern: ID } }, required: ["id"] } as const;
  const partParams = { type: "object", properties: { id: { type: "string", pattern: ID }, name: { type: "string", pattern: FILE_PART_NAME_PATTERN } }, required: ["id", "name"] } as const;
  type OfFile = { Params: { id: string } };
  type OfPart = { Params: { id: string; name: string } };
  const fileInput = (request: FastifyRequest) => ({ id: (request.params as { id: string }).id });
  const partInput = (request: FastifyRequest) => { const { id, name } = request.params as { id: string; name: string }; return { id, name }; };
  // Kept by no cache (ENT-012): after access is taken away no copy is served without the server asking who is calling.
  const PRIVATE = "private, no-store";

  scope.get<OfFile>(routes.fileParts(":id"), {
    preHandler: allow("read", { capability: filePartOperations.list, input: fileInput }),
    schema: { summary: "The parts a file owns", description: `As ${filePartOperations.list}: each part's name, SHA-256, size and media type, the oldest first.`, tags, params: fileParams },
  }, async (request, reply) => {
    try {
      return reply.header("Cache-Control", PRIVATE).send(await parts.list(me(request), request.params.id));
    } catch (error) { return refuse(reply, error); }
  });

  scope.post<OfFile & { Body: Readable | undefined; Querystring: Record<string, string | undefined> }>(routes.fileParts(":id"), {
    preHandler: allow("write", { capability: filePartOperations.put, input: fileInput }),
    schema: {
      summary: "Add a part to a file", tags, params: fileParams,
      description: `The body is the part's bytes, sent as application/octet-stream, with their media type in ?${FILE_PART_TYPE_PARAMETER}= and optionally the name they came under in ?${FILE_PART_FILE_NAME_PARAMETER}=. The part is named by the SHA-256 of its bytes. Answers 201 with the part when it was added, and 200 with the part there is when the file already had these bytes. A part too large is refused with 413.`,
      querystring: { type: "object", properties: { [FILE_PART_TYPE_PARAMETER]: { type: "string", maxLength: 255 }, [FILE_PART_FILE_NAME_PARAMETER]: { type: "string", maxLength: 1024 } } },
    },
  }, async (request, reply) => {
    try {
      // Only bytes sent as bytes arrive here as a stream: anything else was read as what it said it was.
      const sent = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
      if (sent !== "application/octet-stream") {
        return reply.code(415).send({ code: "invalid_input", message: `A part's bytes are sent as application/octet-stream, with their own media type in ?${FILE_PART_TYPE_PARAMETER}=.` });
      }
      const length = request.headers["content-length"];
      if (length !== undefined && !/^\d{1,15}$/.test(length)) throw invalid("Content-Length is a whole number of bytes.");
      const body: AsyncIterable<Uint8Array> = request.body ?? (async function* () { /* no bytes */ })();
      const { part, added } = await parts.put(me(request), request.params.id, {
        bytes: body, mediaType: request.query[FILE_PART_TYPE_PARAMETER] ?? "", fileName: request.query[FILE_PART_FILE_NAME_PARAMETER],
        ...(length !== undefined ? { size: Number(length) } : {}),
      });
      return reply.code(added ? 201 : 200).header("Cache-Control", PRIVATE).header("Location", routes.filePart(request.params.id, part.name)).send(partOf(part));
    } catch (error) {
      await drain(request.body);
      return refuse(reply, error);
    }
  });

  /**
   * What a part's bytes are answered with: their hash, and their type as bytes that run nothing. A picture, a sound, a
   * video and a PDF are answered as what they are, which is what a page shows of a part. Anything else is answered as
   * bytes of no stated kind, whatever it was stored as, so that no page of this origin can load a part as its script
   * or its stylesheet, which `nosniff` alone would let through; what the part is stays in its listing.
   */
  const SHOWN = /^(?:image|audio|video)\/|^application\/pdf$/;
  const describe = (reply: FastifyReply, part: StoredFilePart) => {
    reply.header("Cache-Control", PRIVATE).header("ETag", `"${part.sha256}"`).header("Accept-Ranges", "bytes").type(SHOWN.test(part.mediaType) ? part.mediaType : UNKNOWN_PART_TYPE)
      .header("X-Content-Type-Options", "nosniff").header("Content-Security-Policy", "default-src 'none'; sandbox").header("Cross-Origin-Resource-Policy", "same-origin");
    // A part may be an SVG or a page: opened at its own address it is saved, never run.
    if (/(?:html|svg|xml)/i.test(part.mediaType)) reply.header("Content-Disposition", "attachment");
    return reply;
  };

  // Before GET, which would otherwise answer HEAD itself, and read the bytes to do so.
  scope.head<OfPart>(routes.filePart(":id", ":name"), {
    preHandler: allow("read", { capability: filePartOperations.get, input: partInput }),
    schema: { summary: "What a part is, in its headers", tags, params: partParams },
  }, async (request, reply) => {
    try {
      const part = await parts.get(me(request), request.params.id, request.params.name);
      return describe(reply, part).header("Content-Length", part.size).send();
    } catch (error) {
      if (!isWorkspaceError(error) || error.code === "internal") throw error;
      return reply.code(statusOf[error.code]).header("Cache-Control", "no-store").send();
    }
  });

  scope.get<OfPart>(routes.filePart(":id", ":name"), {
    preHandler: allow("read", { capability: filePartOperations.get, input: partInput }),
    schema: { summary: "A part's bytes", description: "The bytes, whole or the one Range asked for, with the part's media type and its SHA-256 as the ETag.", tags, params: partParams },
  }, async (request, reply) => {
    try {
      const caller = me(request);
      const part = await parts.get(caller, request.params.id, request.params.name);
      describe(reply, part);
      const range = byteRange(request.headers.range, part.size);
      if (range === "unsatisfiable") return reply.code(416).header("Content-Range", `bytes */${part.size}`).send();
      // What a program reads is a copy that left, recorded first; once for a copy read in several ranges. The page
      // draws a part inside the file it has open, which is no copy taken, as with the file's own snapshot.
      if (caller.context && recordedFirst(caller.context) && (!range || range.start === 0)) await taken(caller, request.params.id);
      const bytes = await blobs.read(part.blob, range);
      if (range) return reply.code(206).header("Content-Range", `bytes ${range.start}-${range.end}/${part.size}`).header("Content-Length", range.end - range.start + 1).send(bytes);
      return reply.header("Content-Length", part.size).send(bytes);
    } catch (error) { return refuse(reply, error); }
  });
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** What programs do with parts: list them, read one, add one. The same rules as the routes, by the same functions. */
export function partCapabilities(parts: Parts, repository: FilesRepository, blobs: BlobStorage, taken: Taken): Capability[] {
  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
  const id = { type: "string", description: "The id of the file, as drive.file.list gives it." } as const;
  const list: CapabilityDefinition = {
    ...base, id: filePartOperations.list, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.file", target: "id" }],
    description: `Lists the parts a file owns: named bytes beside its content, such as the pictures placed in a document or the source of an image file. Each has a name, which is the SHA-256 of its bytes unless a server module named it, its size, its media type and when it was written, the oldest first. A part no kept version of the content names any more, in a file whose content declared which parts it uses, carries unusedSince: it is removed after the organization's period of grace, or at once by ${filePartOperations.clean}; no editor declares, so none carries it today, and parts are removed only with their file. For whoever may read the file; a file in Trash shows none.`,
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id } },
    output: { type: "array", items: filePartSchema },
  };
  const get: CapabilityDefinition = {
    ...base, id: filePartOperations.get, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.file", target: "id", reaches: ["outside"] }],
    description: `Reads one part of a file by the name that ${filePartOperations.list} gives. Answers what the part is, the address its bytes are read at over HTTP (GET, whole or with Range), and the bytes themselves in base64 when the part is no larger than ${FILE_PART_INLINE_BYTES / 1024 / 1024} MB. For whoever may read the file.`,
    input: {
      type: "object", additionalProperties: false, required: ["id", "name"],
      properties: { id, name: { type: "string", pattern: FILE_PART_NAME_PATTERN, description: `The part's name, as ${filePartOperations.list} gives it.` } },
    },
    output: {
      ...filePartSchema, required: [...filePartSchema.required, "url"],
      properties: {
        ...filePartSchema.properties,
        url: { type: "string", description: "The address of the bytes on the workspace server: GET it whole or with Range." },
        data: { type: "string", description: "The bytes in base64, when the part is small enough to be carried in the answer." },
      },
    },
  };
  const put: CapabilityDefinition = {
    ...base, id: filePartOperations.put, kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "drive.file", target: "id" }],
    description: `Adds a part to a file: bytes the file owns beside its content, such as a picture a document shows. The part is named by the SHA-256 of its bytes and is written once: the same bytes again answer the part there is, and nothing changes a part. A part stays with the file until the file is deleted for good; only in a file whose content declared which parts it uses, which no editor does, is a part no saved version names removed after the organization's period of grace. It counts in the file's storage. Give the bytes in base64; bytes too large for one call are sent over HTTP instead, with POST to the file's parts address as application/octet-stream. For whoever may edit the file, which must be outside Trash and not locked. Answers the part.`,
    input: {
      type: "object", additionalProperties: false, required: ["id", "data", "mediaType"],
      properties: {
        id,
        data: { type: "string", description: "The part's bytes in base64." },
        mediaType: { type: "string", description: "What the bytes are, as a media type.", examples: ["image/png"] },
        fileName: { type: "string", description: "The name of the file the bytes came from, kept with the part.", examples: ["logo.png"] },
      },
    },
    output: filePartSchema,
  };
  const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
  return [
    { definition: list, run: (input: { id: string }, context: ExecutionContext) => parts.list(callerOf(context), String(input.id)) } as Capability,
    {
      definition: get,
      async run(input: { id: string; name: string }, context: ExecutionContext): Promise<FilePartContent> {
        const caller = callerOf(context);
        const part = await parts.get(caller, String(input.id), String(input.name));
        const answer: FilePartContent = { ...partOf(part), url: routes.filePart(part.fileId, part.name) };
        if (part.size > FILE_PART_INLINE_BYTES) return answer;
        // What a program reads is a copy that left, as a download is (ENT-013).
        await taken(caller, part.fileId);
        const chunks: Buffer[] = [];
        for await (const chunk of await blobs.read(part.blob)) chunks.push(Buffer.from(chunk as Uint8Array));
        return { ...answer, data: Buffer.concat(chunks).toString("base64") };
      },
    } as Capability,
    {
      definition: put,
      // A store that only reads cannot take a part.
      availability: () => repository.readOnly ? readOnly : { state: "ready" as const },
      // An answer kept for an idempotency key is given again only to whoever may still read the file's parts.
      authorizeResult: (input: { id: string }, context: ExecutionContext) => parts.readable(callerOf(context), String(input.id)),
      async run(input: { id: string; data: string; mediaType: string; fileName?: string }, context: ExecutionContext): Promise<FilePart> {
        const data = String(input.data).replace(/\s+/g, "");
        if (!BASE64.test(data) || data.length % 4 === 1) throw invalid("data is the part's bytes in base64.");
        const { part } = await parts.put(callerOf(context), String(input.id), { bytes: new Uint8Array(Buffer.from(data, "base64")), mediaType: String(input.mediaType), fileName: input.fileName });
        return partOf(part);
      },
    } as Capability,
  ];
}
