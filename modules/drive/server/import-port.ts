import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision, isTrashed, planCreate } from "@open-workspace/core/files";
import type { Caller } from "@open-workspace/server-core/documents";
import { extensionOf, officeKindForExtension } from "@open-workspace/server-core/export-import/classify";
import type { DriveImportPort } from "@open-workspace/server-core/export-import/ports";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { FilesAccess } from "./access.ts";
import { newBlobKey } from "./blobs.ts";
import type { Announce } from "./documents.ts";
import { assertSharedDrivePlacementLimits, type SharedDriveLimits } from "./limits.ts";
import type { PutNewFile } from "./projects.ts";
import type { FilesRepository } from "./repository.ts";
import type { DriveQuotaCheck } from "./storage-quota.ts";

/*
 * Cross-module Drive importer port (`DRIVE_IMPORT_PORT`) for BP53 file-based export importers.
 *
 * Guarantees:
 * - Preserves full nested folder hierarchies idempotently (reusing existing non-trashed sibling folders).
 * - Enforces BP26 `STORAGE_QUOTA_PORT` (`checkQuota`) strictly BEFORE writing blobs or entering `atomically(...)`.
 * - Enforces organization file-creation policy, upload size limit, and shared-drive placement limits.
 * - Registers Office files (`.docx`/`.xlsx`/`.pptx`) with `kind` + `importName` so Univer's native editors
 *   convert them cleanly on open, matching Drive's standard upload-and-convert flow.
 * - Deduplicates exact `(parentId, name/importName, sha256)` files owned by `targetUserId`.
 */

export interface DriveImportPortDeps {
  repository: FilesRepository;
  putNewFile: PutNewFile;
  access: FilesAccess;
  blobs: BlobStorage;
  announce: Announce;
  largest(caller: Caller): Promise<number>;
  release(keys: string[]): Promise<void>;
  checkCreation?(caller: Caller, kind: string): Promise<void>;
  checkQuota?: DriveQuotaCheck;
  readSharedDriveLimits?(workspace: string): Promise<Pick<SharedDriveLimits, "maxItems" | "maxDepth">>;
}

function targetCallerFor(workspace: string, targetUserId: string, actorContext: ExecutionContext): Caller {
  const isSelf = actorContext.actor.id === targetUserId;
  const context: ExecutionContext = {
    ...actorContext,
    workspace,
    ...(isSelf
      ? { actor: actorContext.actor }
      : {
        role: "member",
        scopes: actorContext.scopes.filter((scope) => scope !== "admin"),
        actor: { id: targetUserId, name: targetUserId, kind: "person" },
      }),
  };
  return { workspace, user: targetUserId, context };
}

function cleanSegmentName(segment: string): string {
  return segment.replaceAll(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200) || "Untitled";
}

