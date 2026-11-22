import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError, contentRevision, isTrashed, planCreate, planSave } from "@open-workspace/core/files";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import type { BlobFacts, BlobStorage } from "@open-workspace/server-core/storage";
import type { FilesAccess } from "./access.ts";
import { newBlobKey } from "./blobs.ts";
import { putNewFile } from "./projects.ts";
import type { FilesRepository } from "./repository.ts";

/** Publishes what a change did, in its transaction (index.ts). */
export type Announce = (caller: Caller, type: string, data: Record<string, unknown>, subject: string) => Promise<void>;

/** Where an upload's bytes are kept, the module's area of the store of bytes, and the largest upload the caller's organization takes, in bytes (index.ts). */
export interface UploadBytes {
  blobs: BlobStorage;
  largest(caller: Caller): Promise<number>;
}

/**
 * The files as other modules work on them: the same repository, the same rules, the same events and the same
 * access as the module's routes. A tool that works on a document for someone may do what they may do there.
 */
export function documentsOf(repository: FilesRepository, announce: Announce, access: FilesAccess, uploads: UploadBytes): Documents {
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
    create: async (caller, file, content) => {
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      return repository.atomically(async (store) => {
        const { workspace } = caller;
        const now = Date.now();
        const made = planCreate(await store.catalog(workspace), file, now);
        const entry = content ? { ...made, preview: content.preview, savedAt: now } : made;
        await putNewFile(store, caller, entry);
        if (content) await store.putContent(workspace, entry.id, { kind: "snapshot", body: JSON.stringify(content.snapshot) });
        await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
        return entry;
      });
    },
    // An upload a module makes, as an export, is an upload like a person's: added, then holding its bytes.
    upload: async (caller, file, bytes) => {
      if (file.parentId) await access.check(caller, file.parentId, "create_child");
      const largest = await uploads.largest(caller);
      if (bytes.byteLength > largest) throw new WorkspaceError("invalid_input", `The file is larger than ${Math.floor(largest / 1048576)} MB, the largest this workspace takes.`);
      // As a person's upload does (blobs.ts): the bytes land under a key of their own, are committed and verified,
      // and become the file's content in the transaction that adds the file. Bytes no row came to name go at once.
      const key = newBlobKey(file.id);
      const pending = await uploads.blobs.begin(key);
      let facts: BlobFacts;
      try {
        await pending.write([bytes], { final: true });
        facts = await pending.commit({ size: bytes.byteLength });
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
      try {
        return await repository.atomically(async (store) => {
          const { workspace } = caller;
          const entry = planCreate(await store.catalog(workspace), { ...file, kind: "upload", size: facts.size }, Date.now());
          await putNewFile(store, caller, entry);
          await store.putContent(workspace, entry.id, { kind: "bytes", mediaType: file.mediaType, blob: key, ...facts });
          await announce(caller, "files.file.created", { id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId }, entry.id);
          return entry;
        });
      } catch (error) {
        await uploads.blobs.remove(key).catch(() => undefined);
        throw error;
      }
    },
    allowed: (caller, id, action) => access.may(caller, id, action),
    capabilities: async (caller, id) => (await access.view(caller, id))?.capabilities,
    async entry(workspace, id) {
      const file = (await repository.catalog(workspace)).find((entry) => entry.id === id);
      if (!file) return undefined;
      const { owner: _owner, ownerName: _name, ...entry } = file;
      return entry;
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
