import { randomBytes, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import type { Scope } from "@open-workspace/core/api";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { CatalogError, contentRevision, planCreate, type FileView } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProgramRoute } from "@open-workspace/server-core/module";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { BlobStorage, PendingBlob, PendingState } from "@open-workspace/server-core/storage";
import {
  PART_TYPE, UPLOAD_EXPIRES, UPLOAD_LENGTH, UPLOAD_OFFSET, uploadRoutes, type UploadSession, type UploadStart,
} from "@open-workspace/drive-contracts/uploads";
import type { FilesAccess } from "./access.ts";
import type { FileApprovalService } from "./approvals.ts";
import { newBlobKey, UPLOAD_LIFETIME } from "./blobs.ts";
import type { Announce } from "./documents.ts";
import { assertSharedDrivePlacementLimits, type SharedDriveLimits } from "./limits.ts";
import type { PutNewFile } from "./projects.ts";
import type { FilesRepository, StoredUpload, UploadEntry } from "./repository.ts";

/*
 * Resumable uploads (K4; ENT-003; DRV-03, DRV-09): a file sent in parts, each acknowledged with the offset the store
 * of bytes kept, by the protocol of contracts/uploads.ts.
 *
 * - A session is its caller's. It is found by an id of 256 random bits, and only by the person who started it, in
 *   the organization they started it in: to anyone else it does not exist, so its id is no key to it.
 * - Each part is checked against the session's declared size and the offset the store kept, which the store itself
 *   says when the session is taken up again; a part at another offset is refused with that offset, so a part sent
 *   twice is kept once. One request writes to a session at a time: it holds the session while it writes.
 * - The bytes are written as one pending object of the store, under a key no row names. When the last byte arrives,
 *   the whole is verified against the size and the SHA-256 declared at the start, and becomes the file's in the
 *   transaction that marks the session finished: once. A finished session answers the same file again.
 * - The largest upload is asked when the session starts and again before its bytes become the file's, as are the
 *   caller's rights on the folder or the file.
 * - A session that is not finished expires a week after it starts, as Google Drive's resumable session does; the
 *   hourly sweep gives up what it kept, and the store's own sweep takes any pending object older than that. Neither
 *   touches bytes a row names.
 */

/** How long a request holds a session it writes to without news of it: a minute, renewed while bytes arrive. */
export const UPLOAD_HOLD = 60 * 1000;
const RENEW_AFTER = 20 * 1000;
const UPLOAD_ID = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;
const KIND = /^[a-z][a-z0-9-]{0,39}$/;

const gone = () => new WorkspaceError("not_found", "There is no such upload, or it expired. Start it again.");
const invalid = (message: string) => new WorkspaceError("invalid_input", message);
/** The offset the server kept, for a part sent from another one. */
const elsewhere = (offset: number) => new WorkspaceError("conflict", `The upload goes on from byte ${offset}. Send the part from there.`,
  { detail: { reason: "offset", offset }, retryable: true });
const busy = () => new WorkspaceError("conflict", "Another request is writing to this upload. Ask for its offset and go on from there.",
  { detail: { reason: "locked" }, retryable: true, retryAfter: 1 });
const tooLarge = (limit: number) => new WorkspaceError("invalid_input",
  `The file is larger than ${Math.floor(limit / 1024 / 1024)} MB, the largest this workspace takes.`, { detail: { reason: "too_large", limit } });

