import type { IMutationInfo } from "@univerjs/core";
import type { Caller } from "@open-workspace/server-core/documents";
import { token } from "@open-workspace/server-core/module";
import type { ToolChange } from "../tool-changes.ts";

/*
 * Where a worktree's content is kept: the Univer SDK's Worktree service, a collaboration draft of a unit that is
 * edited apart from the main document and merged into it through the main service's own transformation and checks.
 * `sdk.ts` answers this on `@univerjs-pro/collaboration-worktree-service`; the rules of who may do what are the
 * workspace's and are not here (service.ts). Each method is one of the service's:
 *
 *   create    createWorktree({ worktreeID, units: [unitID] })
 *   read      getUnitLoadData and getSheetBlock for (worktreeID, unitID), materialized as the main document's is
 *   submit    submitChangeset for (worktreeID, unitID)
 *   ready     markReady, which freezes each unit's draft revision
 *   reopen    reopenWorktree, back to a draft
 *   discard   discardWorktree
 *   evaluate  evaluateWorktreeUnitMerge, without merging; its `preview` snapshot is what the merge would make
 *   merge     mergeWorktree, whose final write passes the main service's middleware, the merger's access included
 *
 * The SDK's states are draft, ready, merging, merged and discarded; the workspace's written, submitted, merged and
 * discarded are the same without the moment of merging (platform/core/src/office-review.ts).
 */

/** One document in one worktree. The SDK isolates a draft by this pair; the unit keeps the document's id. */
export interface WorktreeUnit { worktree: string; unit: string }

export type WorktreeMerge = { status: "merged"; revision: number } | { status: "unchanged" } | { status: "conflict"; message: string };
/**
 * Whether a submitted worktree would merge now: it fits, behind the main document or not; it does not; it is merged.
 * When it fits, `content` is what the main document would hold after the merge, in the shape its editor saves, when it
 * was asked for: the SDK's preview snapshot where the main document moved since, the frozen draft itself otherwise.
 */
export type WorktreeEvaluation = { status: "fits"; behind: boolean; content?: unknown } | { status: "conflict"; message: string } | { status: "merged" };

export interface WorktreeEngine {
  /** Makes the worktree from the main document as it is now. Answers that revision and the draft's first one. */
  create(caller: Caller, at: WorktreeUnit): Promise<{ baseRevision: number; revision: number }>;
  /** The worktree's content, in the shape its editor saves, and the draft's revision. */
  read(caller: Caller, at: WorktreeUnit): Promise<{ snapshot: unknown; revision: number }>;
  /** A change to the draft, as the mutations a program ran, made from `baseRevision` of the draft. Answers the draft's new revision. */
  submit(caller: Caller, at: WorktreeUnit, mutations: IMutationInfo[], baseRevision: number, change?: ToolChange | { submissionId: string }): Promise<number>;
  /** Freezes the draft for review. */
  ready(caller: Caller, worktree: string): Promise<void>;
  /** Lets its author write again. */
  reopen(caller: Caller, worktree: string): Promise<void>;
  discard(caller: Caller, worktree: string): Promise<void>;
  /** What merging the frozen draft would come to, without merging it; with `content`, the document it would make. */
  evaluate(caller: Caller, at: WorktreeUnit, content?: boolean): Promise<WorktreeEvaluation>;
  /** Merges the frozen draft into the main document as it is at that moment, as the caller, who needs to be allowed to edit it. */
  merge(caller: Caller, at: WorktreeUnit): Promise<WorktreeMerge>;
}

export const WORKTREE_ENGINE = token<WorktreeEngine>("office.worktrees", "the Univer SDK's Worktree service, which keeps and merges a document's branches");

/** Why a document's setting cannot be turned on, in English for programs; the page says the same in the reader's language. */
export const reviewLimits = {
  not_offered: "Your organization does not offer worktrees. An administrator turns them on in Admin, under Features.",
  kind: "The Univer SDK does not branch PDF files, so an agent's change to one cannot be kept apart for review.",
  service: "This server runs without the collaboration service, which keeps a document's worktrees, so there is nowhere to keep an agent's change apart for review.",
} as const;
