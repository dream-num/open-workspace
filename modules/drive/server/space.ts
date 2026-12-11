import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { filePartSchema, fileSpaceFreedEvent, fileSpaceOperations, partNamesInText, type FilePartsTotal, type FileSpace, type FileSpaceFreed } from "@open-workspace/core/file-parts";
import { isTrashed } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type PartNamesReader, type PartsInUseReader, type PartsInUseReaders } from "@open-workspace/server-core/documents";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FileApprovalService } from "./approvals.ts";
import type { Announce } from "./documents.ts";
import { partOf } from "./parts.ts";
import type { FilesRepository, OwnedFile, StoredFilePart } from "./repository.ts";

/*
 * Freeing a file's space by a person's choice (OD2, step 4; the owner's decision of 2026-12-11 on issue #1287; the
 * contract is platform/core/src/file-parts.ts). A part goes with its file; this is the one other way: the file's owner
 * or a manager removes the parts that neither the current content nor an open draft uses. Nothing is declared on a
 * save and nothing is removed by itself: Drive, which never reads content, asks the content's module at that moment.
 *
 * A picture in use must never end up missing, though its content is read and its part removed in different stores that
 * share no transaction (Office's documents are the Univer SDK's). So:
 *
 * 1. The file's parts are listed, and then the content is read. A part added after the listing is no candidate. In use is
 *    every name that stands anywhere in the content as text, so a place nobody thought of keeps its picture too.
 * 2. The bytes of a picture always arrive before the content that names it. A part whose bytes came within
 *    `files.newPartHours`, for the first time or again, is left alone, unless the module's history shows that content
 *    has named it since: it has arrived, and what removed it was an edit.
 * 3. In one transaction, under the lock every save, upload and draft of Drive's is written in, the candidates are taken
 *    from the file: only those whose row is as it was listed, and none that what Drive keeps itself names. From here on
 *    the same bytes handed in are added anew, never answered as a part the file has. The bytes stay.
 * 4. The content is read again. What names a part by now, an undo or a draft merged while step 1 read, puts it back.
 *    When the content cannot be read again, every part goes back.
 * 5. Only then are the rest gone, their bytes released and the event told, in one transaction.
 *
 * What names the part by the second reading keeps it. What names it only later, an undo, an older version restored or a
 * picture cut earlier and pasted then, shows it as removed, as the confirmation says. A process that ends between 3 and
 * 5 leaves parts taken with their bytes: `finish`, with Drive's hourly sweep, does steps 4 and 5 for them, and until then
 * the file is not copied (parts.ts, `stageParts`).
 */

/** How long a freeing may take before the sweep ends it: far longer than reading one document twice. */
const UNSETTLED_AFTER = 10 * 60 * 1000;

/**
 * The readers of which parts a file's content uses, one per kind of file, which the modules that own content register
 * (server-core's `PARTS_IN_USE`). Drive asks the reader of a file's kind and adds what the content it has saved itself
 * and the drafts it keeps for people use (EN1), read by the same module. A kind nobody reads answers nothing, nor does
 * a file with content or a draft that cannot be read: nothing of such a file may then be judged unused.
 */
