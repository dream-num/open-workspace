import { createHash, randomUUID } from "node:crypto";
import type { Action, FileCapabilities } from "@open-workspace/core/access";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ContentUse } from "@open-workspace/core/protection";
import { CatalogError, contentRevision, isTrashed, planCreate, planSave, planUpdate, type WorkspaceFile } from "@open-workspace/core/files";
import type { AttachmentMetadata, Caller, Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { newBlobKey } from "./blobs.ts";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FileApprovalService } from "./approvals.ts";
import { blobOf } from "./blobs.ts";
import { assertSharedDrivePlacementLimits, type SharedDriveLimits } from "./limits.ts";
import type { PutNewFile } from "./projects.ts";
import type { FilesRepository, OwnedFile } from "./repository.ts";
import { grantableOn, sendingOf, type CreateInTransaction } from "./sending.ts";
import { stageParts } from "./parts.ts";

/** Publishes what a change did, in its transaction (index.ts). */
export type Announce = (caller: Caller, type: string, data: Record<string, unknown>, subject: string, folder?: string | null) => Promise<void>;

/** Where an upload's bytes are kept, and the largest upload the caller's organization takes, in bytes (index.ts). */
export interface UploadBytes {
  blobs: BlobStorage;
  release(keys: string[]): Promise<void>;
  largest(caller: Caller): Promise<number>;
  /** Refuses an agent's content for a document whose agent changes need review (AGP-053). */
  heldForReview?(caller: Caller, id: string): Promise<void>;
  /** Enforces organization/group document creation policy outside any write transaction (DOCM-001). */
  checkCreation?(caller: Caller, kind: string): Promise<void>;
  /** Enforces pooled/user/shared-drive storage quotas on document writes and uploads (BP26). */
  checkQuota?(caller: Caller, target: { parentId?: string | null; fileId?: string }, deltaBytes: number, operation?: "write" | "upload"): Promise<void>;
  /** Reads the organization's shared-drive item and folder nesting depth limits (BP32). */
  readSharedDriveLimits?(workspace: string): Promise<Pick<SharedDriveLimits, "maxItems" | "maxDepth">>;
  /** Enforces file approval locks and resets active approvals on edits (BP55 Step 1). */
  approvals?: Pick<FileApprovalService, "assertUnlocked" | "lockSummary" | "onFileEditedInTransaction" | "syncAfterEditReset" | "onExternalEdit">;
  /** BP65 (W.4): inspects newly stored upload/export bytes for C2PA / GB 45438 AI provenance metadata. */
  onFileBytesStored?: (workspace: string, fileId: string, bytes: Uint8Array, mediaType: string | undefined, filename: string) => Promise<void>;
  /** The parts files own, by the rules of parts.ts (OD1). Absent for the documents handed out inside a transaction. */
  parts?: Pick<Documents, "parts" | "part" | "putPart" | "checkPart" | "partEntry" | "adoptPart" | "freedPart">;
}

/**
 * The files as other modules work on them: the same repository, the same rules, the same events and the same
 * access as the module's routes. A tool that works on a document for someone may do what they may do there.
 */
