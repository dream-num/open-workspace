import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  CatalogError, DRAFT_REASONS, draftOperations, fileDraftSchema, fileEntrySchema, isDocument, isTrashed, PROTECTED_DRAFT,
  type DraftReason, type FileDraft, type WorkspaceFile,
} from "@open-workspace/core/files";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Caller } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { driveIdOf, type FilesAccess } from "./access.ts";
import type { Announce } from "./documents.ts";
import { stageParts } from "./parts.ts";
import type { PutNewFile } from "./projects.ts";
import type { FilesRepository, OwnedFile, StoredDraft } from "./repository.ts";
import type { DriveQuotaCheck } from "./storage-quota.ts";

/*
 * Drafts kept on a conflict (EN1; ENT-001, ENT-002). When an editor's save is refused because the file moved on, in
 * another tab or by another person, or saving keeps failing, the page hands what the person changed to Drive, which
 * keeps it beside the file for them alone: one draft per person and file, replaced by a newer one, gone with the file.
 * They compare it with the file, keep theirs (`discard`), keep theirs as a copy next to the original (`copy`), or take
 * it out as a file, which the page does only when the file's settings let them download it.
 *
 * Keeping a draft needs the file's read access, not its edit access: someone whose edit access was taken while they
 * worked still gets their work back, which is what ENT-002 means by "whoever may take it". A copy needs what a copy of
 * the file needs. A protected file keeps no draft, on the server or in the browser (ENT-025).
 */

/** How many characters of a draft's text a card shows. */
const PREVIEW = 1000;
/** The most drafts one person keeps in an organization; the oldest beyond it go. */
const MOST_DRAFTS = 200;

const draftEvent = (type: string, description: string, properties: Record<string, unknown>) =>
  ({ type, version: 1, description, resource: "drive.file", data: { type: "object" as const, required: Object.keys(properties), properties } });

/** What drafts tell the rest of the workspace. An event names the file and why, never what the draft holds. */
export const draftEvents = [
  draftEvent("files.draft.kept", "A person's unsaved changes to a file were kept as their draft beside it, after a conflict or a failed save. Only that person sees it.",
    { id: { type: "string", description: "The file." }, kind: { type: "string", description: "The file's kind." }, reason: { enum: DRAFT_REASONS, description: "conflict or failed." } }),
  draftEvent("files.draft.removed", "A person's draft of a file went: they kept the file as it is, or kept their changes as a copy, named by `copy`.",
    { id: { type: "string", description: "The file." }, copy: { type: ["string", "null"], description: "The copy made from the draft, or null when the draft was discarded." } }),
];

export interface DraftsOptions {
  repository: FilesRepository;
  putNewFile: PutNewFile;
  access: FilesAccess;
  announce: Announce;
  /** A file of the organization the caller may do `action` to, or a refusal. */
  allowed(caller: Caller, id: string, action: "read" | "duplicate"): Promise<OwnedFile & { driveId?: string }>;
  /** Where something made from a file goes: next to it, or at the top of the caller's files. */
  besides(caller: Caller, source: OwnedFile): Promise<string | null>;
  /** Records that a copy of a file's content left the workspace (ENT-013). */
  taken(caller: Caller, file: string): Promise<void>;
  /** Enforces organization/group document creation policy outside any write transaction (DOCM-001). */
  checkCreation?(caller: Caller, kind: string): Promise<void>;
  /** Enforces pooled storage quotas for draft saves and draft copies into shared drives (BP26). */
  checkQuota?: DriveQuotaCheck;
  /** Where the bytes of parts are, and what removes committed bytes no row names: a copy takes the original's parts along (OD1). */
  blobs?: BlobStorage;
  release?(keys: string[]): Promise<void>;
}

