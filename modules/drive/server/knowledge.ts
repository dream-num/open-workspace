import { createHash } from "node:crypto";
import { WorkspaceError } from "@open-workspace/core/errors";
import { ancestry, contentRevision, FILE_RESOURCE_TYPE, fileRef, isContainer, isTrashed, type WorkspaceFile } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf } from "@open-workspace/server-core/documents";
import type { CanonicalPassages, IndexedSource, PassageSources } from "@open-workspace/server-core/knowledge";
import { needsProductGrant } from "@open-workspace/server-core/knowledge-query";
import { uploadPassages, uploadType, type UploadReader } from "./upload-knowledge.ts";
import type { FilesAccess } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

// Older projections may contain content the current editor hides. Withdraw them until this generation is rebuilt.
const projectionVersion = "drive-passages-v3";
const current = (ref: ResourceRef, workspace: string) => ref.workspace === workspace && ref.type === FILE_RESOURCE_TYPE && ref.source === undefined;
export const revisionOf = (file: WorkspaceFile, places: WorkspaceFile[], native?: string) => createHash("sha256")
  .update(projectionVersion).update(JSON.stringify([file.kind, file.name, native === undefined ? contentRevision(file) : ["native", native], places.map(({ id }) => id)])).digest("hex");

function previousRevision(checkpoint: string, scope: string) {
  try {
    const value: unknown = JSON.parse(checkpoint);
    if (Array.isArray(value) && value[0] === scope && typeof value[1] === "string") return value[1];
  } catch { /* A checkpoint from another source version requires a full read. */ }
}

