import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { routes } from "@open-workspace/core/api";
import { UPLOAD_RANGE, type FileView, type UploadSession } from "@open-workspace/core/files";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Caller } from "@open-workspace/server-core/documents";
import type { BlobFacts, BlobStorage, PendingBlob } from "@open-workspace/server-core/storage";
import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { newBlobKey, UPLOAD_LIFETIME } from "./blobs.ts";
import type { FilesRepository, OwnedFile, StoredUpload } from "./repository.ts";

/*
 * Resumable uploads (K4): a file's bytes in parts, as Google Drive's uploader sends them and Google's resumable
 * protocol answers them. A session is begun with the file's size; each part names its range and is answered with how
 * much is kept, so one broken off goes on from there, from the same page or another request on another machine.
 * The bytes go to the store of bytes as a pending object under a key of their own, and become the file's content
 * when the last part arrives, verified, in the transaction that names them (DRV-09). Every part asks again whether
 * the caller may edit the file. A session lasts a week, as Google's do; the sweep removes what one given up left.
 */

/**
 * The parts' size: 8 MiB unless the deployment says otherwise, as Google Cloud Storage recommends for resumable uploads
 * ("at least 8 MiB"), and a whole number of the store's own parts, so that every part but the last is kept whole.
 */
export function chunkSizeFor(megabytes: number, granularity: number) {
  const wanted = Math.max(1, megabytes) * 1024 * 1024;
  return Math.ceil(wanted / granularity) * granularity;
}

const ID = "^[A-Za-z0-9_-]{1,80}$";
const params = { type: "object", properties: { id: { type: "string", pattern: ID }, upload: { type: "string", pattern: ID } }, required: ["id", "upload"] } as const;
type WithUpload = { Params: { id: string; upload: string } };

/** `bytes <first>-<last>/<size>`, or an asterisk for the range of a part with no bytes: the last of an empty file. */
function rangeOf(header: string | undefined) {
  const found = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(header?.trim() ?? "");
  if (!found) return undefined;
  const size = Number(found[3]);
  return found[1] === undefined ? { start: size, end: size - 1, size } : { start: Number(found[1]), end: Number(found[2]), size };
}

/** Passes on the bytes of a part, and refuses one that brings more than its range said. */
async function* exactly(source: AsyncIterable<Uint8Array>, length: number) {
  let seen = 0;
  for await (const chunk of source) {
    seen += chunk.length;
    if (seen > length) throw new WorkspaceError("invalid_input", `The part brought more than the ${length} bytes its range names.`);
    yield chunk;
  }
}

export interface UploadDependencies {
  repository: FilesRepository;
  blobs: BlobStorage;
  allow(scope: "read" | "write"): preHandlerAsyncHookHandler;
  me(request: FastifyRequest): Caller;
  /** The file, if the caller may do `action` to it; a refusal otherwise. */
  allowed(caller: Caller, id: string, action: "edit"): Promise<OwnedFile & { driveId?: string }>;
  /** The largest file the caller may upload, in megabytes. */
  limit(caller: Caller): Promise<number>;
  /** The size of the parts, in megabytes. */
  chunk(caller: Caller): Promise<number>;
  /** Makes committed bytes the file's content, with `more` in the same transaction. */
  name(caller: Caller, id: string, key: string, facts: BlobFacts, was: { kind: string }, more: (store: FilesRepository) => Promise<void>): Promise<void>;
  view(caller: Caller, id: string): Promise<FileView | undefined>;
}

