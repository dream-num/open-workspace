import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileLockRefusalMessage } from "@open-workspace/core/drive-approvals";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { agentPage, type DocumentReviewSetting, type DocumentReviewUpdate, type DocumentWorktree, type ReviewLimit, type WorktreeParty, type WorktreePreview } from "@open-workspace/core/office-review";
import { agentCall } from "@open-workspace/server-core/agents";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Collaboration } from "../collaboration.ts";
import { officeEvents } from "../tools/events.ts";
import { reviewLimits, type WorktreeEngine } from "./engine.ts";
import { isNotOffered } from "./holds.ts";
import type { DocumentReviewRecord, ReviewRepository, WorktreeRecord } from "./records.ts";

/*
 * "Agent changes need review" (AP5; AGP-050 to AGP-053, decision 0069 item 8): a document's setting, where an
 * agent's change goes while it is on, and what may be done to a worktree by whom.
 *
 * The rules are the workspace's and are all here. The setting is changed by a person who manages the document, its
 * owner or a shared drive's manager, never by edit access and never by an agent, since an agent that could turn it
 * off would review itself. With it on, a change by anything that is not a person acting as themselves is written to
 * that author's worktree of the document: one per author and task, kept until it is submitted. An agent submits; a
 * person who manages the document, or a reviewer its setting names, reviews and merges, and needs to be allowed to
 * edit the document at that moment. Nothing merges on its own.
 *
 * A worktree's content is the Univer SDK's Worktree service's (engine.ts). Without it there is nowhere to keep a
 * change apart, so the setting cannot be turned on and says why.
 */

/** The kinds of document the setting is shown for. PDF is among them so that it can say why it is off (AGP-050). */
export const reviewKinds = ["sheet", "doc", "smartdoc", "slide", "base", "board", "pdf"];

export const reviewEvents = {
  changed: "office.review.changed",
  created: "office.worktree.created",
  submitted: "office.worktree.submitted",
  reviewed: "office.worktree.reviewed",
  merged: "office.worktree.merged",
  discarded: "office.worktree.discarded",
} as const;

export interface ReviewOptions {
  repository: ReviewRepository;
  documents: Documents;
  collaboration: Collaboration | undefined;
  engine: WorktreeEngine | undefined;
  /** Whether the organization offers worktrees (AGP-050, control 1). */
  offered(workspace: string): Promise<boolean>;
  holds: DocumentReview["holds"];
  /** Whether the deployment has no accounts, so that a program is the one local person and cannot be told apart. */
  unattributed?: boolean;
  events?: Events;
  audit?: AuditRepository;
  now?: () => number;
}

const WORKTREE = "office.worktree";

/** The acting identity and what it came through, as one key (AGP-003). */
export const authorOf = ({ actor, delegation }: ExecutionContext) =>
  [`${actor.kind}:${actor.id}`, ...(actor.agent ? [`agent:${actor.agent.id}`] : []), ...(delegation ? [`app:${delegation.client}`] : [])].join("|");
const partyOf = ({ actor, delegation }: ExecutionContext): WorktreeParty => ({
  id: actor.id, name: actor.name, kind: actor.kind,
  ...(actor.agent ? { agent: { id: actor.agent.id, name: actor.agent.name } } : {}),
  ...(delegation ? { app: { client: delegation.client, name: delegation.name } } : {}),
});
/** A mention's task keeps a worktree of its own; other work of an author shares the author's open one. */
const scopeOf = (context: ExecutionContext) => context.delegation?.task ?? "";

/** Whether the caller may merge a worktree of `file` now: a person who may edit the document and manages it or is one of its reviewers. */
export async function mayMerge(documents: Documents, context: ExecutionContext, file: string, setting: DocumentReviewRecord | undefined) {
  if (agentCall(context) || !await documents.allowed(callerOf(context), file, "edit")) return false;
  return Boolean(setting?.reviewers.includes(context.actor.id)) || documents.allowed(callerOf(context), file, "manage_access");
}

/**
 * Whether the caller may see the document a worktree's merge would make, which holds its author's unmerged changes:
 * those who may review or merge it, the document's owner, its managers and its named reviewers, and the agent that
 * wrote it, for its own. Not every reader of the document (the owner, 2026-11-28).
 */