export function partsInUseReaders(repository: Pick<FilesRepository, "catalog" | "content" | "fileDrafts">, now: () => number = Date.now) {
  type Store = typeof repository;
  const readers = new Map<string, { read: PartsInUseReader; namesIn?: PartNamesReader }>();
  const readerOf = async (store: Store, workspace: string, id: string) => {
    const kind = (await store.catalog(workspace, [id])).find((entry) => entry.id === id)?.kind;
    const reader = kind === undefined ? undefined : readers.get(kind);
    return reader && { ...reader, kind: kind! };
  };

  /**
   * The names in what Drive keeps itself, the saved content and people's drafts, and whose drafts they are; `undefined`
   * when some of it cannot be read. Of `parts`, every name that stands in it as text is there, whatever the module
   * makes of the place. It reaches no store but the one given, so it is also asked inside a transaction.
   */
  async function kept(store: Store, workspace: string, id: string, parts: readonly string[]): Promise<{ names: Set<string>; owners: string[] } | undefined> {
    const reader = await readerOf(store, workspace, id);
    if (!reader) return undefined;
    const drafts = await store.fileDrafts(workspace, id);
    const names = new Set<string>();
    if (!reader.namesIn) return drafts.length ? undefined : { names, owners: [] };
    const content = await store.content(workspace, id);
    // An editor's file whose content is still an upload's bytes was not opened yet: what its content names is not known.
    if (content?.kind === "bytes") return undefined;
    for (const body of [content?.body, ...drafts.map((draft) => draft.body)]) {
      if (!body) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { return undefined; }
      const found = await reader.namesIn(reader.kind, parsed);
      if (!found) return undefined;
      // Written anew, so that no way of escaping a character hides a name.
      for (const name of [...found, ...partNamesInText(JSON.stringify(parsed), parts)]) names.add(name);
    }
    return { names, owners: drafts.map((draft) => draft.owner) };
  }

  const port: PartsInUseReaders = {
    register(kinds, reader, namesIn) {
      const taken = kinds.filter((kind) => readers.has(kind));
      if (taken.length) throw new Error(`The parts in use of ${taken.join(", ")} files have a reader already.`);
      for (const kind of kinds) readers.set(kind, { read: reader, ...(namesIn ? { namesIn } : {}) });
    },
    async inUse(workspace, id, asked) {
      const readAt = now();
      const reader = await readerOf(repository, workspace, id);
      // What Drive keeps is read on both sides of the module's own: a draft put into the document, or a document's
      // content kept as a draft, moves names from one to the other.
      const before = reader && await kept(repository, workspace, id, asked.parts);
      if (!before) return undefined;
      const answer = await reader!.read(workspace, id, asked);
      const after = answer && await kept(repository, workspace, id, asked.parts);
      if (!answer || !after) return undefined;
      return { ...answer, names: [...new Set([...answer.names, ...before.names, ...after.names])], keptDrafts: after.owners, readAt };
    },
  };
  return { ...port, kept };
}
export type PartsInUseOf = ReturnType<typeof partsInUseReaders>;

export interface SpaceOptions {
  /** The repository whose transactions release the bytes a change stops naming (blobs.ts, `releasing`). */
  repository: FilesRepository;
  access: FilesAccess;
  inUse: Pick<PartsInUseOf, "inUse" | "kept">;
  announce: Announce;
  /** How long a part whose bytes just came is left alone, for the caller's organization, in milliseconds. */
  newFor(workspace: string): Promise<number>;
  /** A locked file changes in nothing (BP55). */
  approvals?: Pick<FileApprovalService, "assertUnlocked">;
  /** Refuses an agent on a document whose agent changes need review (AGP-053). */
  heldForReview?(caller: Caller, id: string): Promise<void>;
  /** Refuses for a file a legal hold keeps (BP21). */
  assertNoHold?(caller: Caller, file: OwnedFile, driveId: string | undefined): Promise<void>;
  onError?(error: unknown, file: { workspace: string; id: string }): void;
  now?: () => number;
}
export type Space = ReturnType<typeof spaceOf>;

const total = (parts: readonly { size: number }[]): FilePartsTotal => ({ count: parts.length, bytes: parts.reduce((sum, part) => sum + part.size, 0) });
const noFile = () => new WorkspaceError("not_found", "There is no such file.");
const inTrash = () => new WorkspaceError("conflict", "The file is in Trash. Restore it to free its space, or delete it for good.", { detail: { reason: "trashed" } });

