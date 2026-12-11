import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  filePartNames, filePartOperations, filePartSchema, filePartsRemovedEvent, type FilePartsCleaned, type FilePartsRemovedReason,
} from "@open-workspace/core/file-parts";
import { contentRevision, isTrashed } from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller, type UsedParts } from "@open-workspace/server-core/documents";
import { token } from "@open-workspace/server-core/module";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { FileApprovalService } from "./approvals.ts";
import type { Announce } from "./documents.ts";
import { partOf } from "./parts.ts";
import type { FilesRepository, OwnedFile, StoredContent, StoredFilePart } from "./repository.ts";

/*
 * Which parts a file's content uses, and the removal of the ones nothing uses (OD2; the owner's decision of
 * 2026-12-10 on issue #1287; the contract is platform/core/src/file-parts.ts and the documents port).
 *
 * Dropped by the owner on 2026-12-11: parts are removed only with their file, and a file's space is freed by a
 * person's choice in OD2's fourth step, with nothing declared on every save. This code reached main afterwards. No
 * editor declares its parts, so it judges no file and removes nothing; whether it stays, as the base of the fourth
 * step or not at all, is the owner's to settle.
 *
 * - Drive never reads content. Whoever saves it says which parts that version uses: the page in the body of its
 *   save, a server module with `SavedContent.parts`. A save that says nothing changes nothing here.
 * - A part is in use while the current content or a kept version names it. Drive keeps only a file's current
 *   content, so an earlier version is kept only when the module that owns the content says it can restore it
 *   (`earlierVersions: "kept"`), until that module says it no longer can (`releasePartVersions`). The names in use
 *   are the rows of `file_part_uses`: a name is there for as long as a kept version names it.
 * - A part nothing names is marked (`unusedSince`), in the transaction that made it so: the save that stopped naming
 *   it, the release of the versions that named it, or its own arrival before any save names it. A save that names it
 *   again takes the mark away. Once the organization's period of grace has passed since the mark, the worker removes
 *   the part and its bytes leave the storage; `drive.file.part.clean` removes at once what a save left unused.
 * - Never guess. A file whose content never declared its parts loses none. Nor does a file whose content was written
 *   since its last declaration by something that said nothing of parts (`undeclaring`, below, sees to every way
 *   content is written), a file someone keeps a draft of (drafts.ts:
 *   content Drive keeps that may name any of its parts, and that becomes a file with them), a file in Trash, a
 *   locked file or a file under a legal hold: their marks wait.
 * - Every removal asks the rule again in the transaction that removes, under the lock every save of the file is
 *   written in: a part a save named a moment before is not removed, and a save cannot name a part while it is being
 *   removed without finding it gone.
 */

/** What a save says of the parts its content uses, once it has been read: the names, each once. */
export interface DeclaredParts {
  names: string[];
  /** A server module's word that it can still restore the versions it saved before; the page cannot give it. */
  earlierVersions?: "kept";
}

/** The file a declaration is made for, as the save that carries it leaves it. */
export interface DeclaredFor {
  fileId: string;
  /** The revision of the content being saved. */
  revision: number;
  /** The revision of the content this save replaces; absent for a file made with its content. */
  replaced?: number;
  /** Who saves. */
  by: string;
  /** Whether the page's save declares, which never says what a module keeps. */
  fromPage?: boolean;
}

export interface UnusedPartsOptions {
  /** The repository whose transactions remove the bytes a change stops naming (blobs.ts, `releasing`). */
  repository: FilesRepository;
  access: FilesAccess;
  announce: Announce;
  /** The most parts one file may own, for the caller's organization: the most names one declaration holds, unless the file owns more. */
  maxNames(caller: Caller): Promise<number>;
  /** How long a part stays after it was marked as unused, for an organization, in milliseconds. */
  grace(workspace: string): Promise<number>;
  /** Whether a legal hold keeps everything of the file (BP21): asked outside Drive's transaction. */
  held?(context: ExecutionContext, file: OwnedFile, driveId: string | undefined): Promise<{ holdId?: string; reason: string } | undefined>;
  /** A locked file changes in nothing (BP55): `clean` is refused for it. */
  approvals?: Pick<FileApprovalService, "assertUnlocked">;
  onError?(error: unknown, file: { workspace: string; id: string }): void;
  now?: () => number;
}

