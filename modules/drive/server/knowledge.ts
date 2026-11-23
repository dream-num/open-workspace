import { createHash } from "node:crypto";
import { ancestry, contentRevision, FILE_RESOURCE_TYPE, fileRef, isContainer, isTrashed, type WorkspaceFile } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { callerOf } from "@open-workspace/server-core/documents";
import type { IndexedSource, PassageSources } from "@open-workspace/server-core/knowledge";
import type { FilesAccess } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

const current = (ref: ResourceRef, workspace: string) => ref.workspace === workspace && ref.type === FILE_RESOURCE_TYPE && ref.source === undefined;
const revisionOf = (file: WorkspaceFile, places: WorkspaceFile[]) => createHash("sha256")
  .update(JSON.stringify([file.kind, file.name, contentRevision(file), places.map(({ id }) => id)])).digest("hex");

export function drivePassages(store: FilesRepository, access: FilesAccess, sources: PassageSources): IndexedSource {
  return {
    module: "drive",
    indexingPlace: { type: FILE_RESOURCE_TYPE, async ancestors(place) {
      if (!current(place, place.workspace)) return undefined;
      const files = await store.catalog(place.workspace);
      const folder = files.find(file => file.id === place.id);
      if (!folder || !isContainer(folder.kind) || isTrashed(files, folder)) return undefined;
      return ancestry(files, folder).map(parent => fileRef(place.workspace, parent.id));
    } },
    events: ["files.file.created", "files.file.saved", "files.file.changed", "files.file.deleted", "files.file.transferred"],
    async existing(workspace, after, limit) {
      const ids = (await store.catalog(workspace)).map(file => file.id).filter(id => !after || id > after).sort();
      const resources = ids.slice(0, limit).map(id => fileRef(workspace, id));
      return { resources, ...(ids.length > limit ? { nextCursor: resources[resources.length - 1].id } : {}) };
    },
    async affected(event) {
      const { workspace } = event;
      const data = event.data as { id?: string; ids?: string[]; fields?: string[]; kind?: string };
      if (event.type === "files.file.deleted") return (data.ids ?? []).map(id => fileRef(workspace, id));
      if (!data.id || (event.type === "files.file.changed" && !data.fields?.some(field => ["name", "parentId", "trashedAt"].includes(field)))) return [];
      const affected = [fileRef(workspace, data.id)];
      if (event.type === "files.file.changed" && isContainer(data.kind ?? "") && data.fields?.some(field => field === "parentId" || field === "trashedAt")) {
        const files = await store.catalog(workspace);
        for (const file of files) if (ancestry(files, file).some(parent => parent.id === data.id)) affected.push(fileRef(workspace, file.id));
      }
      return affected;
    },
    async read(resource) {
      if (!current(resource, resource.workspace)) return undefined;
      const saved = await store.atomically(async transaction => {
        const files = await transaction.catalog(resource.workspace);
        const file = files.find(entry => entry.id === resource.id);
        if (!file || isTrashed(files, file)) return undefined;
        const parents = ancestry(files, file);
        const places = (isContainer(file.kind) ? [...parents, file] : parents).map(p => fileRef(resource.workspace, p.id));
        const content = await transaction.content(resource.workspace, file.id);
        return { file, content, places, revision: revisionOf(file, parents) };
      });
      if (!saved) return undefined;
      // Release the file transaction before parsing a potentially large editor snapshot.
      const { file, content, places, revision } = saved;
      const passages = content?.kind === "snapshot" && content.body ? sources.project(file.kind, JSON.parse(content.body)) : [];
      passages.unshift({ key: "name", anchor: { kind: "file" }, language: "und", text: file.name });
      return { resource, places, revision, updatedAt: file.modifiedAt, passages };
    },
    async readableRevisions(context, resources) {
      // Reach uses the listing's live grants and shared-drive rules. Every candidate's real ancestors
      // are included so that inherited rights, hidden trashed folders and the indexed revision are checked.
      const ids = resources.filter(ref => current(ref, context.workspace)).map(ref => ref.id);
      const catalog = await store.catalog(context.workspace, ids);
      const visible = await access.reach(callerOf(context), catalog);
      const entries = new Map(catalog.map(file => [file.id, file]));
      return resources.map(ref => {
        const file = current(ref, context.workspace) && visible.has(ref.id) ? entries.get(ref.id) : undefined;
        return file && !isTrashed(catalog, file) ? revisionOf(file, ancestry(catalog, file)) : undefined;
      });
    },
  };
}
