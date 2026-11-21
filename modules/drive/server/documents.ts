import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "@open-workspace/core/files";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import type { FilesRepository } from "./repository.ts";

/** The files as other modules work on them: the same repository and the same rules as the module's routes. */
export function documentsOf(repository: FilesRepository): Documents {
  async function find(store: FilesRepository, { workspace, user }: Caller, id: string) {
    const all = await store.list(workspace, user);
    const file = all.find((entry) => entry.id === id);
    return file && !isTrashed(all, file) ? file : undefined;
  }
  return {
    find: (caller, id) => find(repository, caller, id),
    read: (caller, id) => repository.atomically(async (store) => {
      const file = await find(store, caller, id);
      if (!file) throw new CatalogError("The file is unavailable.");
      const stored = await store.content(caller.workspace, id);
      // An Office file that was opened with an editor is kept as it came until that editor converts it.
      if (stored && stored.kind !== "snapshot") throw new CatalogError(`${file.name} has not been converted yet. Open it in its editor once.`);
      return { snapshot: stored ? JSON.parse(stored.body ?? "null") ?? undefined : undefined, revision: contentRevision(file) };
    }),
    create: ({ workspace, user }, file, content) => repository.atomically(async (store) => {
      const now = Date.now();
      const made = planCreate(await store.list(workspace, user), file, now);
      const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
      await store.put(workspace, user, entry);
      if (content) await store.putContent(workspace, entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
    save: ({ workspace, user }, id, content, base) => repository.atomically(async (store) => {
      const entry = planSave(await store.list(workspace, user), id, content.preview, Date.now(), base);
      await store.put(workspace, user, entry);
      await store.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
  };
}
