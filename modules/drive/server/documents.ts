import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "@open-workspace/core/files";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import { driveIdOf, type FilesAccess } from "./access.ts";
import { blobOf } from "./blobs.ts";
import { putNewFile } from "./projects.ts";
import type { FilesRepository } from "./repository.ts";

/** Publishes what a change did, in its transaction (index.ts). */
export type Announce = (caller: Caller, type: string, data: Record<string, unknown>, subject: string) => Promise<void>;

/**
 * The files as other modules work on them: the same repository, the same rules, the same events and the same
 * access as the module's routes. A tool that works on a document for someone may do what they may do there.
 */
export function documentsOf(repository: FilesRepository, announce: Announce, access: FilesAccess): Documents {
  async function find(caller: Caller, id: string) {
    if (!await access.may(caller, id, "read")) return undefined;
    const all = await repository.catalog(caller.workspace);
    const file = all.find((entry) => entry.id === id);
    if (!file || isTrashed(all, file)) return undefined;
    const { owner: _owner, ownerName: _name, ...entry } = file;
    return entry;
  }
  return {
    find,
    read: async (caller, id) => {
      const file = await find(caller, id);
      if (!file) throw new CatalogError("The file is unavailable.");
      const stored = await repository.content(caller.workspace, id);
      // An Office file that was opened with an editor is kept as it came until that editor converts it.
      if (stored && stored.kind !== "snapshot") throw new CatalogError(`${file.name} has not been converted yet. Open it in its editor once.`);
      return { snapshot: stored ? JSON.parse(stored.body ?? "null") ?? undefined : undefined, revision: contentRevision(file) };
    },
    create: async (caller, file, content, initialize) => {
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      return repository.atomically(async (store) => {
        const { workspace } = caller;
        const now = Date.now();
        const made = planCreate(await store.catalog(workspace), file, now);
        const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
        await putNewFile(store, caller, entry);
        if (content) await store.putContent(workspace, entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
        await initialize?.();
        await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
        return entry;
      });
    },
    allowed: (caller, id, action) => access.may(caller, id, action),
    capabilities: async (caller, id) => (await access.view(caller, id))?.capabilities,
    async entry(workspace, id) {
      const catalog = await repository.catalog(workspace);
      const file = catalog.find((entry) => entry.id === id);
      if (!file) return undefined;
      const { owner, ownerName: _name, ...entry } = file;
      return { ...entry, accessOwner: driveIdOf(catalog, id) ?? owner, inTrash: isTrashed(catalog, file) };
    },
    async bytes(caller, id) {
      const file = await find(caller, id);
      if (!file || file.kind !== "upload" || !await access.may(caller, id, "export")) return undefined;
      const content = await repository.content(caller.workspace, id);
      const key = blobOf(id, content);
      return key && content ? { key, size: content.size ?? file.size, sha256: content.sha256, type: content.mediaType ?? file.mediaType ?? "application/octet-stream" } : undefined;
    },
    mirror: (by, id, content) => repository.atomically(async (store) => {
      const { workspace } = by;
      const file = (await store.catalog(workspace)).find((entry) => entry.id === id);
      if (!file) return;
      const now = Date.now();
      const { owner, ownerName: _name, ...entry } = file;
      await store.put(workspace, owner, { ...entry, preview: content.preview || entry.preview, savedAt: now, modifiedAt: now });
      await store.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      await announce(by, "files.file.saved", { id, kind: entry.kind, revision: now }, id);
    }),
    save: async (caller, id, content, base) => {
      await access.check(caller, id, "edit");
      return repository.atomically(async (store) => {
        const { workspace, user } = caller;
        const entry = planSave(await store.catalog(workspace), id, content.preview, Date.now(), base);
        await store.put(workspace, user, entry);
        await store.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
        await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id);
        return entry;
      });
    },
  };
}