export function serveUploads(scope: FastifyInstance, deps: UploadDependencies) {
  const { repository, blobs } = deps;
  const tags = ["files"];
  /**
   * The pending objects this process is writing, so that the SHA-256 counted as the bytes arrive carries on from one
   * part to the next. Another process, or this one after a restart, picks an upload up from the store instead.
   */
  const open = new Map<string, PendingBlob>();
  /** The uploads a part is arriving for in this process: a second part at once would write over the first. */
  const busy = new Set<string>();
  const forget = (id: string) => { open.delete(id); };
  const remember = (id: string, pending: PendingBlob) => {
    open.delete(id);
    open.set(id, pending);
    // The oldest go first; they are picked up from the store when their part comes.
    for (const key of open.keys()) { if (open.size <= 1000) break; open.delete(key); }
  };

  const viewOf = async (caller: Caller, upload: StoredUpload, offset = upload.offset): Promise<UploadSession> => ({
    id: upload.id, fileId: upload.fileId, size: upload.size, offset,
    chunkSize: chunkSizeFor(await deps.chunk(caller), blobs.granularity), expiresAt: upload.expiresAt,
  });
  /** The caller's own upload of this file, still able to go on, or a refusal that says why not. */
  async function sessionOf(caller: Caller, id: string, upload: string) {
    const found = await repository.upload(caller.workspace, upload);
    if (!found || found.fileId !== id || found.user !== caller.user) throw new WorkspaceError("not_found", "There is no such upload.");
    if (found.expiresAt < Date.now()) throw new WorkspaceError("not_found", "The upload has expired. Upload the file again.");
    return found;
  }
  /** The pending object of an upload, as the store has it now: what is kept is what the store says. */
  async function pendingOf(caller: Caller, upload: StoredUpload) {
    const known = open.get(upload.id);
    if (known && known.state.offset === upload.offset) return known;
    forget(upload.id);
    try {
      return await blobs.resume(upload.state);
    } catch (error) {
      // Its bytes are gone, abandoned by a sweep: the session can no longer go on.
      if (error instanceof WorkspaceError && error.code === "not_found") await repository.removeUpload(caller.workspace, upload.id);
      throw error;
    }
  }

  scope.post<{ Params: { id: string }; Body: { size: number; sha256?: string } }>(routes.fileUploads(":id"), {
    preHandler: deps.allow("write"),
    schema: {
      summary: "Begin a resumable upload of a file's bytes",
      description: "Answers an upload session. Send the file in parts of `chunkSize` bytes to the session with PUT, each with `Content-Range: bytes <first>-<last>/<size>` from the session's `offset`. A `sha256` given here is checked once the last part arrives.",
      tags, params: { type: "object", properties: { id: { type: "string", pattern: ID } }, required: ["id"] },
      body: { type: "object", required: ["size"], additionalProperties: false, properties: { size: { type: "integer", minimum: 0 }, sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } } },
    },
  }, async (request, reply) => {
    const caller = deps.me(request);
    const { id } = request.params;
    await deps.allowed(caller, id, "edit");
    const megabytes = await deps.limit(caller);
    if (request.body.size > megabytes * 1024 * 1024) {
      return reply.code(413).send({ message: `The file is larger than ${megabytes} MB, the largest this workspace takes.` });
    }
    const pending = await blobs.begin(newBlobKey(id));
    const now = Date.now();
    const upload: StoredUpload = {
      id: randomUUID(), fileId: id, user: caller.user, size: request.body.size, offset: 0,
      ...(request.body.sha256 ? { sha256: request.body.sha256.toLowerCase() } : {}), state: pending.state, createdAt: now, expiresAt: now + UPLOAD_LIFETIME,
    };
    await repository.putUpload(caller.workspace, upload);
    remember(upload.id, pending);
    return reply.code(201).send(await viewOf(caller, upload));
  });

  scope.get<WithUpload>(routes.fileUpload(":id", ":upload"), {
    preHandler: deps.allow("write"),
    schema: { summary: "Where a resumable upload goes on from", description: "The session, with the offset the next part starts at.", tags, params },
  }, async (request, reply) => {
    const caller = deps.me(request);
    const upload = await sessionOf(caller, request.params.id, request.params.upload);
    const pending = await pendingOf(caller, upload);
    return reply.header("Cache-Control", "no-store").send(await viewOf(caller, upload, pending.state.offset));
  });

  scope.put<WithUpload & { Body: Readable }>(routes.fileUpload(":id", ":upload"), {
    preHandler: deps.allow("write"),
    schema: {
      summary: "Send the next part of a resumable upload",
      description: "The body is the part, as application/octet-stream, and `Content-Range` names it. Answers the session with the offset the next part starts at; a part that does not start there is refused with 409 and the session. The last part answers the session with the file.",
      tags, params,
    },
  }, async (request, reply) => {
    const caller = deps.me(request);
    const { id, upload: uploadId } = request.params;
    const range = rangeOf(request.headers[UPLOAD_RANGE.toLowerCase()] as string | undefined);
    if (!range || range.end < range.start - 1) throw new WorkspaceError("invalid_input", "A part names its bytes with Content-Range: bytes <first>-<last>/<size>.");
    const upload = await sessionOf(caller, id, uploadId);
    if (range.size !== upload.size) throw new WorkspaceError("invalid_input", `The upload is of ${upload.size} bytes, not ${range.size}.`);
    if (range.end >= upload.size) throw new WorkspaceError("invalid_input", `A part ends at byte ${upload.size - 1} at the latest.`);
    // Every part asks again: someone whose access was taken away sends nothing more.
    const file = await deps.allowed(caller, id, "edit");
    if (busy.has(uploadId)) return reply.code(409).send({ code: "conflict", message: "Another part of this upload is arriving. Ask where it goes on from, then send the next.", ...await viewOf(caller, upload) });
    busy.add(uploadId);
    try {
      const pending = await pendingOf(caller, upload);
      const from = pending.state.offset;
      if (range.start !== from) {
        return reply.code(409).send({ code: "conflict", message: `The upload goes on from byte ${from}.`, ...await viewOf(caller, upload, from) });
      }
      const final = range.end + 1 === upload.size;
      try {
        await pending.write(exactly(request.body, range.end - range.start + 1), { final });
      } finally {
        // What the store kept is recorded however the part ended, so that the next request starts from there.
        if (!await repository.advanceUpload(caller.workspace, uploadId, upload.offset, pending.state.offset, pending.state)) {
          forget(uploadId);
        } else remember(uploadId, pending);
      }
      if (!final || pending.state.offset < upload.size) return reply.send(await viewOf(caller, upload, pending.state.offset));

      // The last part: the bytes are verified, then become the file's content, and the session ends with that change.
      forget(uploadId);
      const facts = await pending.commit({ size: upload.size, ...(upload.sha256 ? { sha256: upload.sha256 } : {}) })
        .catch(async (error: unknown) => { await repository.removeUpload(caller.workspace, uploadId); throw error; });
      try {
        await deps.name(caller, id, upload.state.key, facts, { kind: file.kind }, (store) => store.removeUpload(caller.workspace, uploadId));
      } catch (error) {
        await blobs.remove(upload.state.key).catch(() => undefined);
        await repository.removeUpload(caller.workspace, uploadId);
        throw error;
      }
      return reply.send({ ...await viewOf(caller, upload, upload.size), file: await deps.view(caller, id) });
    } finally {
      busy.delete(uploadId);
    }
  });

  scope.delete<WithUpload>(routes.fileUpload(":id", ":upload"), {
    preHandler: deps.allow("write"),
    schema: { summary: "Give a resumable upload up", description: "What was sent of it goes; the file keeps what it had.", tags, params },
  }, async (request, reply) => {
    const caller = deps.me(request);
    const upload = await sessionOf(caller, request.params.id, request.params.upload).catch((error: unknown) => {
      if (error instanceof WorkspaceError && error.code === "not_found") return undefined;
      throw error;
    });
    if (upload) {
      forget(upload.id);
      await (await blobs.resume(upload.state).catch(() => undefined))?.abort();
      await repository.removeUpload(caller.workspace, upload.id);
    }
    return reply.code(204).send();
  });

  /** Gives up the uploads that can no longer go on, with what they left in the store. */
  return async function expire(now: number) {
    for (const upload of await repository.expiredUploads(now)) {
      forget(upload.id);
      await (await blobs.resume(upload.state).catch(() => undefined))?.abort().catch(() => undefined);
      await repository.removeUpload(upload.workspace, upload.id);
    }
  };
}