export function drivePassages(store: FilesRepository, access: FilesAccess, sources: PassageSources, uploads?: UploadReader, registry?: CapabilityRegistry): IndexedSource {
  async function metadata(resource: ResourceRef) {
    if (!current(resource, resource.workspace)) return undefined;
    const saved = await store.atomically(async transaction => {
      const files = await transaction.catalog(resource.workspace, [resource.id]);
      const file = files.find(entry => entry.id === resource.id);
      if (!file || isTrashed(files, file)) return undefined;
      const parents = ancestry(files, file);
      const places = (isContainer(file.kind) ? [...parents, file] : parents).map(p => fileRef(resource.workspace, p.id));
      return { file, places, parents };
    });
    if (!saved) return undefined;
    const { file, places, parents } = saved;
    // The index holds a protected file's name and nothing of its content (ENT-024): search finds it by name only.
    const shielded = await access.isProtected(resource.workspace, file.id);
    const provider = !shielded ? sources.canonical?.(file.kind) : undefined;
    const native = provider && (await provider.revisions(resource.workspace, [file.id])).get(file.id);
    const version = revisionOf(file, parents, native);
    const upload = !shielded && uploadType(file, uploads?.port);
    const stamp = upload && uploads && await uploads.port.version(resource.workspace);
    const revision = shielded ? `${version}:protected` : stamp ? version + ":upload:" + stamp : version;
    return { file, places, shielded, provider, native, version, upload, stamp, revision };
  }
  return {
    module: "drive", projectionVersion, metadata,
    indexingPlace: { type: FILE_RESOURCE_TYPE, async ancestors(place) {
      if (!current(place, place.workspace)) return undefined;
      const files = await store.catalog(place.workspace);
      const folder = files.find(file => file.id === place.id);
      if (!folder || !isContainer(folder.kind) || isTrashed(files, folder)) return undefined;
      return ancestry(files, folder).map(parent => fileRef(place.workspace, parent.id));
    } },
    // A place protected or no longer protected changes what of its files the index may hold (EN2).
    get events() { return ["files.file.created", "files.file.saved", "files.file.changed", "files.file.deleted", "files.file.transferred", "authorization.protection.changed", ...sources.projectionEvents?.() ?? []]; },
    async existing(workspace, after, limit) {
      const ids = await store.catalogIds(workspace, after ?? "", limit + 1);
      const resources = ids.slice(0, limit).map(id => fileRef(workspace, id));
      return { resources, ...(ids.length > limit ? { nextCursor: resources[resources.length - 1].id } : {}) };
    },
    directOriginal(event) {
      const { id } = event.data as { id?: string };
      if (id && (event.type === "files.file.saved" || sources.projectionEvents?.().includes(event.type))) return fileRef(event.workspace, id);
    },
    async affected(event) {
      const { workspace } = event;
      const data = event.data as { id?: string; ids?: string[]; fields?: string[]; kind?: string };
      if (event.type === "files.file.deleted") return (data.ids ?? []).map(id => fileRef(workspace, id));
      if (event.type === "authorization.protection.changed") {
        const place = (event.data as { type?: string; resource?: string });
        if (place.type !== FILE_RESOURCE_TYPE || !place.resource) return [];
        const files = await store.catalog(workspace);
        return files.filter(file => file.id === place.resource || ancestry(files, file).some(parent => parent.id === place.resource)).map(file => fileRef(workspace, file.id));
      }
      if (!data.id || (event.type === "files.file.changed" && !data.fields?.some(field => ["name", "parentId", "trashedAt"].includes(field)))) return [];
      const affected = [fileRef(workspace, data.id)];
      if (event.type === "files.file.changed" && isContainer(data.kind ?? "") && data.fields?.some(field => field === "parentId" || field === "trashedAt")) {
        const files = await store.catalog(workspace);
        for (const file of files) if (ancestry(files, file).some(parent => parent.id === data.id)) affected.push(fileRef(workspace, file.id));
      }
      return affected;
    },
    async read(resource, previousCheckpoint) {
      const saved = await metadata(resource);
      if (!saved) return;
      const { file, places, shielded, provider, native, version, upload, stamp, revision } = saved;
      const fileVersions = await store.fileVersions(resource.workspace, file.id);
      const latestVersion = fileVersions.reduce<typeof fileVersions[number] | undefined>(
        (best, cur) => (!best || cur.versionNumber > best.versionNumber ? cur : best),
        undefined,
      );
      const documentVersion = latestVersion?.id ?? String(contentRevision(file));
      const scope = createHash("sha256").update(JSON.stringify([projectionVersion, file.kind, file.name, file.owner, places.map(place => place.id)])).digest("hex");
      const original = upload && upload.officeFormat && stamp ? JSON.stringify([scope, revision, upload.officeFormat]) : undefined;
      if (original && original === previousCheckpoint) {
        return { resource, places, revision, documentVersion, updatedAt: file.modifiedAt, passages: [], checkpoint: original, changedKeys: [] };
      }
      const checkpoint = provider && native !== undefined ? JSON.stringify([scope, native]) : original;
      if (provider && native !== undefined && previousCheckpoint && checkpoint) {
        const from = previousRevision(previousCheckpoint, scope);
        if (from !== undefined) {
          const delta = from === native ? { keys: [], passages: [] } : await provider.changes?.(resource, from, native);
          if (delta) return { resource, places, revision, documentVersion, updatedAt: file.modifiedAt, passages: delta.passages, checkpoint, changedKeys: delta.keys };
        }
      }
      // Only the snapshot fallback needs the potentially large Drive blob. Read it with its catalog revision.
      const content = !shielded && native === undefined && await store.atomically(async transaction => {
        const entries = await transaction.catalog(resource.workspace, [file.id]);
        const latest = entries.find(entry => entry.id === file.id);
        if (!latest || isTrashed(entries, latest) || revisionOf(latest, ancestry(entries, latest)) !== version)
          throw new WorkspaceError("precondition_failed", "The source changed before its snapshot could be read.");
        return transaction.content(resource.workspace, file.id);
      });
      let passages = provider && native !== undefined ? await provider.read(resource, native)
        : content && content.kind === "snapshot" && content.body ? sources.project(file.kind, JSON.parse(content.body)) : [];
      if (upload && stamp && uploads && content) {
        // Large sheets can exceed the runtime limit on positional arguments.
        passages = passages.concat(await uploadPassages(uploads, content, { resource, places, ...upload, version: stamp, revision: version,
          async current() {
            const files = await store.catalog(resource.workspace, [file.id]), latest = files.find(f => f.id === file.id);
            return Boolean(latest && !isTrashed(files, latest) && revisionOf(latest, ancestry(files, latest)) === version &&
              !await access.isProtected(resource.workspace, file.id));
          },
        }));
      }
      passages.unshift({ key: "name", anchor: { kind: "file" }, language: "und", text: file.name });
      return { resource, places, revision, documentVersion, updatedAt: file.modifiedAt, passages, checkpoint };
    },
    async retainedVersions(context, resources) {
      const result = new Map<string, ReadonlySet<string> | "all">();
      for (const ref of resources) {
        if (!current(ref, context.workspace)) continue;
        const versions = await store.fileVersions(context.workspace, ref.id);
        const retained = new Set<string>();
        for (const v of versions) {
          retained.add(v.id);
          retained.add(String(v.versionNumber));
          retained.add(String(v.contentRevision));
        }
        // Fail closed when file_versions is empty: only the current revision is considered retained.
        const saved = await metadata(ref);
        if (saved) {
          retained.add(saved.revision);
          retained.add(String(contentRevision(saved.file)));
        }
        result.set(ref.id, retained);
      }
      return result;
    },
    async editableResources(context, resources) {
      const ids = resources.filter(ref => current(ref, context.workspace)).map(ref => ref.id);
      if (!ids.length) return new Set<string>();
      const catalog = await store.catalog(context.workspace, ids);
      const visible = await access.reach(callerOf(context), catalog);
      const entries = new Map(catalog.map(file => [file.id, file]));
      const shielded = await access.protectedIds(context.workspace, catalog);
      const editable = new Set<string>();
      for (const id of new Set(ids)) {
        const file = entries.get(id);
        const reach = visible.get(id);
        if (!file || !reach || isTrashed(catalog, file) || shielded.has(id)) continue;
        if (reach.capabilities.canEdit) editable.add(id);
      }
      return editable;
    },
    admitPassage(context, passage, mode) {
      if (passage.anchor.kind !== "comment" || !needsProductGrant(context)) return true;
      return registry?.admitRead("office.comment.list", { id: passage.resource.id, threadId: passage.anchor.threadId }, context, mode) ?? false;
    },
    async readableRevisions(context, resources, mode) {
      // Reach uses the listing's live grants and shared-drive rules. Every candidate's real ancestors
      // are included so that inherited rights, hidden trashed folders and the indexed revision are checked.
      const ids = resources.filter(ref => current(ref, context.workspace)).map(ref => ref.id);
      const catalog = await store.catalog(context.workspace, ids);
      const visible = await access.reach(callerOf(context), catalog);
      const entries = new Map(catalog.map(file => [file.id, file]));
      const shielded = await access.protectedIds(context.workspace, catalog);
      const batches = new Map<CanonicalPassages, string[]>();
      for (const id of new Set(ids)) {
        const file = entries.get(id);
        const reach = visible.get(id);
        if (!file || !reach || isTrashed(catalog, file)) continue;
        // The ordinary content route requires download permission in a shared Drive. Protected projections contain only the name.
        if (needsProductGrant(context)) {
          const copyBlocked = !shielded.has(id) && !reach.capabilities.canDownload && ancestry(catalog, file).some(parent => parent.kind === "project");
          if (copyBlocked || !await registry?.admitRead("drive.file.read", { id }, context, mode)) {
            visible.delete(id);
            continue;
          }
        }
        if (shielded.has(id)) continue;
        const provider = sources.canonical?.(file.kind);
        if (provider) {
          const batch = batches.get(provider);
          if (batch) batch.push(id);
          else batches.set(provider, [id]);
        }
      }
      const versions = new Map<string, string>();
      for (const [provider, batch] of batches) {
        for (const [id, version] of await provider.revisions(context.workspace, batch)) versions.set(id, version);
      }
      const stamp = uploads && catalog.some(file => visible.has(file.id) && !shielded.has(file.id) && uploadType(file, uploads?.port)) ? await uploads.port.version(context.workspace) : undefined;
      return resources.map(ref => {
        const file = current(ref, context.workspace) && visible.has(ref.id) ? entries.get(ref.id) : undefined;
        if (!file || isTrashed(catalog, file)) return undefined;
        const revision = revisionOf(file, ancestry(catalog, file), versions.get(file.id));
        return shielded.has(file.id) ? `${revision}:protected` : stamp && uploadType(file, uploads?.port) ? revision + ":upload:" + stamp : revision;
      });
    },
  };
}