export interface UploadOptions {
  /** The repository whose transactions remove the bytes a change stops naming (blobs.ts, `releasing`). */
  repository: FilesRepository;
  putNewFile: PutNewFile;
  access: FilesAccess;
  blobs: BlobStorage;
  announce: Announce;
  /** The largest upload the caller's organization takes, in bytes. */
  largest(caller: Caller): Promise<number>;
  /** Removes committed bytes no row names. */
  release(keys: string[]): Promise<void>;
  /** Enforces organization/group file creation controls before starting a new upload. */
  checkCreation?: (caller: Caller, kind: string) => Promise<void>;
  /** Enforces pooled/user/shared-drive storage quotas before starting or finishing an upload. */
  checkQuota?: (caller: Caller, target: { parentId?: string | null; fileId?: string }, deltaBytes: number, operation?: "upload") => Promise<void>;
  /** Reads the organization's shared-drive item and folder nesting depth limits (BP32). */
  readSharedDriveLimits?: (workspace: string) => Promise<Pick<SharedDriveLimits, "maxItems" | "maxDepth">>;
  /** Enforces file approval locks and resets active approvals when bytes are replaced (BP55 Step 1). */
  approvals?: Pick<FileApprovalService, "assertUnlocked" | "onFileEditedInTransaction" | "syncAfterEditReset">;
  /** BP65 (W.4): inspects committed upload bytes for C2PA / GB 45438 AI provenance metadata. */
  onFileBytesStored?: (workspace: string, fileId: string, blobKey: string, mediaType: string | undefined, filename: string, size: number) => Promise<void>;
  /** BP65 (W.4): enriches a FileView with AI disclosure summary after upload finishes. */
  enrichView?: (workspace: string, view: FileView | undefined) => Promise<FileView | undefined>;
  now?: () => number;
}

export type Uploads = ReturnType<typeof uploadsOf>;

/** The platform can identify a person's own session, including a client using that session as the person. */
export function directUpload(caller: Caller): boolean {
  const context = caller.context;
  return !!context && context.workspace === caller.workspace && context.actor.id === caller.user && context.actor.kind === "person"
    && !context.actor.agent && !context.delegation && !context.setup && !context.taskId && (context.channel === "page" || context.channel === "http");
}