export async function seesMerge(documents: Documents, context: ExecutionContext, kept: Pick<WorktreeRecord, "file" | "author">, setting: DocumentReviewRecord | undefined) {
  if (kept.author === authorOf(context)) return true;
  if (agentCall(context)) return false;
  if (await mayMerge(documents, context, kept.file, setting)) return true;
  return Boolean(setting?.reviewers.includes(context.actor.id)) && documents.allowed(callerOf(context), kept.file, "read");
}
export const mergeHidden = "Only the document's owner, whoever manages it and the reviewers its setting names see what merging a worktree would make: it holds changes nobody has merged yet. Ask without content to see whether it fits.";

/**
 * Whether the caller may read what a worktree holds, on its snapshot routes, in its room or through a capability
 * (the owner, 2026-11-28): its author, for its own; a person who may edit the document; and those who see its merge's
 * result by `seesMerge`, so that a reviewer the setting names reads the worktree they review with read access alone,
 * as the review's editor does where the main document did not move. Every other reader of the document sees that the
 * worktree exists and its state, not its content. Whether the caller may read the document at all is asked apart.
 */
export async function readsWorktree(documents: Documents, context: ExecutionContext, kept: Pick<WorktreeRecord, "file" | "author">, setting: DocumentReviewRecord | undefined) {
  if (kept.author === authorOf(context)) return true;
  if (agentCall(context)) return false;
  if (await documents.allowed(callerOf(context), kept.file, "edit")) return true;
  return seesMerge(documents, context, kept, setting);
}
export const worktreeHidden = "Reading or joining an agent's worktree requires edit access to its document, or being one of its reviewers: it holds changes nobody has merged yet. Its state is shown by office.worktree.get.";

export type DocumentReviews = ReturnType<typeof documentReviews>;