export function documentsOf(repository: FilesRepository, announce: Announce, access: FilesAccess, putNewFile: PutNewFile, uploads: UploadBytes): Documents {
  function entryOf(catalog: OwnedFile[], id: string) {
    const file = catalog.find((entry) => entry.id === id);
    if (!file) return undefined;
    const { owner, ownerName: _name, ...entry } = file;
    const sharedDriveId = driveIdOf(catalog, id);
    return {
      ...entry,
      accessOwner: sharedDriveId ?? owner,
      ...(owner ? { owner } : {}),
      ...(sharedDriveId ? { sharedDriveId } : {}),
      inTrash: isTrashed(catalog, file),
    };
  }
  async function effective(caller: Caller, id: string, capabilities: FileCapabilities, protectedFile: boolean) {
    if (protectedFile && !await access.reaches(caller, id, "collaborate")) return undefined;
    if (!capabilities.canEdit && !capabilities.canProtect) return capabilities;
    const locked = await uploads.approvals?.lockSummary(caller.workspace, id);
    return locked?.locked ? { ...capabilities, canEdit: false, canProtect: false } : capabilities;
  }
  async function find(caller: Caller, id: string) {
    if (!await access.may(caller, id, "read")) return undefined;
    const all = await repository.catalog(caller.workspace, [id]);
    const file = all.find((entry) => entry.id === id);
    if (!file || isTrashed(all, file)) return undefined;
    const { owner: _owner, ownerName: _name, ...entry } = file;
    // A protected file's name and place are its entry; its first lines are content, held back (EN2).
    if (await access.isProtected(caller.workspace, id)) {
      const { preview: _preview, ...bare } = entry;
      return { ...bare, protected: true };
    }
    return entry;
  }
  /** The actions that reach a file's content, and what each is for, for the protection's condition (EN2). */
  const contentUse = (action: Action): ContentUse | undefined => {
    if (action === "download" || action === "print") return "download";
    if (action === "export" || action === "duplicate" || action === "copy") return "export";
    if (["read", "comment", "edit", "read_history", "restore_version"].includes(action)) return "collaborate";
    return undefined;
  };
  async function permitsCover(workspace: string, id: string) {
    if (await access.isProtected(workspace, id)) return false;
    if (!repository.labelDefinitions || !repository.fileLabels) return true;
    const assigned = await repository.fileLabels(workspace, id);
    if (!assigned.length) return true;
    const ids = new Set(assigned.map(row => row.labelId));
    return !(await repository.labelDefinitions(workspace, false)).some(def =>
      ids.has(def.id) && (def.rules?.noDownload || (def.rules as { noPreview?: boolean } | undefined)?.noPreview));
  }
  const documents: Documents = {
    find,
    permitsCover,
    async attachmentMetadata(caller, ids) {
      const result = new Map<string, AttachmentMetadata>();
      if (!ids.length) return result;
      const requested = [...new Set(ids)];
      const catalog = await repository.catalog(caller.workspace, requested);
      const byId = new Map(catalog.map(file => [file.id, file]));
      // The same reach and inherited protections as a Drive listing, without personal marks or editor locks.
      const [reached, protectedIds] = await Promise.all([
        access.reach(caller, catalog).catch(error => {
          // An agent without a product grant may see the message but none of its attachment metadata.
          if (isWorkspaceError(error) && error.code === "forbidden") return undefined;
          throw error;
        }),
        access.protectedIds(caller.workspace, catalog),
      ]);
      for (const id of requested) {
        const file = byId.get(id);
        if (!file) { result.set(id, { id, state: "deleted" }); continue; }
        const capabilities = reached?.get(id)?.capabilities;
        const protectedFile = protectedIds.has(id) || file.protected;
        if (!capabilities?.canRead || (protectedFile && !await access.reaches(caller, id, "collaborate"))) {
          result.set(id, { id, state: "restricted" });
          continue;
        }
        if (isTrashed(catalog, file)) { result.set(id, { id, state: "trashed" }); continue; }
        result.set(id, {
          id, state: "ok", name: file.name, kind: file.kind, canShare: Boolean(capabilities.canShare),
          ...(file.mediaType && { mediaType: file.mediaType }), ...(file.size !== undefined && { size: file.size }),
          ...(!protectedFile && file.preview?.startsWith("data:image/") && { preview: file.preview }),
        });
      }
      return result;
    },
    async metadata(caller, id) {
      if (!await access.may(caller, id, "read")) return undefined;
      const view = await access.view(caller, id, true);
      if (!view) return undefined;
      return { id: view.id, kind: view.kind, name: view.name, mine: view.owner.me, ...(view.driveId ? { driveId: view.driveId } : {}), ...(view.starred ? { starred: true } : {}) };
    },
    read: async (caller, id) => {
      const file = await find(caller, id);
      if (!file) throw new CatalogError("The file is unavailable.");
      await access.guard(caller, id, "open");
      // A mounted file has no snapshot here: its content is its source's, read there at each opening (sources.ts).
      if (file.source) throw new CatalogError(`${file.name} is kept outside the workspace and only reads here.`);
      const stored = await repository.content(caller.workspace, id);
      // An Office file that was opened with an editor is kept as it came until that editor converts it.
      if (stored && stored.kind !== "snapshot") throw new CatalogError(`${file.name} has not been converted yet. Open it in its editor once.`);
      return { snapshot: stored ? JSON.parse(stored.body ?? "null") ?? undefined : undefined, revision: contentRevision(file) };
    },
    create: async (caller, file, content, initialize, derived) => {
      await uploads.checkCreation?.(caller, file.kind);
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      // A file made from another file's content (`derived`, as a translated copy is) names that file's parts: it takes
      // copies of them, as a copy does (OD2), or its pictures would be missing. Drive never reads content, so it takes them all.
      const sourceParts = derived && content && uploads.parts ? await repository.parts(caller.workspace, derived.source) : [];
      const snapshotBytes = (content ? Buffer.byteLength(JSON.stringify(content.snapshot), "utf8") : 0) + sourceParts.reduce((sum, part) => sum + part.size, 0);
      if (snapshotBytes > 0) await uploads.checkQuota?.(caller, { parentId: file.parentId }, snapshotBytes, "write");
      const driveLimits = file.parentId && uploads.readSharedDriveLimits ? await uploads.readSharedDriveLimits(caller.workspace) : undefined;
      const staged = sourceParts.length
        ? await stageParts({ blobs: uploads.blobs, workspace: caller.workspace, source: sourceParts, sourceId: derived!.source, target: file.id, by: caller.user })
        : undefined;
      let took = false;
      let named = false;
      try { const made = await repository.atomically(async (store) => {
        const { workspace } = caller;
        const now = Date.now();
        if (derived) {
          await access.checkMove(store, caller, derived.source, file.parentId, ["duplicate"]);
          const previous = await derived.previous();
          if (previous) {
            await access.checkMove(store, caller, previous, null, ["read"]);
            const catalog = await store.catalog(workspace, [previous]);
            const existing = catalog.find(entry => entry.id === previous);
            if (!existing || isTrashed(catalog, existing)) throw new WorkspaceError("not_found", "The previous copy is unavailable.");
            const { owner: _owner, ownerName: _name, ...entry } = existing;
            return entry;
          }
        }
        // A personal root has no parent chain. A shared drive placement
        // check still needs the entire subtree to enforce its limits.
        const catalog = file.parentId === null ? [] : await store.catalog(workspace, driveLimits ? undefined : [file.parentId]);
        if (driveLimits) {
          assertSharedDrivePlacementLimits(catalog, file.parentId, { items: 1, folderDepth: file.kind === "folder" ? 1 : 0 }, driveLimits);
        }
        const made = planCreate(catalog, file, now);
        const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
        await putNewFile(store, caller, entry);
        if (content) await store.putContent(workspace, entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
        if (staged) {
          await staged.commit(store);
          took = true;
        }
        // Drive's own callers are handed the transaction's store as well (sending.ts).
        await (initialize as ((entry: WorkspaceFile, store: FilesRepository) => Promise<void>) | undefined)?.(entry, store);
        await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
        return entry;
      });
      // Named once the transaction that writes their rows has committed.
      named = took;
      return made; } finally {
        // The copies' bytes go unless the new file's rows name them: a change that failed, or a copy made before.
        if (staged && !named) await uploads.release(staged.keys);
      }
    },
    // An upload a module makes, as an export, is an upload like a person's: added, then holding its bytes.
    upload: async (caller, source, file, bytes, publication) => {
      const id = randomUUID();
      await uploads.checkCreation?.(caller, "upload");
      await access.check(caller, source, "export");
      await access.guard(caller, source, "export");
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      const largest = await uploads.largest(caller);
      if (bytes.byteLength > largest) throw new WorkspaceError("invalid_input", `The file is larger than ${Math.floor(largest / 1048576)} MB, the largest this workspace takes.`);
      await uploads.checkQuota?.(caller, { parentId: file.parentId }, bytes.byteLength, "upload");
      const driveLimits = file.parentId && uploads.readSharedDriveLimits ? await uploads.readSharedDriveLimits(caller.workspace) : undefined;
      const key = newBlobKey(id);
      const pending = await uploads.blobs.begin(key);
      let committed = false;
      try {
        await pending.write([bytes], { final: true });
        const facts = await pending.commit({ size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
        committed = true;
        const result = await repository.atomically(async (store) => {
          const { workspace } = caller;
          await access.checkMove(store, caller, source, file.parentId, ["export"]);
          const catalog = await store.catalog(workspace);
          const previous = await publication.previous();
          if (previous) {
            await access.checkMove(store, caller, previous, null, ["read"]);
            const existing = catalog.find((entry) => entry.id === previous);
            if (!existing || isTrashed(catalog, existing)) throw new WorkspaceError("not_found", "The previous export is unavailable.");
            const { owner: _owner, ownerName: _name, ...entry } = existing;
            return entry;
          }
          if (driveLimits) {
            assertSharedDrivePlacementLimits(catalog, file.parentId, { items: 1, folderDepth: 0 }, driveLimits);
          }
          const entry = planCreate(catalog, { ...file, id, kind: "upload", size: bytes.byteLength }, Date.now());
          await putNewFile(store, caller, entry);
          await store.putContent(workspace, entry.id, { kind: "bytes", mediaType: file.mediaType, blob: key, ...facts });
          await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
          await publication.created(entry);
          return entry;
        });
        if (result.id !== id) await uploads.release([key]);
        else await uploads.onFileBytesStored?.(caller.workspace, result.id, bytes, file.mediaType, result.name).catch(() => undefined);
        return result;
      } catch (error) {
        if (committed) await uploads.release([key]);
        else await pending.abort().catch(() => undefined);
        throw error;
      }
    },
    putUpload: async (caller, file, bytes, options) => {
      const id = randomUUID();
      await uploads.checkCreation?.(caller, "upload");
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      const orgLargest = await uploads.largest(caller);
      const limit = options?.maxBytes !== undefined ? Math.min(orgLargest, options.maxBytes) : orgLargest;
      if (bytes.byteLength > limit) {
        throw new WorkspaceError("invalid_input", `The file exceeds the maximum allowed upload size of ${Math.max(1, Math.floor(limit / 1048576))} MB.`);
      }
      await uploads.checkQuota?.(caller, { parentId: file.parentId }, bytes.byteLength, "upload");
      const driveLimits = file.parentId && uploads.readSharedDriveLimits ? await uploads.readSharedDriveLimits(caller.workspace) : undefined;
      const key = newBlobKey(id);
      const pending = await uploads.blobs.begin(key);
      let committed = false;
      try {
        await pending.write([bytes], { final: true });
        const facts = await pending.commit({ size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
        committed = true;
        const created = await repository.atomically(async (store) => {
          const { workspace } = caller;
          const catalog = await store.catalog(workspace);
          if (driveLimits) {
            assertSharedDrivePlacementLimits(catalog, file.parentId, { items: 1, folderDepth: 0 }, driveLimits);
          }
          const entry = planCreate(catalog, { ...file, id, kind: "upload", size: bytes.byteLength }, Date.now());
          await putNewFile(store, caller, entry);
          await store.putContent(workspace, entry.id, { kind: "bytes", mediaType: file.mediaType, blob: key, ...facts });
          await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
          await options?.onCreated?.(entry);
          return entry;
        });
        await uploads.onFileBytesStored?.(caller.workspace, created.id, bytes, file.mediaType, created.name).catch(() => undefined);
        return created;
      } catch (error) {
        if (committed) await uploads.release([key]);
        else await pending.abort().catch(() => undefined);
        throw error;
      }
    },
    async allowed(caller, id, action) {
      if (!await access.may(caller, id, action)) return false;
      const use = contentUse(action);
      return !use || access.reaches(caller, id, use, use === "export" && action !== "copy");
    },
    // What may be done with a protected file's content needs an approved browser: without one there is nothing to do
    // in it, and an editor open without one is put out (EN2, ENT-025). A locked file opens read-only in editors (BP55).
    capabilities: async (caller, id) => {
      const view = await access.view(caller, id);
      if (!view) return undefined;
      return effective(caller, id, view.capabilities, Boolean(view.protected));
    },
    lockState: async (workspace, id) => uploads.approvals?.lockSummary(workspace, id),
    onExternalEdit: async (caller, id, collabRevision, contentHash) => {
      await uploads.approvals?.onExternalEdit(caller, id, collabRevision, contentHash);
    },
    protect: (caller, id, use) => access.guard(caller, id, use),
    // Named bytes a file owns beside its content (OD1): the same rules as the page's routes and the capabilities.
    ...uploads.parts,
    async coverSource(workspace, id) {
      const catalog = await repository.catalog(workspace, [id]);
      const file = catalog.find((entry) => entry.id === id);
      if (!file) return undefined;
      const inTrash = isTrashed(catalog, file);
      const isProtected = Boolean(file.protected) || !await permitsCover(workspace, id);
      const revision = contentRevision(file);
      if (inTrash || isProtected || file.source) {
        return { id: file.id, kind: file.kind, name: file.name, revision, protected: isProtected, inTrash };
      }
      const stored = await repository.content(workspace, id);
      if (stored?.kind === "snapshot") {
        let snapshot: unknown;
        try { snapshot = stored.body ? JSON.parse(stored.body) ?? undefined : undefined; } catch { snapshot = undefined; }
        return { id: file.id, kind: file.kind, name: file.name, revision, protected: false, inTrash: false, ...(snapshot !== undefined ? { snapshot } : {}) };
      }
      if (stored?.kind === "bytes") {
        const blobKey = blobOf(id, stored);
        const mediaType = stored.mediaType ?? file.mediaType;
        return { id: file.id, kind: file.kind, name: file.name, revision, protected: false, inTrash: false, ...(blobKey ? { blobKey } : {}), ...(mediaType ? { mediaType } : {}) };
      }
      return { id: file.id, kind: file.kind, name: file.name, revision, protected: false, inTrash: false, ...(file.mediaType ? { mediaType: file.mediaType } : {}) };
    },
    async entry(workspace, id) {
      return entryOf(await repository.catalog(workspace, [id]), id);
    },
    async inspectAccess(caller, id) {
      const catalog = await repository.catalog(caller.workspace, [id]);
      const entry = entryOf(catalog, id);
      if (!entry || entry.inTrash) return undefined;
      const inherited = (await access.reach(caller, catalog)).get(id)?.capabilities;
      if (!inherited?.canEdit) return { entry, inherited, canEdit: false };
      const protectedFile = (await access.protectedIds(caller.workspace, catalog)).has(id);
      const draft = await effective(caller, id, inherited, protectedFile);
      return { entry, inherited, canEdit: Boolean(draft?.canEdit) };
    },
    async children(workspace, parentId) {
      const catalog = await repository.catalog(workspace);
      return catalog
        .filter((entry) => entry.parentId === parentId && !isTrashed(catalog, entry))
        .map((file) => {
          const { owner, ownerName: _name, ...entry } = file;
          const sharedDriveId = driveIdOf(catalog, file.id);
          return {
            ...entry,
            ...(owner ? { owner } : {}),
            ...(sharedDriveId ? { sharedDriveId } : {}),
          };
        });
    },
    async trash(caller, id) {
      await access.check(caller, id, "trash");
      await repository.atomically(async (store) => {
        const catalog = await store.catalog(caller.workspace);
        const target = catalog.find((entry) => entry.id === id);
        if (!target || target.trashedAt !== undefined) return;
        const ts = Date.now();
        const updated = planUpdate(catalog, id, { trashedAt: ts }, ts);
        await store.put(caller.workspace, target.owner, updated);
        await announce(caller, "files.file.changed", { id: updated.id, kind: updated.kind, fields: ["trashedAt"] }, updated.id, updated.parentId);
      });
    },
    async rename(caller, id, name) {
      const trimmed = name.trim();
      if (!trimmed) return undefined;
      await access.check(caller, id, "edit");
      return repository.atomically(async (store) => {
        const catalog = await store.catalog(caller.workspace);
        const target = catalog.find((entry) => entry.id === id);
        if (!target || target.trashedAt !== undefined) return undefined;
        if (target.name === trimmed) {
          const { owner: _owner, ownerName: _ownerName, ...entry } = target;
          return entry;
        }
        const ts = Date.now();
        const updated = planUpdate(catalog, id, { name: trimmed }, ts);
        await store.put(caller.workspace, target.owner, updated);
        await announce(caller, "files.file.changed", { id: updated.id, kind: updated.kind, fields: ["name"] }, updated.id, updated.parentId);
        return updated;
      });
    },
    async bytes(caller, id) {
      const file = await find(caller, id);
      if (!file || file.kind !== "upload" || !await access.may(caller, id, "export")) return undefined;
      await access.guard(caller, id, "export");
      const content = await repository.content(caller.workspace, id);
      const key = blobOf(id, content);
      return key && content ? { key, size: content.size ?? file.size, sha256: content.sha256, type: content.mediaType ?? file.mediaType ?? "application/octet-stream" } : undefined;
    },
    mirror: async (by, id, content, collabRevision, opts) => {
      const serialized = JSON.stringify(content.snapshot);
      const hash = createHash("sha256").update(serialized).digest("hex");
      const size = Buffer.byteLength(serialized, "utf8");
      const skipVersionTracking = Boolean(opts?.skipVersionTracking);
      const mirrored = await repository.atomically(async (store) => {
        const { workspace } = by;
        const file = (await store.catalog(workspace, [id])).find((entry) => entry.id === id);
        // Nothing is kept here for a mounted file, whoever asks: its content is its source's.
        if (!file || file.source) return undefined;
        // Never allow a stale or untracked mirror to overwrite a locked file's content.
        const lock = await uploads.approvals?.lockSummary(workspace, id, store);
        if (lock?.locked && !skipVersionTracking) {
          const collabTag = collabRevision !== undefined ? `collab:${collabRevision}` : undefined;
          const alreadyTracked = collabTag
            ? (await store.fileVersions(workspace, id)).some((v) => v.note === collabTag || Boolean(v.note?.startsWith(`${collabTag} ·`)))
            : false;
          if (!alreadyTracked) return undefined;
        }
        const now = Date.now();
        const { owner, ownerName: _name, ...entry } = file;
        const updated = { ...entry, preview: content.preview || entry.preview, savedAt: now, modifiedAt: now };
        await store.put(workspace, owner, updated);
        await store.putContent(workspace, id, { kind: "snapshot", body: serialized });
        await announce(by, "files.file.saved", { id, kind: entry.kind, revision: now }, id, entry.parentId);
        const reset = skipVersionTracking
          ? undefined
          : await uploads.approvals?.onFileEditedInTransaction(store, by, updated, { contentHash: hash, size, collabRevision, now });
        return { file: updated, reset };
      });
      if (mirrored?.reset && (mirrored.reset.resetRequestsToWithdraw.length || mirrored.reset.resetApprovalIds.length)) {
        await uploads.approvals?.syncAfterEditReset(by, mirrored.file, mirrored.reset.resetRequestsToWithdraw, mirrored.reset.resetApprovalIds);
      }
    },
    keepPreview: (by, id, preview, revision) => repository.atomically(async (store) => {
      const file = (await store.catalog(by.workspace, [id])).find((entry) => entry.id === id);
      if (!file || file.source || contentRevision(file) !== revision) return false;
      const { owner, ownerName: _name, ...entry } = file;
      await store.put(by.workspace, owner, { ...entry, preview });
      await announce(by, "files.file.changed", { id, kind: entry.kind, fields: ["preview"] }, id);
      return true;
    }),
    save: async (caller, id, content, base, onSaved) => {
      await access.check(caller, id, "edit");
      await uploads.approvals?.assertUnlocked(caller.workspace, id);
      await uploads.heldForReview?.(caller, id);
      await access.partsPassed(caller, id, "replace");
      const serialized = JSON.stringify(content.snapshot);
      const hash = createHash("sha256").update(serialized).digest("hex");
      const nextBytes = Buffer.byteLength(serialized, "utf8");
      const existing = await repository.content(caller.workspace, id);
      const oldBytes = existing?.kind === "bytes" ? (existing.size ?? 0) : Buffer.byteLength(existing?.body ?? "", "utf8");
      const deltaBytes = Math.max(0, nextBytes - oldBytes);
      if (deltaBytes > 0) await uploads.checkQuota?.(caller, { fileId: id }, deltaBytes, "write");
      const saved = await repository.atomically(async (store) => {
        const { workspace, user } = caller;
        await uploads.approvals?.assertUnlocked(workspace, id, store);
        const planned = planSave(await store.catalog(workspace, [id]), id, content.preview, Date.now(), base);
        // Bytes that waited here for an editor have become the content just saved, so the file waits for none any more.
        const entry = existing?.kind === "bytes" ? { ...planned, importName: undefined } : planned;
        await store.put(workspace, user, entry);
        await store.putContent(workspace, id, { kind: "snapshot", body: serialized });
        await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id, entry.parentId);
        const reset = await uploads.approvals?.onFileEditedInTransaction(store, caller, entry, { contentHash: hash, size: nextBytes, now: entry.savedAt });
        await onSaved?.(entry);
        return { entry, reset };
      });
      if (saved.reset && (saved.reset.resetRequestsToWithdraw.length || saved.reset.resetApprovalIds.length)) {
        await uploads.approvals?.syncAfterEditReset(caller, saved.entry, saved.reset.resetRequestsToWithdraw, saved.reset.resetApprovalIds);
      }
      return saved.entry;
    },
  };
  // Upload folders and the records of sending (OD3, sending.ts), made with the same create as any file.
  const sending = sendingOf({ repository, announce, find, whose: (caller, id) => documents.metadata!(caller, id), create: documents.create as unknown as CreateInTransaction });
  return { ...documents, uploadFolder: sending.uploadFolder, findUploadFolder: sending.findUploadFolder, prepareSent: sending.prepareSent, sent: sending.sent, grantable: (caller, id, user) => grantableOn(access, caller, id, undefined, user) };
}