export function uploadsOf(options: UploadOptions) {
  const { repository, putNewFile, access, blobs, announce, largest, release } = options;
  const now = options.now ?? Date.now;

  const sessionOf = (upload: StoredUpload, offset = upload.received): UploadSession => ({
    id: upload.id, url: uploadRoutes.upload(upload.id), size: upload.size, offset, partSize: blobs.granularity,
    expiresAt: upload.expiresAt, finished: upload.finishedAt !== undefined, fileId: upload.fileId,
  });

  /** The caller's own session, or none at all. */
  async function mine(caller: Caller, id: string) {
    if (!UPLOAD_ID.test(id)) throw gone();
    const upload = await repository.upload(caller.workspace, id);
    if (!upload || upload.owner !== caller.user) throw gone();
    if (upload.finishedAt === undefined && upload.expiresAt <= now()) throw gone();
    return upload;
  }

  /** The pending object again, from what the store says it kept. One the store no longer has ends the session. */
  async function resumed(upload: StoredUpload): Promise<PendingBlob> {
    try {
      return await blobs.resume(upload.pending);
    } catch (error) {
      if (isWorkspaceError(error) && error.code === "not_found") {
        await repository.removeUpload(upload.workspace, upload.id);
        throw gone();
      }
      throw error;
    }
  }

  async function start(caller: Caller, input: UploadStart & { preview?: string }): Promise<UploadSession> {
    const { workspace, user } = caller;
    const { size } = input;
    if (!Number.isSafeInteger(size) || size < 0) throw invalid("The size is the whole file's, in bytes.");
    if (typeof input.sha256 !== "string" || !SHA256.test(input.sha256)) throw invalid("The SHA-256 is the whole file's, as 64 hexadecimal digits.");
    const limit = await largest(caller);
    if (size > limit) throw tooLarge(limit);
    let fileId: string;
    let entry: UploadEntry | undefined;
    if (input.file !== undefined) {
      if (input.name !== undefined || input.folder !== undefined || input.kind !== undefined || input.importName !== undefined) {
        throw invalid("An upload that replaces a file's bytes keeps the file's name, folder and kind: give the file alone.");
      }
      await access.check(caller, input.file, "edit");
      await options.approvals?.assertUnlocked(workspace, input.file);
      const file = (await repository.catalog(workspace, [input.file])).find((candidate) => candidate.id === input.file);
      if (!file) throw new WorkspaceError("not_found", "There is no such file.");
      if (file.kind === "folder" || file.kind === "project") throw invalid("A folder holds no bytes of its own.");
      const prevContent = await repository.content(workspace, file.id);
      const existingBytes = Math.max(file.size ?? 0, prevContent?.size ?? 0);
      await options.checkQuota?.(caller, { fileId: file.id }, Math.max(0, size - existingBytes), "upload");
      fileId = file.id;
    } else {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name) throw invalid("A new file needs a name.");
      const kind = input.kind ?? "upload";
      if (!KIND.test(kind) || kind === "folder" || kind === "project") throw invalid("A file sent in parts is an upload, or an editor's file that converts it.");
      await options.checkCreation?.(caller, kind);
      const parentId = input.folder ?? null;
      if (parentId) await access.check(caller, parentId, "create_child");
      if (parentId && options.readSharedDriveLimits) {
        const limits = await options.readSharedDriveLimits(workspace);
        assertSharedDrivePlacementLimits(await repository.catalog(workspace), parentId, { items: 1, folderDepth: 0 }, limits);
      }
      await options.checkQuota?.(caller, { parentId }, size, "upload");
      fileId = randomUUID();
      entry = {
        kind, name, parentId, ...(kind === "upload" && directUpload(caller) ? { personalUpload: true } : {}), ...(input.mediaType ? { mediaType: input.mediaType } : {}),
        ...(input.importName ? { importName: input.importName } : {}), ...(input.preview ? { preview: input.preview } : {}),
      };
    }
    const pending = await blobs.begin(newBlobKey(fileId));
    const at = now();
    const upload: StoredUpload = {
      id: randomBytes(32).toString("base64url"), workspace, owner: user, fileId, ...(entry ? { entry } : {}),
      size, sha256: input.sha256.toLowerCase(), received: 0, pending: pending.state, createdAt: at, expiresAt: at + UPLOAD_LIFETIME,
    };
    try {
      await repository.putUpload(upload);
    } catch (error) {
      await pending.abort().catch(() => undefined);
      throw error;
    }
    return sessionOf(upload);
  }

  /** Where the session stands: the offset the store kept, or the one last acknowledged while a request writes. */
  async function status(caller: Caller, id: string): Promise<UploadSession> {
    const upload = await mine(caller, id);
    if (upload.finishedAt !== undefined || (upload.writer && (upload.writingUntil ?? 0) > now())) return sessionOf(upload);
    return sessionOf(upload, (await resumed(upload)).state.offset);
  }

  async function cancel(caller: Caller, id: string) {
    const upload = await mine(caller, id);
    if (upload.finishedAt === undefined) {
      try {
        await (await blobs.resume(upload.pending)).abort();
      } catch (error) {
        if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
      }
    }
    await repository.removeUpload(caller.workspace, id);
    return { id, cancelled: true };
  }

  /** Makes the verified bytes the file's, in the transaction that finishes the session. */
  async function finish(caller: Caller, upload: StoredUpload, pending: PendingBlob, writer: string) {
    const { workspace, user } = caller;
    const { id, fileId, entry } = upload;
    const key = upload.pending.key;
    const limit = await largest(caller);
    if (upload.size > limit) {
      await pending.abort().catch(() => undefined);
      await repository.removeUpload(workspace, id);
      throw tooLarge(limit);
    }
    let facts: { size: number; sha256: string };
    try {
      facts = await pending.commit({ size: upload.size, sha256: upload.sha256 });
    } catch (error) {
      // What does not match is gone from the store, and with it the session.
      await pending.abort().catch(() => undefined);
      await repository.removeUpload(workspace, id);
      throw error;
    }
    try {
      if (entry) await options.checkCreation?.(caller, entry.kind);
      if (entry?.parentId) await access.check(caller, entry.parentId, "create_child");
      if (!entry) {
        await access.check(caller, fileId, "edit");
        await options.approvals?.assertUnlocked(workspace, fileId);
        await access.partsPassed(caller, fileId, "replace");
      }
      if (entry) {
        await options.checkQuota?.(caller, { parentId: entry.parentId }, facts.size, "upload");
      } else {
        const file = (await repository.catalog(workspace, [fileId])).find((candidate) => candidate.id === fileId);
        const prevContent = await repository.content(workspace, fileId);
        const existingBytes = Math.max(
          file?.size ?? 0,
          prevContent ? (prevContent.kind === "snapshot" ? Buffer.byteLength(prevContent.body ?? "", "utf8") : (prevContent.size ?? 0)) : 0,
        );
        await options.checkQuota?.(caller, { fileId }, Math.max(0, facts.size - existingBytes), "upload");
      }
      const finishLimits = entry?.parentId && options.readSharedDriveLimits ? await options.readSharedDriveLimits(workspace) : undefined;
      let postReset: { file: { id: string; name: string }; resetRequestsToWithdraw: string[]; resetApprovalIds: string[] } | undefined;
      await repository.atomically(async (store) => {
        if (!await store.finishUpload(workspace, id, writer, now())) throw new WorkspaceError("conflict", "The upload was given up while it was finishing.");
        const catalog = await store.catalog(workspace);
        if (entry) {
          await access.checkMove(store, caller, fileId, entry.parentId, []);
          if (finishLimits) {
            assertSharedDrivePlacementLimits(catalog, entry.parentId, { items: 1, folderDepth: 0 }, finishLimits);
          }
          const planned = planCreate(catalog, { id: fileId, kind: entry.kind, name: entry.name, parentId: entry.parentId, mediaType: entry.mediaType,
            size: facts.size, importName: entry.importName, preview: entry.preview }, now());
          const made = planned.kind === "upload" ? { ...planned, savedAt: planned.modifiedAt } : planned;
          await putNewFile(store, caller, made);
          await store.putContent(workspace, fileId, { kind: "bytes", mediaType: entry.mediaType, blob: key, ...facts });
          await announce(caller, "files.file.created", { id: fileId, kind: made.kind, name: made.name, parentId: made.parentId }, fileId);
          // Re-read the writer history inside this transaction. A delegated chunk may have claimed the session after the initial read.
          const personalUpload = entry.personalUpload && directUpload(caller) && (await store.upload(workspace, id))?.entry?.personalUpload;
          await announce(caller, "files.file.saved", { id: fileId, kind: made.kind, revision: contentRevision(made), ...(personalUpload ? { personalUpload: true } : {}) }, fileId);
          return;
        }
        await access.checkMove(store, caller, fileId, null, ["edit"]);
        await options.approvals?.assertUnlocked(workspace, fileId, store);
        const current = catalog.find((file) => file.id === fileId);
        if (!current) throw new WorkspaceError("not_found", "The file is gone.");
        const savedAt = Math.max(now(), contentRevision(current) + 1);
        const changed = current.kind === "upload" ? { ...current, size: facts.size, modifiedAt: savedAt, savedAt } : current;
        await store.put(workspace, user, changed);
        await store.putContent(workspace, fileId, { kind: "bytes", mediaType: current.mediaType, blob: key, ...facts });
        await announce(caller, "files.file.saved", { id: fileId, kind: changed.kind, revision: contentRevision(changed) }, fileId, changed.parentId);
        const reset = await options.approvals?.onFileEditedInTransaction(store, caller, changed, { contentHash: facts.sha256, size: facts.size, now: savedAt });
        if (reset && (reset.resetRequestsToWithdraw.length || reset.resetApprovalIds.length)) {
          postReset = { file: changed, resetRequestsToWithdraw: reset.resetRequestsToWithdraw, resetApprovalIds: reset.resetApprovalIds };
        }
      });
      if (postReset) {
        await options.approvals?.syncAfterEditReset(caller, postReset.file, postReset.resetRequestsToWithdraw, postReset.resetApprovalIds);
      }
      const storedView = await access.view(caller, fileId);
      await options.onFileBytesStored?.(workspace, fileId, key, entry?.mediaType ?? storedView?.mediaType, entry?.name ?? storedView?.name ?? fileId, facts.size).catch(() => undefined);
    } catch (error) {
      // The bytes are committed and no row names them: they go now, and the session with them.
      await release([key]);
      await repository.removeUpload(workspace, id).catch(() => undefined);
      throw error;
    }
    const finished = await repository.upload(workspace, id);
    const rawView = await access.view(caller, fileId);
    const file = options.enrichView ? await options.enrichView(workspace, rawView) : rawView;
    return { session: sessionOf(finished ?? { ...upload, received: upload.size, finishedAt: now() }), file };
  }

  /**
   * Writes the part of `length` bytes that `body` carries at `offset`. Answers the session afterwards, and the file
   * once the last byte arrived and the whole was verified.
   */
  async function append(caller: Caller, id: string, offset: number, length: number, body: AsyncIterable<Uint8Array>):
    Promise<{ session: UploadSession; file?: FileView }> {
    const { workspace } = caller;
    const upload = await mine(caller, id);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw invalid("The part's offset and length are whole numbers of bytes.");
    if (upload.finishedAt !== undefined) {
      // The last part again, as a client that lost the answer sends it: the same file, made once.
      if (offset + length !== upload.size) throw elsewhere(upload.size);
      const file = await access.view(caller, upload.fileId);
      if (!file) throw gone();
      return { session: sessionOf(upload), file };
    }
    if (offset + length > upload.size) throw invalid(`The part goes past the end of the file, which is ${upload.size} bytes.`);
    const final = offset + length === upload.size;
    if (!final && (length === 0 || length % blobs.granularity !== 0)) {
      throw invalid(`A part that is not the last is a multiple of ${blobs.granularity} bytes.`);
    }
    const writer = randomUUID();
    if (!await repository.claimUpload(workspace, id, writer, now(), now() + UPLOAD_HOLD, !directUpload(caller))) throw busy();
    let held = true;
    let state: PendingState = upload.pending;
    let received = upload.received;
    try {
      const pending = await resumed(upload);
      state = pending.state;
      received = state.offset;
      if (offset !== received) throw elsewhere(received);
      let renewed = now();
      const part = async function* () {
        let arrived = 0;
        for await (const chunk of body) {
          arrived += chunk.length;
          if (arrived > length) throw invalid("More bytes arrived than the part announced.");
          // The session stays this request's while bytes arrive; one that lost it writes nothing more.
          if (now() - renewed > RENEW_AFTER) {
            if (!await repository.claimUpload(workspace, id, writer, now(), now() + UPLOAD_HOLD)) throw busy();
            renewed = now();
          }
          yield chunk;
        }
        if (arrived < length) throw invalid("The part ended before its last byte.");
      };
      try {
        await pending.write(part(), { final });
      } finally {
        state = pending.state;
        received = state.offset;
      }
      if (!final || received !== upload.size) {
        held = false;
        await repository.recordUpload(workspace, id, writer, { received, pending: state });
        return { session: sessionOf({ ...upload, pending: state }, received) };
      }
      held = false;
      const done = await finish(caller, { ...upload, pending: state }, pending, writer);
      return { session: done.session, ...(done.file ? { file: done.file } : {}) };
    } finally {
      // What was kept is recorded, whatever stopped the write: the next request goes on from there.
      if (held) await repository.recordUpload(workspace, id, writer, { received, pending: state }).catch(() => undefined);
    }
  }

  return { start, status, append, cancel };
}

