import { randomUUID } from "node:crypto";
import { parseChangesetToProtocol } from "@univerjs-pro/collaboration";
import { CollabError, type CustomData, type UnitLoadDataWithBlocks } from "@univerjs-pro/collaboration-service";
import type { IUniverCollabWorktreeService, WorktreeData } from "@univerjs-pro/collaboration-worktree-service";
import type { ISheetBlock, UniverType } from "@univerjs/protocol";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { agentCall } from "@open-workspace/server-core/agents";
import type { Caller, Documents } from "@open-workspace/server-core/documents";
import { reviewedRevision, type Collaboration, type SessionPipeline } from "../collaboration.ts";
import { collaborationAuthorId } from "../people.ts";
import type { WorktreeEngine, WorktreeUnit } from "./engine.ts";
import type { ReviewRepository } from "./records.ts";
import { authorOf, mergeHidden, readsWorktree, seesMerge, worktreeHidden } from "./service.ts";

/*
 * The worktrees on the Univer SDK's Worktree service (`@univerjs-pro/collaboration-worktree-service`): a draft of a
 * document per `(worktreeID, unitID)`, edited apart from the main document on the main service's own transformation,
 * and merged into it through the main service's middleware, so the merger's access is asked there again.
 *
 * Two ways lead to the service. The workspace's own, through this adapter, has asked the rules already
 * (review/service.ts) and says so with `trusted`. The SDK's Worktree endpoint, which the editors reach to work in a
 * worktree, is asked here: its state is read by who may read its document, its content by who may edit it or reviews
 * it (`readsWorktree`, the owner, 2026-11-28), a draft is written by who may edit the document,
 * an agent reads and writes only the worktree it is the author of, and nobody makes, submits, reopens, merges or
 * discards one there, since those are the workspace's capabilities, which keep the record of who did what. A call of
 * an agent, an app or a service account is decided by the pipeline too, at each call, as `office.worktree.get` for
 * reading and `office.worktree.open` for writing: its grant's `read` and `write_worktree` items on the file as they
 * stand now, so that an app whose item was revoked stops at its next call (AGP-071).
 */

interface Options {
  worktrees: IUniverCollabWorktreeService;
  main: Collaboration;
  /** A unit's loaded data as the content its editor saves (collaboration.ts). */
  dataOf(type: UniverType, loaded: UnitLoadDataWithBlocks): Promise<unknown>;
}

const refusal = (error: CollabError) => error.code === "PERMISSION_DENIED" ? new WorkspaceError("forbidden", error.message)
  : new WorkspaceError("conflict", `The worktree could not be changed: ${error.message}`);
/** Runs a call of the service and says what it refused in the workspace's own codes. */
async function asked<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof CollabError) throw refusal(error);
    // The service's own errors name a state it is not in: a worktree that is not a draft, is merged already, is gone.
    if (error instanceof Error && typeof (error as { code?: unknown }).code === "string" && String((error as { code?: unknown }).code).startsWith("WORKTREE_")) {
      throw new WorkspaceError("conflict", error.message);
    }
    throw error;
  }
}