export function spaceOf(options: SpaceOptions) {
  const { repository, access, inUse, announce } = options;
  const now = options.now ?? Date.now;

  /** The file, for its owner and managers: whoever may delete it for good. */
  async function managed(caller: Caller, id: string) {
    await access.check(caller, id, "delete");
    const catalog = await repository.catalog(caller.workspace, [id]);
    const file = catalog.find((entry) => entry.id === id);
    if (!file) throw noFile();
    if (file.kind === "folder" || file.kind === "project") throw new WorkspaceError("invalid_input", "A folder or a shared drive owns no parts: name a file.");
    if (isTrashed(catalog, file)) throw inTrash();
    return { file, driveId: driveIdOf(catalog, id) };
  }

  /** The file's parts by what becomes of them when its space is freed now: steps 1 and 2 above. */
  async function judge(workspace: string, id: string) {
    const parts = await repository.parts(workspace, id);
    if (!parts.length) return { parts, unused: [], waiting: [], judged: true };
    const since = now() - await options.newFor(workspace);
    const isNew = (part: StoredFilePart) => (part.offeredAt ?? part.createdAt) >= since;
    // Of bytes handed in again the history says nothing: what it names may be the time before.
    const used = await inUse.inUse(workspace, id, {
      parts: parts.map((part) => part.name), arrived: parts.filter((part) => isNew(part) && part.offeredAt === undefined).map((part) => part.name),
    });
    if (!used) return { parts, unused: [], waiting: [], judged: false };
    const names = new Set(used.names), settled = new Set(used.named ?? []);
    const unnamed = parts.filter((part) => !names.has(part.name));
    const waits = (part: StoredFilePart) => isNew(part) && (part.offeredAt !== undefined || !settled.has(part.name));
    return { parts, unused: unnamed.filter((part) => !waits(part)), waiting: unnamed.filter(waits), judged: true };
  }

  /** `drive.file.space.get`: what the file takes, and what of it freeing would remove now. Changes nothing. */
  async function read(caller: Caller, id: string): Promise<FileSpace> {
    const { file } = await managed(caller, id);
    await access.guard(caller, id, "open");
    const { parts, unused, waiting, judged } = await judge(caller.workspace, id);
    const content = await repository.content(caller.workspace, id);
    const own = content?.size ?? (content?.body ? Buffer.byteLength(content.body, "utf8") : file.size ?? 0);
    return { id, bytes: own + total(parts).bytes, parts: total(parts), unused: total(unused), waiting: total(waiting), judged };
  }

  /** Steps 4 and 5: the content is read again, what it names by now goes back, and the rest is gone and told. */
  async function settle(caller: Caller, id: string, names: readonly string[]): Promise<{ gone: StoredFilePart[]; judged: boolean }> {
    const { workspace } = caller;
    const used = await inUse.inUse(workspace, id, { parts: names, arrived: [] }).catch((error: unknown) => { options.onError?.(error, { workspace, id }); return undefined; });
    return repository.atomically(async (store) => {
      const file = (await store.catalog(workspace, [id])).find((entry) => entry.id === id);
      // Deleted for good meanwhile: its parts went with it.
      if (!file) return { gone: [], judged: true };
      const kept = used && await inUse.kept(store, workspace, id, names);
      const back = used && kept ? names.filter((name) => used.names.includes(name) || kept.names.has(name)) : names;
      const { gone } = await store.settleFreedParts(workspace, id, names, back);
      if (gone.length) await announce(caller, fileSpaceFreedEvent.type, { id, kind: file.kind, names: gone.map((part) => part.name), bytes: total(gone).bytes }, id);
      return { gone, judged: Boolean(used && kept) };
    });
  }

  /** `drive.file.space.free`. */
  async function free(caller: Caller, id: string): Promise<FileSpaceFreed> {
    const { workspace, user } = caller;
    const { file, driveId } = await managed(caller, id);
    // A protected file's content is only changed from a browser approved for it (EN2), and this changes what its versions show.
    await access.guard(caller, id, "collaborate");
    await options.approvals?.assertUnlocked(workspace, id);
    await options.heldForReview?.(caller, id);
    await options.assertNoHold?.(caller, file, driveId);
    const found = await judge(workspace, id);
    const nothing = { id, removed: [], bytes: 0, judged: found.judged };
    if (!found.unused.length) return nothing;
    const taken = await repository.atomically(async (store) => {
      // What was asked before is asked again where it is true: under the lock the change is written in.
      await access.checkMove(store, caller, id, null, ["delete"]);
      await options.approvals?.assertUnlocked(workspace, id, store);
      const catalog = await store.catalog(workspace, [id]);
      const current = catalog.find((entry) => entry.id === id);
      if (!current) throw noFile();
      if (isTrashed(catalog, current)) throw inTrash();
      const kept = await inUse.kept(store, workspace, id, found.unused.map((part) => part.name));
      if (!kept) return undefined;
      const there = new Map((await store.parts(workspace, id)).map((part) => [part.name, part]));
      // Handed in again since it was listed, or taken and added anew: on its way into the content.
      const same = (part: StoredFilePart) => there.get(part.name)?.blob === part.blob && there.get(part.name)?.offeredAt === part.offeredAt;
      const names = found.unused.filter((part) => same(part) && !kept.names.has(part.name)).map((part) => part.name);
      return names.length ? store.freeParts(workspace, id, names, user, now()) : [];
    });
    if (!taken) return { ...nothing, judged: false };
    if (!taken.length) return nothing;
    const { gone, judged } = await settle(caller, id, taken.map((part) => part.name));
    return { id, removed: gone.map(partOf), bytes: total(gone).bytes, judged };
  }

  /** Ends the freeings a process ended in the middle of, with Drive's hourly sweep. Answers how many files it ended them for. */
  async function finish(at = now()): Promise<number> {
    let ended = 0;
    for (const { workspace, fileId } of await repository.unsettledFrees(at - UNSETTLED_AFTER, 100)) {
      try {
        // The workspace ends what a person began: the freed parts keep who that was.
        const caller: Caller = { workspace, user: SYSTEM_ACTOR.id, context: { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() } };
        const open = (await repository.freedParts(workspace, fileId)).filter((part) => part.blob && part.freedAt < at - UNSETTLED_AFTER);
        await settle(caller, fileId, open.map((part) => part.name));
        ended += 1;
      } catch (error) {
        options.onError?.(error, { workspace, id: fileId });
      }
    }
    return ended;
  }

  return { read, free, finish };
}