/**
 * Gives up the sessions that expired before `now`: what their pending objects kept goes, and the sessions with them.
 * Finished ones only leave their record. Answers how many went.
 */
export async function sweepUploads(options: { repository: FilesRepository; blobs: BlobStorage; now: number }) {
  const { repository, blobs, now } = options;
  let swept = 0;
  for (let batch = 0; batch < 100; batch++) {
    const expired = await repository.expiredUploads(now, 100);
    if (!expired.length) break;
    for (const upload of expired) {
      if (upload.finishedAt === undefined) await blobs.resume(upload.pending).then((pending) => pending.abort()).catch(() => undefined);
      await repository.removeUpload(upload.workspace, upload.id);
      swept += 1;
    }
  }
  return swept;
}

const statusOf: Record<ErrorCode, number> = {
  invalid_input: 400, unauthenticated: 401, forbidden: 403, not_found: 404, conflict: 409, precondition_failed: 412, unsupported: 501,
  not_enabled: 503, not_configured: 503, unavailable: 503, rate_limited: 429, internal: 500,
};

/** A refusal as the protocol answers it: 413 for a file too large, 423 for a session another request writes to, the offset with 409. */
function refuse(reply: FastifyReply, error: unknown) {
  if (error instanceof CatalogError) return reply.code(409).send({ code: "conflict", message: error.message });
  if (!isWorkspaceError(error)) throw error;
  const body = error.toBody();
  const detail = typeof body.detail === "object" ? body.detail as { reason?: string; offset?: number } : undefined;
  if (typeof detail?.offset === "number") reply.header(UPLOAD_OFFSET, detail.offset);
  const status = detail?.reason === "too_large" ? 413 : detail?.reason === "locked" ? 423 : statusOf[error.code];
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

/** Lets what is left of a refused part go by unwritten, so that the answer reaches a client still sending. */
async function drain(body: unknown) {
  if (!body || typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function") return;
  try { for await (const _chunk of body as AsyncIterable<unknown>) { /* unwritten */ } } catch { /* the client went */ }
}

const headersOf = (reply: FastifyReply, session: UploadSession) => reply.header("Cache-Control", "no-store")
  .header(UPLOAD_OFFSET, session.offset).header(UPLOAD_LENGTH, session.size).header(UPLOAD_EXPIRES, new Date(session.expiresAt).toUTCString());

const startProperties = {
  name: { type: "string", minLength: 1, description: "The new file's name. Needed unless file is given.", examples: ["Survey.mp4"] },
  folder: { type: ["string", "null"], description: "The id of the folder or shared drive the new file goes into, as drive.file.list gives it. Left out, it goes at the top." },
  mediaType: { type: "string", description: "What the bytes are, as a media type.", examples: ["video/mp4"] },
  size: { type: "integer", minimum: 0, description: "The size of the whole file, in bytes." },
  sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "The SHA-256 of the whole file, as 64 hexadecimal digits. The bytes become the file only if theirs is this one." },
  file: { type: "string", description: "The id of an uploaded file whose bytes this upload replaces, instead of making a new file." },
  kind: { type: "string", description: "The new file's kind: upload, the default, or an editor's kind such as sheet, whose editor converts the bytes on first opening." },
  importName: { type: "string", description: "For an editor's kind: the name of the Office file the bytes are." },
} as const;

const sessionSchema = {
  type: "object", required: ["id", "url", "size", "offset", "partSize", "expiresAt", "finished", "fileId"],
  properties: {
    id: { type: "string", description: "The upload's id, of use to its caller only." },
    url: { type: "string", description: "The address of its parts: HEAD for the offset, PATCH a part with Upload-Offset, DELETE to give it up." },
    size: { type: "integer", description: "The whole file's size, in bytes." },
    offset: { type: "integer", description: "How many bytes the server kept: where the next part starts." },
    partSize: { type: "integer", description: "A part that is not the last is a multiple of this many bytes." },
    expiresAt: { type: "number", description: "When an unfinished upload is given up, in milliseconds since 1970." },
    finished: { type: "boolean", description: "Whether its bytes became the file's." },
    fileId: { type: "string", description: "The file it makes, or whose bytes it replaces." },
  },
} as const;

const uploadId = { type: "string", description: "The upload's id, as drive.upload.start gives it." };
const flowsLeftOut = { automation: "A flow has no bytes to send in parts: it makes a file whole, with Drive's and Office's steps." } as const;

/** What programs do with uploads: start one, ask where it stands, give it up. The parts themselves go over HTTP. */
export function uploadCapabilities(uploads: Uploads, repository: FilesRepository): Capability[] {
  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli"], leftOut: flowsLeftOut, execution: "inline", openWorld: false } as const;
  const start: CapabilityDefinition = {
    ...base, id: "drive.upload.start", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    // An upload that names a file replaces that file's bytes when it completes: an edit of it, beside the upload itself.
    acts: [{ act: "create", resource: "drive.upload", undo: "drive.upload.cancel" }, { act: "edit", resource: "drive.file", target: "file", when: "file" }],
    description: "Starts sending a file in parts, for a file too large for one request or a network that breaks. Give the size and the SHA-256 of the whole file, and either a name and folder for a new file or the id of an uploaded file whose bytes it replaces. Answers the upload: send each part with HTTP PATCH to its url, with the header Upload-Offset and the bytes as application/offset+octet-stream; each part but the last is a multiple of partSize bytes. Each answer says the offset kept; after a break, ask drive.upload.get or HEAD the url for it and go on from there. When the last byte arrives the whole is checked against the size and SHA-256, and becomes the file once. An unfinished upload expires after a week.",
    input: { type: "object", additionalProperties: false, required: ["size", "sha256"], properties: startProperties },
    output: sessionSchema,
  };
  const get: CapabilityDefinition = {
    ...base, id: "drive.upload.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.upload", target: "upload" }],
    description: "Says where an upload the caller started stands: how many bytes the server kept, which is where the next part starts, whether it is finished and which file it makes. Only its caller finds it.",
    input: { type: "object", additionalProperties: false, required: ["upload"], properties: { upload: uploadId } },
    output: sessionSchema,
  };
  const cancel: CapabilityDefinition = {
    ...base, id: "drive.upload.cancel", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: "drive.upload", target: "upload" }],
    description: "Gives up an upload the caller started: what was sent of it is removed and no file is made or changed. A finished upload's file stays. Answers the upload's id.",
    input: { type: "object", additionalProperties: false, required: ["upload"], properties: { upload: uploadId } },
    output: { type: "object", required: ["id", "cancelled"], properties: { id: { type: "string" }, cancelled: { type: "boolean" } } },
  };
  // A replayed start answers only the caller who started the upload.
  const owned = async (_input: unknown, context: ExecutionContext, output: unknown) => {
    const found = await repository.upload(context.workspace, (output as { id: string }).id);
    if (!found || found.owner !== context.actor.id) throw gone();
  };
  const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
  const availability = () => repository.readOnly ? readOnly : { state: "ready" as const };
  return [
    { definition: start, availability, authorizeResult: owned, run: (input, context) => uploads.start(callerOf(context), input as unknown as UploadStart) },
    { definition: get, availability, run: (input, context) => uploads.status(callerOf(context), String(input.upload)) },
    { definition: cancel, availability, authorizeResult: owned, run: (input, context) => uploads.cancel(callerOf(context), String(input.upload)) },
  ];
}