export function documentReviews(options: ReviewOptions) {
  const { repository, documents, collaboration, engine, events, audit, holds } = options;
  const now = options.now ?? Date.now;

  async function fileOf(context: ExecutionContext, id: string) {
    const file = await documents.find(callerOf(context), id);
    if (!file) throw new WorkspaceError("not_found", "There is no file with that id. Use drive.file.list to see the ids.");
    if (!reviewKinds.includes(file.kind)) throw new WorkspaceError("invalid_input", `${file.name} is a ${file.kind} file. Only documents of the editors have this setting.`);
    return file;
  }
  async function limitOf(workspace: string, kind: string): Promise<ReviewLimit | undefined> {
    if (!await options.offered(workspace)) return "not_offered";
    if (kind === "pdf") return "kind";
    return engine && collaboration ? undefined : "service";
  }
  /** Whether the caller manages the document: its owner, or in a shared drive whoever may manage it. Never an agent. */
  const manages = async (context: ExecutionContext, file: string) => !agentCall(context) && documents.allowed(callerOf(context), file, "manage_access");
  const merges = (context: ExecutionContext, file: string, setting: DocumentReviewRecord | undefined) => mayMerge(documents, context, file, setting);

  /** One row of the audit record that names the worktree, so that who wrote, reviewed and merged it are found together (AGP-053). */
  async function record(context: ExecutionContext, step: string, file: string, worktree?: string) {
    await audit?.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: step, outcome: "done",
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.delegation?.task ?? context.taskId ? { taskId: context.delegation?.task ?? context.taskId } : {}),
      ...(context.delegation ? { delegation: context.delegation } : {}),
      operation: worktree
        ? { resource: { workspace: context.workspace, type: WORKTREE, id: worktree }, parent: { workspace: context.workspace, type: "drive.file", id: file } }
        : { resource: { workspace: context.workspace, type: "drive.file", id: file } },
    }).catch(() => undefined);
  }
  const tell = (context: ExecutionContext, type: string, kept: WorktreeRecord, more: Record<string, unknown> = {}) =>
    events?.publish(context, type, { id: kept.id, file: kept.file, state: kept.state, ...more }, { subject: kept.file });

  async function settingOf(context: ExecutionContext, file: WorkspaceFile): Promise<DocumentReviewSetting> {
    const kept = await repository.review(context.workspace, file.id);
    const limit = await limitOf(context.workspace, file.kind);
    return {
      id: file.id, kind: file.kind, enabled: kept?.enabled ?? false, reviewers: kept?.reviewers ?? [], version: kept?.version ?? 0,
      ...(kept ? { updatedAt: kept.updatedAt, updatedBy: kept.updatedBy } : {}),
      canChange: await manages(context, file.id),
      ...(options.unattributed ? { unattributed: true as const } : {}),
      ...(limit ? { limit: { code: limit, reason: reviewLimits[limit] } } : {}),
    };
  }

  async function view(context: ExecutionContext, kept: WorktreeRecord, setting: DocumentReviewRecord | undefined): Promise<DocumentWorktree> {
    const { workspace: _workspace, author, scope: _scope, updatedAt: _updatedAt, ...shown } = kept;
    const own = author === authorOf(context);
    const merger = kept.state === "written" || kept.state === "submitted" ? await merges(context, kept.file, setting) : false;
    return {
      ...shown,
      canSubmit: kept.state === "written" && (own || (!agentCall(context) && await documents.allowed(callerOf(context), kept.file, "edit"))),
      canMerge: kept.state === "submitted" && merger,
      canPreview: kept.state === "submitted" && (merger || await seesMerge(documents, context, kept, setting)),
      canDiscard: (kept.state === "written" || kept.state === "submitted") && (own || merger),
      canRead: own || merger || await readsWorktree(documents, context, kept, setting),
    };
  }

  /** A worktree the caller may read, with its document, or a refusal. */
  async function found(context: ExecutionContext, id: string) {
    const kept = await repository.worktree(context.workspace, id);
    // A worktree of a document one cannot read is not found, as the document is not.
    if (!kept || !await documents.find(callerOf(context), kept.file)) throw new WorkspaceError("not_found", "There is no worktree with that id. Use office.worktree.list to see a document's.");
    return kept;
  }
  function needEngine() {
    if (!engine || !collaboration) throw new WorkspaceError("unsupported", reviewLimits.service);
    return engine;
  }
  const noAgent = (context: ExecutionContext, what: string) => {
    if (agentCall(context)) throw new WorkspaceError("forbidden", `Only a person ${what}: an agent, an app or a service account never does, whatever its access.`, { detail: { resolution: "ask_resource_owner" } });
  };
  async function moved(next: WorktreeRecord, from: WorktreeRecord["state"][]) {
    if (!await repository.moveWorktree(next, from)) throw new WorkspaceError("conflict", "The worktree changed meanwhile. Read it again.");
    return next;
  }

  /** Makes the caller's worktree of a document from the main document as it is now, and records who began it. */
  async function begun(context: ExecutionContext, file: WorkspaceFile) {
    const caller = callerOf(context);
    const at = { worktree: randomUUID(), unit: file.id };
    const created = await needEngine().create(caller, at);
    const made: WorktreeRecord = {
      workspace: caller.workspace, id: at.worktree, file: file.id, state: "written", author: authorOf(context), scope: scopeOf(context),
      ...(context.delegation?.task ?? context.taskId ? { task: context.delegation?.task ?? context.taskId } : {}),
      baseRevision: created.baseRevision, written: { by: partyOf(context), at: now() }, updatedAt: now(),
    };
    await repository.addWorktree(made);
    await record(context, reviewEvents.created, file.id, made.id);
    await tell(context, reviewEvents.created, made, { kind: file.kind });
    return { made, created };
  }

  /**
   * The documents as a tool works on them: the main document, or for a call whose change is held, its author's
   * worktree. Every tool reads and submits through this, so none can forget the rule.
   */
  function routed(main: Collaboration): Collaboration {
    // What a call read a document from, so that its change goes back to the same place.
    const reads = new WeakMap<ExecutionContext, Map<string, string>>();
    const noted = (context: ExecutionContext, file: string, from: string) => {
      const known = reads.get(context) ?? new Map<string, string>();
      reads.set(context, known.set(file, from));
    };
    return {
      open: main.open,
      async read(caller, id) {
        const context = caller.context;
        // Where the organization offers no worktrees, a held agent reads the main document: only its writes are refused.
        if (!context || !await holds(context, id).catch((error: unknown) => { if (isNotOffered(error)) return false; throw error; })) return main.read(caller, id);
        const open = await repository.openWorktree(caller.workspace, id, authorOf(context), scopeOf(context));
        noted(context, id, open?.id ?? "");
        if (!open) return main.read(caller, id);
        const file = await fileOf(context, id);
        return { ...await needEngine().read(caller, { worktree: open.id, unit: id }), kind: file.kind };
      },
      async submit(caller, id, mutations, baseRevision, change) {
        const context = caller.context;
        if (!context || !await holds(context, id)) return main.submit(caller, id, mutations, baseRevision, change);
        if (!mutations.length) return baseRevision;
        // A worktree is written by those who may edit the document, as the main document is.
        if (!await documents.allowed(caller, id, "edit")) throw new WorkspaceError("forbidden", "You can view this document but not change it.");
        const drafts = needEngine();
        const open = await repository.openWorktree(caller.workspace, id, authorOf(context), scopeOf(context));
        const from = reads.get(context)?.get(id);
        const again = () => new WorkspaceError("conflict", "The document changed while this ran. Run it again: it continues in your worktree.", { retryable: true });
        if (open) {
          // What was read from the main document cannot be written onto a draft that another call made meanwhile.
          if (from !== undefined && from !== open.id) throw again();
          return drafts.submit(caller, { worktree: open.id, unit: id }, mutations, baseRevision, change);
        }
        const { made, created } = await begun(context, await fileOf(context, id));
        const at = { worktree: made.id, unit: id };
        // The change was made on the revision the call read. A main document that moved since is another content.
        if (created.baseRevision !== baseRevision) throw again();
        return drafts.submit(caller, at, mutations, created.revision, change);
      },
    };
  }

  return {
    holds, routed,

    async setting(context: ExecutionContext, id: string) { return settingOf(context, await fileOf(context, id)); },

    async update(context: ExecutionContext, input: DocumentReviewUpdate): Promise<DocumentReviewSetting> {
      const file = await fileOf(context, input.id);
      noAgent(context, "changes whether agent changes need review");
      if (!await manages(context, file.id)) {
        throw new WorkspaceError("forbidden", "Only the document's owner, or whoever manages it in a shared drive, changes whether agent changes need review. Edit access does not include it.", { detail: { resolution: "ask_resource_owner" } });
      }
      const kept = await repository.review(context.workspace, file.id);
      const enabled = input.enabled ?? kept?.enabled ?? false;
      const reviewers = [...new Set(input.reviewers ?? kept?.reviewers ?? [])];
      if (reviewers.length > 50) throw new WorkspaceError("invalid_input", "A document has at most 50 reviewers.");
      // Turning it off, or naming reviewers, is always possible; turning it on needs somewhere to keep the changes.
      if (enabled && !kept?.enabled) {
        const limit = await limitOf(context.workspace, file.kind);
        if (limit) throw new WorkspaceError(limit === "not_offered" ? "not_enabled" : "unsupported", reviewLimits[limit], { detail: { limit } });
      }
      const version = kept?.version ?? 0;
      if (input.expectedVersion !== version) throw new WorkspaceError("conflict", "Someone changed this setting meanwhile. Read it again.");
      const at = now();
      const next: DocumentReviewRecord = {
        workspace: context.workspace, file: file.id, enabled, reviewers, version: version + 1, updatedAt: at, updatedBy: context.actor.id,
        ...(kept?.enabled && !enabled ? { disabledAt: at } : kept?.disabledAt !== undefined ? { disabledAt: kept.disabledAt } : {}),
      };
      if (!await repository.saveReview(next, version)) throw new WorkspaceError("conflict", "Someone changed this setting meanwhile. Read it again.");
      await record(context, reviewEvents.changed, file.id);
      await events?.publish(context, reviewEvents.changed, { id: file.id, kind: file.kind, enabled, reviewers, version: next.version }, { subject: file.id });
      return settingOf(context, file);
    },

    async list(context: ExecutionContext, id: string): Promise<DocumentWorktree[]> {
      const file = await fileOf(context, id);
      const setting = await repository.review(context.workspace, file.id);
      return Promise.all((await repository.worktrees(context.workspace, file.id)).map((kept) => view(context, kept, setting)));
    },

    /** The explicitly selected draft, never main or another agent's automatically chosen branch. */
    async readDraft(context: ExecutionContext, file: string, id: string) {
      const check = async () => {
        const kept = await found(context, id);
        if (kept.file !== file) throw new WorkspaceError("not_found", "This worktree does not belong to the document.");
        await documents.protect?.(callerOf(context), file, "export");
        if (!await readsWorktree(documents, context, kept, await repository.review(context.workspace, file))) {
          throw new WorkspaceError("forbidden", worktreeHidden);
        }
        return kept;
      };
      await check();
      const data = await needEngine().read(callerOf(context), { worktree: id, unit: file });
      await check();
      return { kind: (await fileOf(context, file)).kind, ...data };
    },

    async read(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const kept = await found(context, id);
      return view(context, kept, await repository.review(context.workspace, kept.file));
    },

    /**
     * The caller's worktree of a document, made when it has none: for an agent that works in the document through a
     * collaboration session instead of the tools, which needs the worktree's id to open it (AGP-053).
     */
    async open(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const file = await fileOf(context, id);
      if (!await holds(context, file.id)) throw new WorkspaceError("invalid_input", "Your changes to this document go to the main document: it keeps no worktree for you.");
      if (!await documents.allowed(callerOf(context), file.id, "edit")) throw new WorkspaceError("forbidden", "Writing a worktree of this document requires edit access to it.", { detail: { resolution: "ask_resource_owner" } });
      const open = await repository.openWorktree(context.workspace, file.id, authorOf(context), scopeOf(context)) ?? (await begun(context, file)).made;
      // An agent driving a browser works in it on the page that names its delegation (AGP-053).
      return { ...await view(context, open, await repository.review(context.workspace, file.id)), page: agentPage(file.id) };
    },

    /**
     * What merging a submitted worktree would come to now, without merging it: for whoever may read the document.
     * With `content`, the document the merge would make, so that the reviewer looks at it first (AGP-052): only for
     * those who may review or merge it and for the agent that wrote it, as on the SDK's merge-preview route (sdk.ts,
     * `guardWorktrees`). One agent never reads another's draft (AGP-051).
     */
    async preview(context: ExecutionContext, id: string, content = false): Promise<WorktreePreview> {
      const kept = await found(context, id);
      if (content && !await seesMerge(documents, context, kept, await repository.review(context.workspace, kept.file))) {
        const message = agentCall(context) ? "An agent reads only the worktree it is the author of. Ask without content to see whether this one fits." : mergeHidden;
        throw new WorkspaceError("forbidden", message, { detail: { resolution: "ask_resource_owner" } });
      }
      const caller = callerOf(context);
      const { revision } = await collaboration?.open(caller, kept.file) ?? { revision: kept.baseRevision };
      if (kept.state === "merged") return { id: kept.id, file: kept.file, status: "merged", revision };
      if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is evaluated, since its changes are frozen then.`);
      const evaluation = await needEngine().evaluate(caller, { worktree: kept.id, unit: kept.file }, content);
      return {
        id: kept.id, file: kept.file, status: evaluation.status, revision,
        ...(evaluation.status === "fits" ? { behind: evaluation.behind, ...(evaluation.content !== undefined ? { content: evaluation.content } : {}) } : {}),
        ...(evaluation.status === "conflict" ? { message: evaluation.message } : {}),
      };
    },

    /** Asks for review. Its author does, an agent included, or a person who may edit the document. */
    async submit(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const kept = await found(context, id);
      const own = kept.author === authorOf(context);
      if (!own && (agentCall(context) || !await documents.allowed(callerOf(context), kept.file, "edit"))) {
        throw new WorkspaceError("forbidden", "A worktree is submitted by whoever wrote it, or by a person who may edit the document.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "written") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only one being written is submitted.`);
      await needEngine().ready(callerOf(context), kept.id);
      const next = await moved({ ...kept, state: "submitted", submitted: { by: partyOf(context), at: now() }, updatedAt: now() }, ["written"]);
      await record(context, reviewEvents.submitted, kept.file, kept.id);
      await tell(context, reviewEvents.submitted, next);
      return view(context, next, await repository.review(context.workspace, kept.file));
    },

    /** A reviewer's word on a submitted worktree. Asking for changes gives it back to its author. */
    async review(context: ExecutionContext, input: { id: string; decision: "approved" | "changes_requested"; note?: string }): Promise<DocumentWorktree> {
      const kept = await found(context, input.id);
      noAgent(context, "reviews a worktree");
      const setting = await repository.review(context.workspace, kept.file);
      if (!await merges(context, kept.file, setting)) {
        throw new WorkspaceError("forbidden", "A worktree is reviewed by whoever manages the document or by one of its reviewers, with edit access.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is reviewed.`);
      const note = input.note?.trim().slice(0, 2000);
      const reviewed = { by: partyOf(context), at: now(), decision: input.decision, ...(note ? { note } : {}) };
      if (input.decision === "changes_requested") await needEngine().reopen(callerOf(context), kept.id);
      const next = await moved({ ...kept, state: input.decision === "approved" ? "submitted" : "written", reviewed, updatedAt: now() }, ["submitted"]);
      await record(context, reviewEvents.reviewed, kept.file, kept.id);
      await tell(context, reviewEvents.reviewed, next, { decision: input.decision });
      return view(context, next, setting);
    },

    /**
     * Merges a submitted worktree into the main document as it is now (AGP-052). The merger's right is asked here,
     * at this moment, and again by the main document's own checks when the merge writes. `expectedRevision` is the
     * main document's revision the reviewer looked at: a document that moved since is not merged into unseen.
     */
    async merge(context: ExecutionContext, input: { id: string; expectedRevision?: number }): Promise<DocumentWorktree> {
      const kept = await found(context, input.id);
      noAgent(context, "merges a worktree");
      const setting = await repository.review(context.workspace, kept.file);
      if (!await merges(context, kept.file, setting)) {
        throw new WorkspaceError("forbidden", "A worktree is merged by whoever manages the document or by one of its reviewers, with edit access at that moment.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state}; only a submitted one is merged.`);
      const drafts = needEngine();
      const caller = callerOf(context);
      const lock = await documents.lockState?.(caller.workspace, kept.file);
      if (lock?.locked) {
        throw new WorkspaceError("conflict", fileLockRefusalMessage(lock), {
          detail: { reason: "file_locked", lockReason: lock.lockReason ?? "manual", ...(lock.lockedForApprovalId ? { approvalId: lock.lockedForApprovalId } : {}) },
          retryable: false,
        });
      }
      if (input.expectedRevision !== undefined) {
        const { revision } = await collaboration!.open(caller, kept.file);
        if (revision !== input.expectedRevision) throw new WorkspaceError("conflict", `The document is at revision ${revision} now, not ${input.expectedRevision}. Look at the changes again.`, { detail: { revision } });
      }
      const result = await drafts.merge(caller, { worktree: kept.id, unit: kept.file });
      if (result.status === "conflict") throw new WorkspaceError("conflict", `The changes do not fit the document as it is now: ${result.message}`);
      const by = partyOf(context);
      const revision = result.status === "merged" ? result.revision : kept.baseRevision;
      if (result.status === "merged") {
        await documents.onExternalEdit?.(caller, kept.file, result.revision);
      }
      // Whoever merges without a review before has reviewed it by merging.
      const reviewed = kept.reviewed?.decision === "approved" ? kept.reviewed : { by, at: now(), decision: "approved" as const };
      const next = await moved({ ...kept, state: "merged", reviewed, merged: { by, at: now(), revision }, updatedAt: now() }, ["submitted"]);
      await record(context, reviewEvents.merged, kept.file, kept.id);
      await tell(context, reviewEvents.merged, next, { revision });
      const file = await documents.find(caller, kept.file);
      if (result.status === "merged" && file) await events?.publish(context, officeEvents.changed.type, { id: file.id, kind: file.kind, capability: "office.worktree.merge", revision }, { subject: file.id });
      return view(context, next, setting);
    },

    /** Gives a worktree up: its author, or a person who may merge. Nothing of it reaches the main document. */
    async discard(context: ExecutionContext, id: string): Promise<DocumentWorktree> {
      const kept = await found(context, id);
      const setting = await repository.review(context.workspace, kept.file);
      if (kept.author !== authorOf(context) && !await merges(context, kept.file, setting)) {
        throw new WorkspaceError("forbidden", "A worktree is discarded by whoever wrote it, or by a person who may merge it.", { detail: { resolution: "ask_resource_owner" } });
      }
      if (kept.state !== "written" && kept.state !== "submitted") throw new WorkspaceError("conflict", `This worktree is ${kept.state} already.`);
      await needEngine().discard(callerOf(context), kept.id);
      const next = await moved({ ...kept, state: "discarded", discarded: { by: partyOf(context), at: now() }, updatedAt: now() }, ["written", "submitted"]);
      await record(context, reviewEvents.discarded, kept.file, kept.id);
      await tell(context, reviewEvents.discarded, next);
      return view(context, next, setting);
    },
  };
}