export function sdkWorktrees({ worktrees, main, dataOf }: Options): WorktreeEngine {
  const context = (caller: Caller) => ({ userID: caller.user, customData: { trusted: true, context: caller.context } satisfies CustomData });
  const unitIn = (worktree: WorktreeData, at: WorktreeUnit) => {
    const unit = worktree.units.find((entry) => entry.unitID === at.unit);
    if (!unit) throw new WorkspaceError("not_found", "The worktree does not hold this document.");
    return unit;
  };

  const engine: WorktreeEngine = {
    async create(caller, at) {
      // The main document's unit must exist before a worktree can branch from it.
      const { revision } = await main.open(caller, at.unit);
      const { worktree } = await asked(() => worktrees.createWorktree({ worktreeID: at.worktree, units: [at.unit] }, context(caller)));
      const unit = unitIn(worktree, at);
      return { baseRevision: unit.baselineTrunkRevision ?? revision, revision: unit.draftHeadRevision };
    },

    async read(caller, at) {
      const { type } = await main.open(caller, at.unit);
      const loaded = await asked(() => worktrees.getUnitLoadData({ worktreeID: at.worktree, unitID: at.unit, type, revision: 0 }, context(caller)));
      // A sheet's cells are kept in blocks beside the snapshot, which names them.
      const sheetBlocks: ISheetBlock[] = [];
      for (const { blocks } of Object.values(loaded.snapshot.workbook?.blockMeta ?? {})) {
        for (const blockID of blocks) {
          const { block } = await asked(() => worktrees.getSheetBlock({ worktreeID: at.worktree, unitID: at.unit, type, blockID }, context(caller)));
          if (block) sheetBlocks.push(block);
        }
      }
      return { snapshot: await dataOf(type, { ...loaded, sheetBlocks }), revision: loaded.targetRevision };
    },

    async submit(caller, at, mutations, baseRevision, change) {
      if (!mutations.length) return baseRevision;
      const { type } = await main.open(caller, at.unit);
      // The SDK treats (unitID, sid, reqId) as one submission, so a task's retried step is written once.
      const stable = change && "submissionId" in change ? change.submissionId : change && "operationId" in change ? change.operationId : undefined;
      const memberID = `program:${stable ?? randomUUID()}`;
      const authorUserId = collaborationAuthorId(caller);
      const changeset = parseChangesetToProtocol({
        unitID: at.unit, type: type as never, baseRev: baseRevision, revision: baseRevision + 1, userID: authorUserId, memberID, sid: memberID, reqId: 1, mutations,
      });
      const call = context(caller);
      const expectedRevision = change && "expectedRevision" in change ? change.expectedRevision : undefined;
      const result = await asked(() => worktrees.submitChangeset({ worktreeID: at.worktree, changeset },
        { ...call, userID: authorUserId, memberID, customData: { ...call.customData, reviewedRevision: expectedRevision } }));
      if (result.status === "rejected" || result.status === "retry") throw refusal(result.error);
      return result.changeset.revision;
    },

    async ready(caller, worktree) { await asked(() => worktrees.markReady({ worktreeID: worktree }, context(caller))); },
    async reopen(caller, worktree) { await asked(() => worktrees.reopenWorktree({ worktreeID: worktree }, context(caller))); },
    async discard(caller, worktree) { await asked(() => worktrees.discardWorktree({ worktreeID: worktree }, context(caller))); },

    async evaluate(caller, at, content = false) {
      const evaluation = await asked(() => worktrees.evaluateWorktreeUnitMerge({ worktreeID: at.worktree, unitID: at.unit }, context(caller)));
      switch (evaluation.status) {
        // The main document did not move since the worktree was made: merging makes it the frozen draft.
        case "not-behind": return { status: "fits", behind: false, ...(content ? { content: (await engine.read(caller, at)).snapshot } : {}) };
        // It moved: the SDK transformed the draft's changes over it, and its preview is the document that would make.
        case "preview": {
          if (!content) return { status: "fits", behind: true };
          const { snapshot, sheetBlocks } = evaluation.preview;
          const merged = await dataOf(snapshot.type, { snapshot, sheetBlocks: [...sheetBlocks ?? []], changesets: [], targetRevision: snapshot.rev });
          return { status: "fits", behind: true, content: merged };
        }
        case "conflict": return { status: "conflict", message: evaluation.error.message };
        case "already-merged": return { status: "merged" };
        default: return { status: "conflict", message: "This document is not one the worktree can merge." };
      }
    },

    async merge(caller, at) {
      // Asked first, so that changes that no longer fit are refused while the worktree can still be given back.
      const evaluation = await asked(() => worktrees.evaluateWorktreeUnitMerge({ worktreeID: at.worktree, unitID: at.unit }, context(caller)));
      if (evaluation.status === "conflict") return { status: "conflict", message: evaluation.error.message };
      // The merge's write to the main document passes the main service's middleware with the merger's context.
      const mergeContext = context(caller);
      const { worktree } = await asked(() => worktrees.mergeWorktree({ worktreeID: at.worktree }, {
        ...mergeContext,
        customData: { ...mergeContext.customData, syncExternalEdit: true, historySegmentTag: `worktree-merge:${at.worktree}` },
        memberID: `program:merge-${at.worktree}`,
      }));
      const result = unitIn(worktree, at).mergeResult;
      if (result?.status === "merged") return { status: "merged", revision: result.trunkRevision };
      if (result?.status === "unchanged") return { status: "unchanged" };
      if (result?.status === "conflict" || result?.status === "failed") {
        if (result.error.code === "PERMISSION_DENIED") throw new WorkspaceError("forbidden", result.error.message);
        return { status: "conflict", message: result.error.message };
      }
      return { status: "conflict", message: `The worktree is ${worktree.status} and did not merge.` };
    },
  };
  return engine;
}

