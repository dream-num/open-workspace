import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "@open-workspace/core/files";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import type { FilesRepository } from "./repository.ts";

/** Publishes what a change did, in its transaction (index.ts). */
export type Announce = (caller: Caller, type: string, data: Record<string, unknown>, subject: string) => Promise<void>;

/** The files as other modules work on them: the same repository, the same rules and the same events as the module's routes. */
export function documentsOf(repository: FilesRepository, announce: Announce = async () => undefined): Documents {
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
    create: (caller, file, content) => repository.atomically(async (store) => {
      const { workspace, user } = caller;
      const now = Date.now();
      const made = planCreate(await store.list(workspace, user), file, now);
      const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
      await store.put(workspace, user, entry);
      if (content) await store.putContent(workspace, entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
      return entry;
    }),
    save: (caller, id, content, base) => repository.atomically(async (store) => {
      const { workspace, user } = caller;
      const entry = planSave(await store.list(workspace, user), id, content.preview, Date.now(), base);
      await store.put(workspace, user, entry);
      await store.putContent(workspace, id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      await announce(caller, "files.file.saved", { id, kind: entry.kind, revision: contentRevision(entry) }, id);
      return entry;
    }),
  };
}
