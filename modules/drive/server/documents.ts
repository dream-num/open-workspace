import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "../../../platform/core/src/files.ts";
import type { Documents } from "../../../platform/server-core/src/documents.ts";
import type { FilesRepository } from "./repository.ts";

/** The files as other modules work on them: the same repository and the same rules as the module's routes. */
export function documentsOf(repository: FilesRepository): Documents {
  async function find(store: FilesRepository, owner: string, id: string) {
    const all = await store.list(owner);
    const file = all.find((entry) => entry.id === id);
    return file && !isTrashed(all, file) ? file : undefined;
  }
  return {
    find: (owner, id) => find(repository, owner, id),
    read: (owner, id) => repository.atomically(async (store) => {
      const file = await find(store, owner, id);
      if (!file) throw new CatalogError("The file is unavailable.");
      const stored = await store.content(id);
      // An Office file that was opened with an editor is kept as it came until that editor converts it.
      if (stored && stored.kind !== "snapshot") throw new CatalogError(`${file.name} has not been converted yet. Open it in its editor once.`);
      return { snapshot: stored ? JSON.parse(stored.body ?? "null") ?? undefined : undefined, revision: contentRevision(file) };
    }),
    create: (owner, file, content) => repository.atomically(async (store) => {
      const now = Date.now();
      const made = planCreate(await store.list(owner), file, now);
      const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
      await store.put(owner, entry);
      if (content) await store.putContent(entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
    save: (owner, id, content, base) => repository.atomically(async (store) => {
      const entry = planSave(await store.list(owner), id, content.preview, Date.now(), base);
      await store.put(owner, entry);
      await store.putContent(id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
  };
}