const totalSchema = (description: string) => ({
  type: "object", additionalProperties: false, required: ["count", "bytes"], description,
  properties: { count: { type: "integer", minimum: 0, description: "How many." }, bytes: { type: "integer", minimum: 0, description: "How many bytes they hold together." } },
}) as const;
const judgedSchema = (description: string) => ({ type: "boolean", description }) as const;

/** What a person does in a file's details, for programs. */
export function spaceCapabilities(space: Space, repository: FilesRepository): Capability[] {
  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
  const input = {
    type: "object", additionalProperties: false, required: ["id"],
    properties: { id: { type: "string", minLength: 1, description: "The id of the file, as drive.file.list gives it." } },
  } as const;
  const get: CapabilityDefinition = {
    ...base, id: fileSpaceOperations.get, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.file", target: "id" }],
    description: `Reads how much storage a file takes and how much of it only older versions of its content use, such as pictures that were taken out of a document. unused is what ${fileSpaceOperations.free} would remove now; waiting are parts whose bytes came lately and which no content has named yet, which it leaves alone. The content is read at this moment, so ask when you need it and not for many files. For the file's owner and its managers; a file in Trash is refused.`,
    input,
    output: {
      type: "object", additionalProperties: false, required: ["id", "bytes", "parts", "unused", "waiting", "judged"],
      properties: {
        id: { type: "string", description: "The file." },
        bytes: { type: "integer", minimum: 0, description: "The bytes the file takes of the storage: its content and its parts." },
        parts: totalSchema("Every part of the file: the pictures and other bytes it owns beside its content."),
        unused: totalSchema("The parts neither the current content nor an open draft uses: at most older versions do."),
        waiting: totalSchema("Parts nothing uses yet whose bytes came lately, which may still be on their way into the content."),
        judged: judgedSchema("Whether the app that owns the content could say which parts are in use. When false, unused is empty and freeing removes nothing."),
      },
    },
  };
  const free: CapabilityDefinition = {
    ...base, id: fileSpaceOperations.free, kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "drive.file", target: "id" }],
    description: `Frees a file's space: removes for good the parts, such as pictures, that neither its current content nor any open draft of it uses. The current content is unchanged. Older versions show those pictures as removed, also when one is restored, a picture's removal is undone or one cut earlier is pasted, and it cannot be undone: read ${fileSpaceOperations.get} first, and ask the person before you call this. A part added lately that no content has named yet stays. For the file's owner and its managers; a file in Trash, a locked file, a file under a legal hold and, for an agent, a document whose agent changes need review are refused. Answers the parts removed and how many bytes left the storage; nothing when the app that owns the content could not say what is in use (judged is false).`,
    input,
    output: {
      type: "object", additionalProperties: false, required: ["id", "removed", "bytes", "judged"],
      properties: {
        id: { type: "string", description: "The file." },
        removed: { type: "array", items: filePartSchema, description: "The parts removed, the oldest first." },
        bytes: { type: "integer", minimum: 0, description: "How many bytes they held together, which left the storage." },
        judged: judgedSchema("Whether the app that owns the content could say which parts are in use. When false, nothing was removed."),
      },
    },
  };
  const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
  return [
    { definition: get, run: (given: { id: string }, context: ExecutionContext) => space.read(callerOf(context), String(given.id)) } as Capability,
    {
      definition: free, availability: () => repository.readOnly ? readOnly : { state: "ready" as const },
      run: (given: { id: string }, context: ExecutionContext) => space.free(callerOf(context), String(given.id)),
    } as Capability,
  ];
}
