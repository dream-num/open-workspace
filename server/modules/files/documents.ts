import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "../../../shared/files.ts";
import type { Documents } from "../../core/documents.ts";
import type { FilesRepository } from "./repository.ts";

/** The files as other modules work on them: the same repository and the same rules as the module's routes. */
export function documentsOf(repository: FilesRepository): Documents {
  function find(owner: string, id: string) {
    const all = repository.list(owner);
    const file = all.find((entry) => entry.id === id);
    return file && !isTrashed(all, file) ? file : undefined;
  }
  return {
    find,
    read: (owner, id) => repository.atomically(() => {
      const file = find(owner, id);
      if (!file) throw new CatalogError("The file is unavailable.");
      const stored = repository.content(id);
      // An Office file that was opened with an editor is kept as it came until that editor converts it.
      if (stored && stored.kind !== "snapshot") throw new CatalogError(`${file.name} has not been converted yet. Open it in its editor once.`);
      return { snapshot: stored ? JSON.parse(stored.body ?? "null") ?? undefined : undefined, revision: contentRevision(file) };
    }),
    create: (owner, file, content) => repository.atomically(() => {
      const now = Date.now();
      const made = planCreate(repository.list(owner), file, now);
      const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
      repository.put(owner, entry);
      if (content) repository.putContent(entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
    save: (owner, id, content, base) => repository.atomically(() => {
      const entry = planSave(repository.list(owner), id, content.preview, Date.now(), base);
      repository.put(owner, entry);
      repository.putContent(id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
      return entry;
    }),
  };
}