/** The page's and the apps' routes of the protocol, in Drive's scope of routes. */
export function uploadRoutesOf(scope: FastifyInstance, uploads: Uploads, allow: (scope: Scope, programs?: ProgramRoute) => preHandlerAsyncHookHandler, me: (request: FastifyRequest) => Caller) {
  const tags = ["files"];
  const params = { type: "object", properties: { id: { type: "string", pattern: UPLOAD_ID.source } }, required: ["id"] } as const;
  type WithId = { Params: { id: string } };
  scope.addContentTypeParser(PART_TYPE, (_request, payload, done) => done(null, payload));

  scope.post<{ Body: UploadStart & { preview?: string } }>(uploadRoutes.uploads, {
    preHandler: allow("write", { capability: "drive.upload.start", input: (request) => { const { folder, file } = request.body as { folder?: unknown; file?: unknown }; return { ...(typeof folder === "string" ? { folder } : {}), ...(typeof file === "string" ? { file } : {}) }; } }),
    schema: {
      summary: "Start sending a file in parts", tags,
      description: "As drive.upload.start, with the page's cover of the file in `preview`. Answers 201 with the upload and its address in Location.",
      body: { type: "object", additionalProperties: false, required: ["size", "sha256"], properties: { ...startProperties, preview: { type: "string" } } },
    },
  }, async (request, reply) => {
    try {
      const session = await uploads.start(me(request), request.body);
      return headersOf(reply.code(201).header("Location", session.url), session).send(session);
    } catch (error) { return refuse(reply, error); }
  });

  // Before GET, which would otherwise answer HEAD itself.
  scope.head<WithId>(uploadRoutes.upload(":id"), {
    preHandler: allow("read", { capability: "drive.upload.get", input: (request) => ({ upload: (request.params as { id: string }).id }) }),
    schema: { summary: "Where an upload stands, in Upload-Offset", tags, params },
  }, async (request, reply) => {
    try {
      return headersOf(reply.code(200), await uploads.status(me(request), request.params.id)).send();
    } catch (error) {
      if (!isWorkspaceError(error)) throw error;
      return reply.code(statusOf[error.code]).header("Cache-Control", "no-store").send();
    }
  });

  scope.get<WithId>(uploadRoutes.upload(":id"), {
    preHandler: allow("read", { capability: "drive.upload.get", input: (request) => ({ upload: (request.params as { id: string }).id }) }),
    schema: { summary: "Where an upload stands", description: "As drive.upload.get.", tags, params },
  }, async (request, reply) => {
    try {
      const session = await uploads.status(me(request), request.params.id);
      return headersOf(reply, session).send(session);
    } catch (error) { return refuse(reply, error); }
  });

  scope.patch<WithId & { Body: Readable | undefined }>(uploadRoutes.upload(":id"), {
    // A part continues the upload its caller was let start: the same act, asked again for each part.
    preHandler: allow("write", { capability: "drive.upload.start" }),
    schema: {
      summary: "Send a part of an upload", tags, params,
      description: `The bytes from the offset in ${UPLOAD_OFFSET}, as ${PART_TYPE} with their Content-Length. Answers 204 with the offset kept, or 200 with the file once the last byte arrived and the whole was verified. A part from another offset is refused with 409 and the offset kept; one sent while another request writes, with 423.`,
    },
  }, async (request, reply) => {
    const given = request.headers[UPLOAD_OFFSET.toLowerCase()];
    const length = request.headers["content-length"];
    try {
      if (typeof given !== "string" || !/^\d{1,15}$/.test(given)) throw invalid(`A part names where it starts in ${UPLOAD_OFFSET}.`);
      if (typeof length !== "string" || !/^\d{1,15}$/.test(length)) {
        return reply.code(411).send({ code: "invalid_input", message: "A part says its length in Content-Length." });
      }
      const type = request.headers["content-type"]?.split(";")[0].trim().toLowerCase();
      if (length !== "0" && type !== PART_TYPE && type !== "application/octet-stream") {
        await drain(request.body);
        return reply.code(415).send({ code: "invalid_input", message: `A part is sent as ${PART_TYPE}.` });
      }
      const body: AsyncIterable<Uint8Array> = request.body ?? (async function* () { /* no bytes */ })();
      const { session, file } = await uploads.append(me(request), request.params.id, Number(given), Number(length), body);
      headersOf(reply, session);
      return file ? reply.code(200).send(file) : reply.code(204).send();
    } catch (error) {
      await drain(request.body);
      return refuse(reply, error);
    }
  });

  scope.delete<WithId>(uploadRoutes.upload(":id"), {
    preHandler: allow("write", { capability: "drive.upload.cancel", input: (request) => ({ upload: (request.params as { id: string }).id }) }),
    schema: { summary: "Give an upload up", description: "As drive.upload.cancel: what was sent of it goes.", tags, params },
  }, async (request, reply) => {
    try {
      await uploads.cancel(me(request), request.params.id);
      return reply.code(204).header("Cache-Control", "no-store").send();
    } catch (error) { return refuse(reply, error); }
  });
}