export type UnusedParts = ReturnType<typeof unusedPartsOf>;

/**
 * The worker's pass over unused parts, for whatever runs it beside Drive's own hourly timer: an operator's command,
 * or a test that cannot wait thirty days. `at` is the time the pass takes as now.
 */
export interface UnusedPartsSweep { sweep(at?: number): Promise<{ files: number; parts: number; bytes: number }> }
export const UNUSED_PARTS_SWEEP = token<UnusedPartsSweep>("drive.unused-parts-sweep", "the removal of the parts of files that no content has used for the period of grace");

/**
 * The revision of a declaration whose file's content was written since by something that said nothing of parts. No
 * content has it, so the declaration is never believed again, and the next save that declares counts what it leaves
 * unused from itself.
 */
export const UNKNOWN_REVISION = -1;

/** Whether two contents of a file are the same, whatever else a row says of them (verify.ts adds a SHA-256). */
const sameContent = (left: StoredContent, right: StoredContent) =>
  left.kind === right.kind && (left.body ?? null) === (right.body ?? null) && (left.blob ?? null) === (right.blob ?? null);

/**
 * The repository, with every write of a file's content that says nothing of parts making the file's declaration
 * unknown (OD2). A declaration holds for the content revision it was made for, so a write that moves the revision
 * (a save, a mirror, bytes put into an upload) leaves it behind by itself. This is for the writes that keep the
 * revision: an imported snapshot, which keeps the file's dates; bytes put into an editor's file; a mirror within the
 * millisecond of the save before; and any way of writing content added later. A save that declares writes its
 * declaration after its content, in the same transaction, which replaces what this wrote. Writing the content that
 * was there again changes nothing.
 */
export function undeclaring(repository: FilesRepository): FilesRepository {
  const wrap = (store: FilesRepository): FilesRepository => ({
    ...store,
    async putContent(workspace, id, content) {
      const declared = await store.partDeclaration(workspace, id);
      const before = declared && declared.revision !== UNKNOWN_REVISION ? await store.content(workspace, id) : undefined;
      await store.putContent(workspace, id, content);
      if (!declared || declared.revision === UNKNOWN_REVISION || (before && sameContent(before, content))) return;
      const file = (await store.catalog(workspace, [id])).find((entry) => entry.id === id);
      if (file && contentRevision(file) !== declared.revision) return;
      await store.putPartDeclaration(workspace, { ...declared, revision: UNKNOWN_REVISION });
    },
    atomically: (change) => store.atomically((inside) => change(wrap(inside))),
    checklistTransaction: store.checklistTransaction && ((change) => store.checklistTransaction!((inside) => change(wrap(inside)))),
  });
  return wrap(repository);
}

const invalid = (message: string, detail?: Record<string, string | number>) => new WorkspaceError("invalid_input", message, detail ? { detail } : {});
const noFile = () => new WorkspaceError("not_found", "There is no such file.");
const inTrash = () => new WorkspaceError("conflict", "The file is in Trash. Restore it to reach its parts.", { detail: { reason: "trashed" } });

/** The workspace doing its own work in an organization: the removal after the period of grace is nobody's request. */
const systemIn = (workspace: string): Caller => ({
  workspace, user: SYSTEM_ACTOR.id,
  context: { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() },
});