/** The checks of the Worktree service for whoever reaches it without the workspace's word: the SDK's endpoint. */
export function guardWorktrees(worktrees: IUniverCollabWorktreeService, { repository, documents, pipeline, onHumanDraftEdit }: {
  repository: Pick<ReviewRepository, "worktree" | "review"> | undefined;
  documents: Documents | undefined;
  pipeline?: SessionPipeline;
  onHumanDraftEdit?: (workspace: string, worktreeId: string) => Promise<void>;
}) {
  const denied = (message: string) => new CollabError("PERMISSION_DENIED", message);
  type Asked = { customData: CustomData; request: { worktreeID: string } };
  /**
   * The worktree's record and the caller, when the caller may do `action` to it: see its state, which needs read
   * access to its document; read its content, which needs `readsWorktree` besides (the owner, 2026-11-28); or write
   * its draft, which needs edit access.
   */
  async function allowed(ctx: Asked, action: "state" | "read" | "edit", message: string) {
    const context = ctx.customData.context as ExecutionContext | undefined;
    const kept = context && await repository?.worktree(context.workspace, ctx.request.worktreeID);
    const caller = context && { workspace: context.workspace, user: context.actor.id, context };
    if (!context || !caller || !kept || !documents || !await documents.allowed(caller, kept.file, action === "edit" ? "edit" : "read")) throw denied(message);
    if (agentCall(context)) {
      // People with access join an agent's worktree; an agent reads and writes only its own (AGP-051).
      if (kept.author !== authorOf(context)) throw denied("An agent reads and writes only the worktree it is the author of.");
      if (!pipeline) throw denied("A program works in a worktree through the workspace's capabilities.");
      const [capability, input] = action === "edit" ? ["office.worktree.open", { id: kept.file }] : ["office.worktree.get", { id: kept.file, worktree: kept.id }];
      await pipeline.admit(context, capability, input).catch((error: unknown) => {
        if (error instanceof WorkspaceError) throw denied(error.message);
        throw error;
      });
    } else if (action === "read" && !await readsWorktree(documents, context, kept, await repository?.review(context.workspace, kept.file))) {
      // A reader who may not edit the document sees that the worktree exists and its state, not what it holds.
      throw denied(worktreeHidden);
    }
    return { context, kept };
  }
  const reading = async (ctx: Asked, next: () => Promise<void>) => {
    if (!ctx.customData.trusted) await allowed(ctx, "read", "You do not have access to this worktree's document.");
    await next();
  };
  worktrees.use("readWorktreeData", async (ctx, next) => {
    // Every HTTP request reaches the service with the caller's context, which the transport sets or else refuses the
    // request. A read of a worktree's state with none is the endpoint's own, made for a session it is admitting:
    // that session's ticket was asked with a context, and its join is checked with it (`joins`, below). It reads the
    // worktree's state and units, never content, so whoever may read the document is answered it.
    if (!ctx.customData.trusted && ctx.customData.context) await allowed(ctx, "state", "You do not have access to this worktree's document.");
    await next();
  });
  worktrees.use("readUnitData", reading);
  worktrees.use("commitChangeset", reviewedRevision);
  worktrees.use("submitChangeset", async (ctx, next) => {
    let humanEdit: { workspace: string; worktreeId: string } | undefined;
    if (!ctx.customData.trusted) {
      const { context, kept } = await allowed(ctx, "edit", "You can view this worktree but not change it.");
      if (ctx.request.changeset.unitID !== kept.file) throw denied("That document is not in this worktree.");
      if (!agentCall(context)) humanEdit = { workspace: context.workspace, worktreeId: kept.id };
    }
    await next();
    if (humanEdit && onHumanDraftEdit) {
      await onHumanDraftEdit(humanEdit.workspace, humanEdit.worktreeId).catch(() => undefined);
    }
  });
  const workspaceOnly = async (ctx: { customData: CustomData }, next: () => Promise<void>) => {
    if (!ctx.customData.trusted) throw denied("A worktree is made, submitted, reviewed, merged and discarded through the workspace's capabilities, such as office.worktree.submit and office.worktree.merge.");
    await next();
  };
  for (const action of ["createWorktree", "addWorktreeUnit", "createWorktreeUnit", "setWorktreeUnitRemoved", "markWorktreeReady", "reopenWorktree", "discardWorktree", "mergeWorktree"] as const) {
    worktrees.use(action, workspaceOnly);
  }
  return {
    /**
     * Refuses the merge-preview route (`GET …/worktrees/:worktreeID/units/:unitID/merge-preview`), whose answer is the
     * document the merge would make, to all but those who may review or merge the worktree and the agent that wrote
     * it (the owner, 2026-11-28). The SDK's endpoint offers no middleware for it, so the transport asks this before
     * the route runs; the Worktree service's own checks then hold the rest, an agent's grant included.
     */
    async previews(customData: CustomData | undefined, worktreeID: string) {
      const context = customData?.context as ExecutionContext | undefined;
      const kept = context && await repository?.worktree(context.workspace, worktreeID);
      if (!context || !kept || !documents || !await documents.allowed({ workspace: context.workspace, user: context.actor.id, context }, kept.file, "read")) {
        throw denied("You do not have access to this worktree's document.");
      }
      if (!await seesMerge(documents, context, kept, await repository?.review(context.workspace, kept.file))) {
        throw denied(agentCall(context) ? "An agent reads and writes only the worktree it is the author of." : mergeHidden);
      }
    },
    /**
     * Whether a session may join a worktree's room of a document: it is the worktree's document, and the session's
     * caller may read the worktree's content, which a reader of the document who may not edit it may not.
     */
    async joins(customData: CustomData | undefined, worktreeID: string, unitID: string) {
      try {
        const { kept } = await allowed({ customData: customData ?? {}, request: { worktreeID } }, "read", "");
        return kept.file === unitID;
      } catch { return false; }
    },
  };
}