export function createDriveImportPort(deps: DriveImportPortDeps): DriveImportPort {
  const { repository, putNewFile, access, blobs, announce, largest, release } = deps;

  return {
    async resolveDestinationFolder(workspace, targetUserId, folderId) {
      const catalog = await repository.catalog(workspace);
      const found = catalog.find((entry) => entry.id === folderId);
      if (!found || isTrashed(catalog, found) || (found.kind !== "folder" && found.kind !== "project")) {
        return undefined;
      }
      const caller: Caller = { workspace, user: targetUserId };
      if (!await access.may(caller, folderId, "create_child")) return undefined;
      return { id: found.id, name: found.name };
    },

    async ensureFolderPath(workspace, targetUserId, rootFolderId, segments, actorContext) {
      const caller = targetCallerFor(workspace, targetUserId, actorContext);
      let currentParent = rootFolderId;

      for (const rawSegment of segments) {
        const name = cleanSegmentName(rawSegment);
        const catalog = await repository.catalog(workspace);
        const existing = catalog.find((entry) =>
          entry.kind === "folder"
          && entry.parentId === currentParent
          && entry.owner === targetUserId
          && !isTrashed(catalog, entry)
          && entry.name === name,
        );
        if (existing) {
          currentParent = existing.id;
          continue;
        }

        await deps.checkCreation?.(caller, "folder");
        if (currentParent) await access.check(caller, currentParent, "create_child");
        const limits = currentParent && deps.readSharedDriveLimits
          ? await deps.readSharedDriveLimits(workspace)
          : undefined;

        const folderId = randomUUID();
        const created = await repository.atomically(async (store) => {
          const fresh = await store.catalog(workspace);
          const raceExisting = fresh.find((entry) =>
            entry.kind === "folder"
            && entry.parentId === currentParent
            && entry.owner === targetUserId
            && !isTrashed(fresh, entry)
            && entry.name === name,
          );
          if (raceExisting) return raceExisting;
          if (limits && currentParent) {
            assertSharedDrivePlacementLimits(fresh, currentParent, { items: 1, folderDepth: 1 }, limits);
          }
          const planned = planCreate(fresh, { id: folderId, kind: "folder", name, parentId: currentParent }, Date.now());
          await putNewFile(store, caller, planned);
          await announce(caller, "files.file.created", {
            id: planned.id, kind: planned.kind, name: planned.name, parentId: planned.parentId,
          }, planned.id);
          return planned;
        });
        currentParent = created.id;
      }

      return currentParent;
    },

    async importFile(workspace, targetUserId, input, actorContext) {
      const caller = targetCallerFor(workspace, targetUserId, actorContext);
      const originalName = cleanSegmentName(input.name);
      const ext = extensionOf(originalName);
      const officeKind = input.convertOffice ? officeKindForExtension(ext) : undefined;
      const kind = officeKind ?? "upload";
      const displayName = officeKind ? (originalName.replace(/\.[^.]+$/, "") || originalName) : originalName;
      const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");

      // Idempotent duplicate check before quota/blob write: skip exact same file in same folder for target user.
      const existingCatalog = await repository.catalog(workspace);
      const siblingMatches = existingCatalog.filter((entry) =>
        entry.parentId === input.parentId
        && entry.owner === targetUserId
        && !isTrashed(existingCatalog, entry)
        && (entry.importName === originalName || entry.name === displayName || entry.name === originalName),
      );
      for (const candidate of siblingMatches) {
        const stored = await repository.content(workspace, candidate.id);
        if (stored?.kind === "bytes" && stored.sha256 === sha256) {
          return {
            status: "skipped",
            fileId: candidate.id,
            kind: candidate.kind,
            reason: "Identical file already exists in destination folder.",
          };
        }
      }

      // Policy, permissions, upload size, and BP26 storage quota checks STRICTLY BEFORE `atomically(...)`.
      await deps.checkCreation?.(caller, kind);
      if (input.parentId) await access.check(caller, input.parentId, "create_child");
      const maxUpload = await largest(caller);
      if (bytes.byteLength > maxUpload) {
        throw new WorkspaceError("invalid_input", `The file "${originalName}" exceeds the organization's ${Math.floor(maxUpload / 1048576)} MB upload limit.`);
      }
      await deps.checkQuota?.(caller, { parentId: input.parentId, owner: targetUserId }, bytes.byteLength, "upload");
      const limits = input.parentId && deps.readSharedDriveLimits
        ? await deps.readSharedDriveLimits(workspace)
        : undefined;

      const fileId = randomUUID();
      const key = newBlobKey(fileId);
      const pending = await blobs.begin(key);
      let committed = false;
      try {
        await pending.write([bytes], { final: true });
        const facts = await pending.commit({ size: bytes.byteLength, sha256 });
        committed = true;
        await repository.atomically(async (store) => {
          const fresh = await store.catalog(workspace);
          if (limits && input.parentId) {
            assertSharedDrivePlacementLimits(fresh, input.parentId, { items: 1, folderDepth: 0 }, limits);
          }
          const now = Date.now();
          const planned = planCreate(fresh, {
            id: fileId,
            kind,
            name: displayName,
            parentId: input.parentId,
            mediaType: input.mediaType,
            size: facts.size,
            ...(officeKind ? { importName: originalName } : {}),
          }, now);
          const entry = planned.kind === "upload" ? { ...planned, savedAt: planned.modifiedAt } : planned;
          await putNewFile(store, caller, entry);
          await store.putContent(workspace, fileId, { kind: "bytes", mediaType: input.mediaType, blob: key, ...facts });
          await announce(caller, "files.file.created", {
            id: fileId, kind: entry.kind, name: entry.name, parentId: entry.parentId,
          }, fileId);
          await announce(caller, "files.file.saved", {
            id: fileId, kind: entry.kind, revision: contentRevision(entry),
          }, fileId, entry.parentId);
        });
        return { status: "created", fileId, kind };
      } catch (error) {
        if (committed) await release([key]);
        else await pending.abort().catch(() => undefined);
        throw error;
      }
    },
  };
}