export function draftsOf(options: DraftsOptions) {
  const { repository, putNewFile, access, announce, allowed, besides, taken } = options;
  const viewOf = (draft: StoredDraft, file: WorkspaceFile, withContent = false): FileDraft => ({
    fileId: draft.fileId, name: file.name, kind: file.kind, reason: draft.reason, ...(draft.base !== undefined ? { base: draft.base } : {}),
    keptAt: draft.keptAt, size: draft.body.length, ...(draft.preview ? { preview: draft.preview } : {}),
    ...(withContent ? { content: JSON.parse(draft.body) as unknown } : {}),
  });
  /** An editor's file the caller may still read, in the organization, not in Trash; refused otherwise. */
  async function readable(caller: Caller, id: string) {
    const file = await allowed(caller, id, "read");
    if (!isDocument(file.kind)) throw new WorkspaceError("invalid_input", "Only an editor's file keeps a draft.");
    if (isTrashed(await repository.catalog(caller.workspace), file)) throw new CatalogError("The file is in Trash.");
    return file;
  }
  /** A protected file keeps nothing of its content outside an approved browser's open editor (ENT-025). */
  async function unprotected(caller: Caller, id: string) {
    if (await access.isProtected(caller.workspace, id)) throw new WorkspaceError("forbidden", PROTECTED_DRAFT);
  }

  async function keep(caller: Caller, input: { id: string; content: unknown; preview?: string; base?: number; reason?: DraftReason }) {
    const file = await readable(caller, input.id);
    await unprotected(caller, file.id);
    if (input.content === undefined || input.content === null) throw new WorkspaceError("invalid_input", "A draft holds the editor's content.");
    const body = JSON.stringify(input.content);
    const existing = await repository.draft(caller.workspace, file.id, caller.user);
    const prevBytes = existing ? Buffer.byteLength(existing.body, "utf8") : 0;
    const nextBytes = Buffer.byteLength(body, "utf8");
    await options.checkQuota?.(caller, { owner: caller.user }, Math.max(0, nextBytes - prevBytes), "write");
    const draft: StoredDraft = {
      fileId: file.id, owner: caller.user, body, preview: (input.preview ?? "").slice(0, PREVIEW),
      reason: input.reason ?? "conflict", ...(input.base !== undefined ? { base: input.base } : {}), keptAt: Date.now(),
    };
    await repository.atomically(async (inside) => {
      await inside.putDraft(caller.workspace, draft);
      // A person keeps their newest drafts; the oldest beyond the limit go, as a browser's own recovery copies would.
      const mine = await inside.drafts(caller.workspace, caller.user);
      for (const old of mine.slice(MOST_DRAFTS)) await inside.removeDraft(caller.workspace, old.fileId, caller.user);
      await announce(caller, "files.draft.kept", { id: file.id, kind: file.kind, reason: draft.reason }, file.id);
    });
    return viewOf(draft, file);
  }

  /** The caller's drafts of files they may still read; one file's when `id` is given. */
  async function list(caller: Caller, id?: string) {
    const { views } = await access.visible(caller);
    const byId = new Map(views.map((view) => [view.id, view]));
    const mine = id ? [await repository.draft(caller.workspace, id, caller.user)].filter((draft) => draft !== undefined) : await repository.drafts(caller.workspace, caller.user);
    return mine.flatMap((draft) => {
      const file = byId.get(draft.fileId);
      return file && !isTrashed(views, file) ? [viewOf(draft, file)] : [];
    });
  }

  async function get(caller: Caller, id: string) {
    const file = await readable(caller, id);
    await unprotected(caller, file.id);
    const draft = await repository.draft(caller.workspace, file.id, caller.user);
    if (!draft) throw new WorkspaceError("not_found", "You have no draft of this file.");
    // Read by a program, a draft is a copy of the file's content that leaves, as drive.file.read's is. The page shows it
    // beside the file to compare, which leaves nothing.
    if (caller.context?.channel !== "page") {
      if (file.driveId) await access.check(caller, file.id, "download");
      await taken(caller, file.id);
    }
    return viewOf(draft, file, true);
  }

  async function discard(caller: Caller, id: string) {
    const file = await allowed(caller, id, "read");
    return repository.atomically(async (inside) => {
      const removed = await inside.removeDraft(caller.workspace, file.id, caller.user);
      if (removed) await announce(caller, "files.draft.removed", { id: file.id, copy: null }, file.id);
      return { fileId: file.id, removed };
    });
  }

  /** Keeps the caller's draft as a new file next to the original, with the draft as its content; the draft goes. */
  async function copy(caller: Caller, id: string, name?: string) {
    await readable(caller, id);
    const original = await allowed(caller, id, "duplicate");
    await unprotected(caller, id);
    // A draft kept as a copy is a whole copy: protected parts the caller does not pass keep it from them (PP1).
    await access.partsPassed(caller, id);
    const draft = await repository.draft(caller.workspace, id, caller.user);
    if (!draft) throw new WorkspaceError("not_found", "You have no draft of this file.");
    const parentId = await besides(caller, original);
    const title = (name ?? "").trim() || `${original.name} (my changes)`;
    const newId = randomUUID();
    const now = Date.now();
    const entry: WorkspaceFile = { id: newId, kind: original.kind, name: title, parentId, createdAt: now, modifiedAt: now, savedAt: now, preview: draft.preview };
    if (entry.kind !== "project") await options.checkCreation?.(caller, entry.kind);
    const sourceParts = options.blobs ? await repository.parts(caller.workspace, id) : [];
    const partBytes = sourceParts.reduce((sum, part) => sum + part.size, 0);
    if (options.checkQuota) {
      const catalog = parentId ? await repository.catalog(caller.workspace, [parentId]) : [];
      const targetEntry = catalog.find((item) => item.id === parentId);
      const targetDriveId = targetEntry ? (targetEntry.kind === "project" ? targetEntry.id : driveIdOf(catalog, targetEntry.id)) : undefined;
      if (targetDriveId) {
        await options.checkQuota(caller, { driveId: targetDriveId }, Buffer.byteLength(draft.body, "utf8") + partBytes, "move");
      } else if (partBytes > 0) {
        // In its person's own storage the draft's body counted already when it was kept. The parts did not: they are
        // new bytes of the copy's, asked of the quota as a copy of the file asks them.
        await options.checkQuota(caller, { parentId }, partBytes, "copy");
      }
    }
    // The draft is the original's content as its person changed it, so it names the original's parts: the copy owns
    // copies of them, as a copy of the file does.
    const staged = options.blobs && sourceParts.length
      ? await stageParts({ blobs: options.blobs, workspace: caller.workspace, source: sourceParts, sourceId: id, target: newId, by: caller.user })
      : undefined;
    try {
      await repository.atomically(async (inside) => {
        await access.checkMove(inside, caller, id, parentId, ["duplicate"]);
        const current = await inside.draft(caller.workspace, id, caller.user);
        if (!current || current.keptAt !== draft.keptAt) throw new WorkspaceError("conflict", "The draft changed while it was being copied. Try again.");
        await putNewFile(inside, caller, entry);
        await inside.putContent(caller.workspace, newId, { kind: "snapshot", body: draft.body });
        await staged?.commit(inside);
        await inside.removeDraft(caller.workspace, id, caller.user);
        await announce(caller, "files.file.created", { id: newId, kind: entry.kind, name: entry.name, parentId }, newId);
        await announce(caller, "files.draft.removed", { id, copy: newId }, id);
      });
    } catch (error) {
      if (staged) await options.release?.(staged.keys);
      throw error;
    }
    return (await access.view(caller, newId))!;
  }

  const fileId: JsonSchema = { type: "string", description: "The id of the file, as drive.file.list gives it." };
  const draftOutput = fileDraftSchema as unknown as JsonSchema;
  const base = { version: 1, module: "drive", channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
  const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
  const command = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] } } as const;
  const run = <Input>(definition: CapabilityDefinition, body: (input: Input, caller: Caller) => Promise<unknown>): Capability => ({
    definition, run: (input: Input, context: ExecutionContext) => body(input, callerOf(context)),
    // A store that only reads keeps nothing new.
    availability: () => definition.kind === "command" && repository.readOnly ? { state: "unsupported", reason: "The store this workspace keeps its files in only reads." } : { state: "ready" },
    // A copy kept for an idempotency key is shown again only to whoever may still read it.
    ...(definition.id === draftOperations.copy ? { authorizeResult: async (_input: Input, context: ExecutionContext, output: unknown) => {
      await access.check(callerOf(context), (output as { id: string }).id, "read");
    } } : {}),
  } as Capability);

  const capabilities: Capability[] = [
    run<{ id: string; content: unknown; preview?: string; base?: number; reason?: DraftReason }>({
      ...command, id: draftOperations.keep, idempotent: true,
      acts: [{ act: "edit", resource: "drive.draft" }],
      description: "Keeps the caller's unsaved changes to a file as their draft beside it (ENT-001, ENT-002): what an editor holds when a save was refused because the file moved on, or saving kept failing. Needs read access to the file; one draft per person and file, a newer one replaces it, and only its person sees it. A protected file keeps no draft. Answers with the draft, without its content.",
      input: {
        type: "object", required: ["id", "content"], additionalProperties: false,
        properties: {
          id: fileId,
          content: { description: "The editor's content: for the Office editors, the Univer snapshot the editor saves." },
          preview: { type: "string", description: "A few lines of its text, for a card." },
          base: { type: "number", description: "The revision of the file's content the changes were made from, when known." },
          reason: { enum: DRAFT_REASONS, description: "conflict (the default): the file moved on; failed: saving kept failing." },
        },
        examples: [{ id: "sheet-1", content: { id: "sheet-1", sheets: {} }, reason: "conflict" }],
      },
      output: draftOutput,
    }, (input, caller) => keep(caller, input)),
    run<{ id?: string }>({
      ...query, id: draftOperations.list,
      acts: [{ act: "read", resource: "drive.draft" }],
      description: "Lists the caller's drafts: unsaved changes kept beside files after a conflict or a failed save, newest first, of files they may still read. Each names the file, why it was kept, when, and its size, without its content. With an id, only that file's draft, or none.",
      input: { type: "object", additionalProperties: false, properties: { id: { ...fileId, description: "Only this file's draft." } } },
      output: { type: "array", items: draftOutput },
    }, ({ id }, caller) => list(caller, id)),
    run<{ id: string }>({
      ...query, id: draftOperations.get,
      acts: [{ act: "read", resource: "drive.draft" }],
      description: "Reads the caller's draft of a file with its content, the editor's snapshot as it was kept, to compare it with the file. Needs read access to the file, and for a program what reading the file's content needs; a program's read is recorded in the audit as a download. A protected file has no draft.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: fileId } },
      output: draftOutput,
    }, ({ id }, caller) => get(caller, id)),
    run<{ id: string }>({
      ...command, id: draftOperations.discard, idempotent: true,
      acts: [{ act: "delete", resource: "drive.draft" }],
      description: "Discards the caller's draft of a file: they keep the file as it is now. Answers whether there was a draft. Running it again changes nothing.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: fileId } },
      output: { type: "object", required: ["fileId", "removed"], properties: { fileId: { type: "string", description: "The file." }, removed: { type: "boolean", description: "Whether a draft was there to discard." } } },
    }, ({ id }, caller) => discard(caller, id)),
    run<{ id: string; name?: string }>({
      ...command, id: draftOperations.copy, idempotent: false,
      acts: [{ act: "copy", resource: "drive.draft" }],
      description: "Keeps the caller's draft of a file as a copy: a new file next to the original (at the top of their files when they may not add to its folder) with the draft as its content, named \"<name> (my changes)\" unless a name is given. The draft goes. Needs what copying the file needs. Answers with the new file.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: { id: fileId, name: { type: "string", description: "The copy's name." } },
      },
      output: fileEntrySchema as unknown as JsonSchema,
    }, ({ id, name }, caller) => copy(caller, id, name)),
  ];
  return { keep, list, get, discard, copy, capabilities };
}