export function unusedPartsOf(options: UnusedPartsOptions) {
  const { repository, access, announce } = options;
  const now = options.now ?? Date.now;

  /**
   * Reads what a save says of its parts, before the save's transaction: each name once, each a name a part could
   * have, and no more of them than a file may own parts. A list that is none refuses the save whole, so that
   * content is never kept beside a list Drive could not read. The limit is for adding parts: a file that owns more
   * than it now allows, because an administrator lowered it since, is still saved naming every part it owns.
   */
  async function read(caller: Caller, given: UsedParts | { names: unknown } | undefined, fileId?: string): Promise<DeclaredParts | undefined> {
    if (given === undefined) return undefined;
    // The page's rule and the server's are one (platform/core/src/file-parts.ts).
    const names = filePartNames(given.names);
    if (!names) throw invalid("The parts a save declares are a list of part names, as the file's parts are listed.", { reason: "parts_not_names" });
    let limit = await options.maxNames(caller);
    if (names.length > limit && fileId !== undefined) limit = Math.max(limit, (await repository.partTotals(caller.workspace, fileId)).count);
    if (names.length > limit) throw invalid(`A save declares at most ${limit} parts, the most a file here owns.`, { reason: "too_many_parts", limit });
    const earlier = (given as UsedParts).earlierVersions;
    if (earlier !== undefined && earlier !== "kept") throw invalid("earlierVersions is \"kept\" or left out.");
    return { names, ...(earlier ? { earlierVersions: earlier } : {}) };
  }

  /**
   * Keeps what a save declares, in the save's transaction, and marks what it leaves unused.
   *
   * Earlier versions stay kept only on a server module's word. The page cannot give it and cannot take it back: its
   * save on a file whose versions a module keeps adds its names and releases none, so that a page, or a program
   * saving as one, never makes a part unused that the module's history still names.
   */
  async function declare(store: FilesRepository, workspace: string, target: DeclaredFor, declared: DeclaredParts, at = now()) {
    const { fileId, revision } = target;
    const before = await store.partDeclaration(workspace, fileId);
    const keeps = target.fromPage ? before?.keepsVersions === true : declared.earlierVersions === "kept";
    // Without kept versions only this version's names stay, whatever revision the earlier ones were declared for.
    if (!keeps) await store.releasePartUses(workspace, fileId, Number.MAX_SAFE_INTEGER);
    await store.usePartNames(workspace, fileId, revision, declared.names);
    await store.putPartDeclaration(workspace, {
      fileId, revision, keptFrom: keeps ? Math.min(before?.keptFrom ?? revision, revision) : revision, keepsVersions: keeps, declaredBy: target.by, declaredAt: at,
    });
    // A save in between that said nothing of parts may have used any of them: what is unused now is unused from now.
    const unseen = before !== undefined && target.replaced !== undefined && before.revision !== target.replaced;
    await store.markUnusedParts(workspace, fileId, at, unseen);
  }

  /**
   * After a part was added, or its bytes handed in again, in that transaction: a part no kept version names is
   * unused from this moment, so an upload on its way into a document has the whole period of grace to be named by a
   * save. The mark is later than the file's declaration, which is how `clean` knows that no save has judged it.
   */
  async function arrived(store: FilesRepository, workspace: string, fileId: string, name: string) {
    const declared = await store.partDeclaration(workspace, fileId);
    if (!declared) return;
    await store.markUnusedParts(workspace, fileId, Math.max(now(), declared.declaredAt + 1), [name]);
  }

  /**
   * A copy of a file whose content is the source's current content starts with what that content declared, in the
   * copy's transaction: the names the current version uses, and no earlier version, since a copy has none. The
   * parts the copy took along that this version does not name are unused in the copy from now. A source that never
   * declared, or whose content was saved since without saying, gives the copy nothing to go by: it stays undeclared.
   */
  async function inherit(store: FilesRepository, workspace: string, source: OwnedFile | { id: string; savedAt?: number; createdAt: number }, copy: { id: string; savedAt?: number; createdAt: number }, by: string) {
    const declared = await store.partDeclaration(workspace, source.id);
    if (!declared || declared.revision !== (source.savedAt ?? source.createdAt)) return;
    const names = (await store.partUses(workspace, source.id)).filter((use) => use.revision === declared.revision).map((use) => use.name);
    await declare(store, workspace, { fileId: copy.id, revision: copy.savedAt ?? copy.createdAt, by }, { names });
  }

  /**
   * The documents port's `releasePartVersions`: the content's owner no longer keeps what it saved before `before`.
   * The current content is always kept.
   */
  async function release(workspace: string, fileId: string, before: number): Promise<void> {
    if (!Number.isFinite(before)) throw invalid("before is a content revision: the time of a save, in milliseconds.");
    await repository.atomically(async (store) => {
      const declared = await store.partDeclaration(workspace, fileId);
      if (!declared) return;
      const from = Math.min(before, declared.revision);
      if (from <= declared.keptFrom) return;
      const at = Math.max(now(), declared.declaredAt);
      // A part added since the last save was judged by no save, and a release judges only what the released versions
      // named: such a part stays marked later than the judgment, so that `clean` leaves it as it did before.
      const arriving = (await store.parts(workspace, fileId))
        .filter((part) => part.unusedSince !== undefined && part.unusedSince > declared.declaredAt && part.unusedSince <= at).map((part) => part.name);
      await store.releasePartUses(workspace, fileId, from);
      // The owner of the content spoke again: what it left unused is judged, as by a save.
      await store.putPartDeclaration(workspace, { ...declared, keptFrom: from, declaredAt: at });
      await store.markUnusedParts(workspace, fileId, at);
      if (arriving.length) await store.markUnusedParts(workspace, fileId, at + 1, arriving);
    });
  }

  /**
   * Removes the parts of a file that are marked at or before `until`, in one transaction, and tells of them. The
   * rule is asked again here, under the lock a save is written in: the marks are brought in line with what the kept
   * versions name first, so a part a save named since is not among them. Answers nothing removed for a file that
   * must not be judged now; `refuse` makes the reasons a person can act on refusals instead.
   */
  async function removeFrom(caller: Caller, fileId: string, until: number | "judged", reason: FilePartsRemovedReason, inside?: (store: FilesRepository) => Promise<void>, refuse = false): Promise<StoredFilePart[]> {
    const { workspace } = caller;
    return repository.atomically(async (store) => {
      await inside?.(store);
      const catalog = await store.catalog(workspace, [fileId]);
      const file = catalog.find((entry) => entry.id === fileId);
      if (!file) { if (refuse) throw noFile(); return []; }
      // Trash keeps everything a restored file has; what is unused then goes after the file is restored.
      if (isTrashed(catalog, file)) { if (refuse) throw inTrash(); return []; }
      // A locked file changes in nothing until it is unlocked (BP55).
      if ((await store.fileLock(workspace, fileId))?.locked) return [];
      const declared = await store.partDeclaration(workspace, fileId);
      // Never guess: a file that never declared, or whose content was saved since by something that said nothing.
      if (!declared || declared.revision !== contentRevision(file)) return [];
      // Nor while a person's draft is kept beside it: Drive keeps that content too, and a copy of it takes the parts.
      if (await store.draftKept(workspace, fileId)) return [];
      const at = now();
      await store.markUnusedParts(workspace, fileId, at);
      const limit = until === "judged" ? declared.declaredAt : until;
      const unused = (await store.parts(workspace, fileId)).filter((part) => part.unusedSince !== undefined && part.unusedSince <= limit);
      if (!unused.length) return [];
      const removed = await store.removeParts(workspace, fileId, unused.map((part) => part.name));
      if (removed.length) {
        await announce(caller, filePartsRemovedEvent.type,
          { id: fileId, kind: file.kind, reason, names: removed.map((part) => part.name), bytes: removed.reduce((sum, part) => sum + part.size, 0) }, fileId);
      }
      return removed;
    });
  }

  /** The file with whether a legal hold keeps it, asked outside the transaction that removes. */
  async function heldFile(caller: Caller, fileId: string) {
    const catalog = await repository.catalog(caller.workspace, [fileId]);
    const file = catalog.find((entry) => entry.id === fileId);
    const hold = file && caller.context ? await options.held?.(caller.context, file, driveIdOf(catalog, fileId)) : undefined;
    return { file, hold };
  }

  /**
   * `drive.file.part.clean`: removes at once the parts the file's content left unused, for whoever may delete the
   * file for good, which is its owner and its managers. It removes what a save, or the content's owner releasing
   * versions, judged unused. A part added since has not been judged by any save: an upload on its way into the
   * document is left alone, and goes after the period of grace if no save ever names it.
   */
  async function clean(caller: Caller, fileId: string): Promise<FilePartsCleaned> {
    await access.check(caller, fileId, "delete");
    const { file, hold } = await heldFile(caller, fileId);
    if (!file) throw noFile();
    if (hold) {
      throw new WorkspaceError("forbidden", `Nothing can be removed from this file: ${hold.reason}`, { detail: { reason: "LEGAL_HOLD", ...(hold.holdId ? { holdId: hold.holdId } : {}), fileId } });
    }
    await options.approvals?.assertUnlocked(caller.workspace, fileId);
    const removed = await removeFrom(caller, fileId, "judged", "cleaned", async (store) => {
      // What was asked before is asked again where it is true: under the lock the removal is written in.
      await access.checkMove(store, caller, fileId, null, ["delete"]);
      await options.approvals?.assertUnlocked(caller.workspace, fileId, store);
    }, true);
    return { id: fileId, removed: removed.map(partOf), bytes: removed.reduce((sum, part) => sum + part.size, 0) };
  }

  /**
   * The worker's pass: in every organization, the parts marked longer ago than its period of grace go, file by file,
   * each in a transaction of its own. A file that cannot be judged now keeps its marks for a later pass. Every
   * machine that runs the worker may pass at once: what one removed the other finds gone.
   */
  async function sweep(at = now()): Promise<{ files: number; parts: number; bytes: number }> {
    const done = { files: 0, parts: 0, bytes: 0 };
    for (const workspace of await repository.workspacesWithUnusedParts()) {
      const before = at - Math.max(0, await options.grace(workspace));
      let after = "";
      for (;;) {
        const ids = await repository.filesWithUnusedParts(workspace, before, 100, after);
        if (!ids.length) break;
        after = ids[ids.length - 1];
        for (const id of ids) {
          try {
            const caller = systemIn(workspace);
            if ((await heldFile(caller, id)).hold) continue;
            const removed = await removeFrom(caller, id, before, "expired");
            if (!removed.length) continue;
            done.files += 1;
            done.parts += removed.length;
            done.bytes += removed.reduce((sum, part) => sum + part.size, 0);
          } catch (error) {
            // One file that cannot be cleaned now does not keep the others waiting.
            options.onError?.(error, { workspace, id });
          }
        }
      }
    }
    return done;
  }

  return { read, declare, arrived, inherit, release, clean, sweep };
}

