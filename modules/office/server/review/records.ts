import type { DocumentWorktree, WorktreeState } from "@open-workspace/core/office-review";

/*
 * What the Office module keeps about "Agent changes need review" (AP5; AGP-050 to AGP-053): a document's setting, and
 * the workspace's record of each worktree, which says who wrote it, who reviewed it and who merged it. A worktree's
 * content is not here: it is the Univer SDK's Worktree service's (engine.ts).
 */

export interface DocumentReviewRecord {
  workspace: string;
  file: string;
  enabled: boolean;
  /** The people who may merge besides those who manage the document. */
  reviewers: string[];
  version: number;
  /** When it was last turned off: a task queued before then still writes a worktree (AGP-052). */
  disabledAt?: number;
  updatedAt: number;
  updatedBy: string;
}

export interface WorktreeRecord extends Pick<DocumentWorktree, "id" | "file" | "state" | "task" | "baseRevision" | "written" | "submitted" | "reviewed" | "merged" | "discarded" | "pendingChangeId" | "storageBytes" | "lastSyncedAt" | "remindedAt" | "siblingConflict" | "siblingConflictMessage" | "editedByPerson"> {
  workspace: string;
  /** The acting identity and what it came through, as one key: an author has one open worktree per document and scope. */
  author: string;
  /** The task that writes it, or empty for an author who names none. */
  scope: string;
  updatedAt: number;
}

export interface ReviewRepository {
  review(workspace: string, file: string): Promise<DocumentReviewRecord | undefined>;
  /** Writes `record` when the kept setting is still at `expectedVersion`; 0 means none is kept. Answers whether it did. */
  saveReview(record: DocumentReviewRecord, expectedVersion: number): Promise<boolean>;
  worktree(workspace: string, id: string): Promise<WorktreeRecord | undefined>;
  /** A document's worktrees, the newest first. */
  worktrees(workspace: string, file: string): Promise<WorktreeRecord[]>;
  /** All worktrees in a workspace, optionally filtered by state, oldest first for sweeps/accounting. */
  listAllWorktrees(workspace: string, states?: readonly WorktreeState[]): Promise<WorktreeRecord[]>;
  /** Distinct workspaces that currently have worktrees matching the optional state filter. */
  listWorktreeWorkspaces(states?: readonly WorktreeState[]): Promise<string[]>;
  /** The worktree an author still writes for a document in a scope, if there is one. */
  openWorktree(workspace: string, file: string, author: string, scope: string): Promise<WorktreeRecord | undefined>;
  addWorktree(record: WorktreeRecord): Promise<void>;
  /** Writes `record` when the kept worktree is in one of the states `from`. Answers whether it did. */
  moveWorktree(record: WorktreeRecord, from: WorktreeState[]): Promise<boolean>;
}