/** What programs do about unused parts: remove a file's at once. Its rules are `clean`'s, above. */
export function unusedPartCapabilities(unused: UnusedParts, repository: FilesRepository): Capability[] {
  const clean: CapabilityDefinition = {
    id: filePartOperations.clean, version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false,
    kind: "command", effect: "destructive", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "drive.file", target: "id" }],
    description: `Belongs to the automatic removal of unused parts, which the owner dropped: parts are removed only with their file. It acts only on a file whose content declared which parts it uses, and no editor declares, so it removes nothing today. Removes at once the parts of a file that nothing uses any more: bytes the file owns beside its content, such as a picture that was taken out of a document, which neither the current content nor a version kept for restoring names. They are removed for good and leave the file's storage. Without this they go by themselves after the organization's period of grace, 30 days unless an administrator changed it; ${filePartOperations.list} shows them with unusedSince. A part in use is never removed, nor a part added since the content was last saved; a file whose content never said which parts it uses loses none, and a file someone keeps a draft of after a conflict loses none until that draft goes. For the file's owner and its managers; a file in Trash, a locked file and a file under a legal hold are refused. Answers the parts removed and how many bytes they held.`,
    input: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: { type: "string", description: "The id of the file, as drive.file.list gives it." } },
    },
    output: {
      type: "object", additionalProperties: false, required: ["id", "removed", "bytes"],
      properties: {
        id: { type: "string", description: "The file." },
        removed: { type: "array", items: filePartSchema, description: "The parts removed, the oldest first." },
        bytes: { type: "integer", description: "How many bytes they held together, which left the file's storage." },
      },
    },
  };
  const readOnly = { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } as const;
  return [{
    definition: clean,
    availability: () => repository.readOnly ? readOnly : { state: "ready" as const },
    run: (input: { id: string }, context: ExecutionContext): Promise<FilePartsCleaned> => unused.clean(callerOf(context), String(input.id)),
  } as Capability];
}
