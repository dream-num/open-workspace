/*
 * What page and server share about "Agent changes need review" (AP5; AGP-050 to AGP-053, decision 0069 item 8): a
 * document's setting, the worktrees agents write into while it is on, and the ids of the capabilities that read and
 * change them. The Office module serves them; a worktree's content is the Univer SDK's Worktree service's.
 */

export const officeReviewCapabilities = {
  get: "office.review.get",
  update: "office.review.update",
  list: "office.worktree.list",
  read: "office.worktree.get",
  open: "office.worktree.open",
  preview: "office.worktree.preview",
  submit: "office.worktree.submit",
  review: "office.worktree.review",
  merge: "office.worktree.merge",
  discard: "office.worktree.discard",
} as const;

/** The organization's setting: whether it offers worktrees at all (AGP-050, control 1). */
export const WORKTREES_OFFERED = "features.worktree.enabled";

/**
 * Why a document's setting cannot be turned on, when it cannot: the organization does not offer worktrees, the Univer
 * SDK does not branch this kind of document, or this server has no Worktree service to keep a branch in. Shown
 * disabled with the reason, never faked.
 */
export type ReviewLimit = "not_offered" | "kind" | "service";

/** A document's "Agent changes need review" (AGP-050), as anyone who may read the document sees it. */
export interface DocumentReviewSetting {
  id: string;
  kind: string;
  /** On: every agent's change to the document's content goes into a worktree (AGP-051). Off by default. */
  enabled: boolean;
  /** The people who may merge besides those who manage the document, by their ids (AGP-052). */
  reviewers: string[];
  /** 0 for a document whose setting nobody has changed. */
  version: number;
  updatedAt?: number;
  updatedBy?: string;
  /** Whether the caller may change the setting: the document's owner, or whoever manages it in a shared drive. */
  canChange: boolean;
  /**
   * True in a deployment without accounts: a program at the MCP endpoint or the command line is then the one local
   * person, with no delegation to tell it apart, so its changes are that person's and are not held.
   */
  unattributed?: true;
  /** Present when the setting cannot be turned on here, with the reason in English for programs. */
  limit?: { code: ReviewLimit; reason: string };
}

export interface DocumentReviewUpdate {
  id: string;
  expectedVersion: number;
  enabled?: boolean;
  reviewers?: string[];
}

/**
 * A worktree's states (AGP-052): `written` while its agent writes, `submitted` once it asked for review, then
 * `merged` or `discarded`. A reviewer who asks for changes puts a submitted one back to `written`.
 */
export const worktreeStates = ["written", "submitted", "merged", "discarded"] as const;
export type WorktreeState = (typeof worktreeStates)[number];

/** Who did a step of a worktree: the acting identity, and the agent or app it came through (AGP-003). */
export interface WorktreeParty {
  id: string;
  name: string;
  kind: "person" | "agent" | "service" | "system";
  /** The person's Workspace Agent, when it did this for them. */
  agent?: { id: string; name: string };
  /** The outside app, when it did this by a grant. */
  app?: { client: string; name: string };
}

export interface WorktreeStep { by: WorktreeParty; at: number }

/** One worktree of a document: who wrote it, who reviewed it and who merged it (AGP-053). */
export interface DocumentWorktree {
  id: string;
  file: string;
  state: WorktreeState;
  /** The task that writes it, when its author works in one: one task keeps one worktree (AGP-052). */
  task?: string;
  /** The main document's revision it was branched from. */
  baseRevision: number;
  written: WorktreeStep;
  submitted?: WorktreeStep;
  reviewed?: WorktreeStep & { decision: "approved" | "changes_requested"; note?: string };
  merged?: WorktreeStep & { revision: number };
  discarded?: WorktreeStep;
  /** What the caller may do to it now. An agent never reviews or merges, whatever its access (AGP-052). */
  canSubmit: boolean;
  canMerge: boolean;
  canDiscard: boolean;
}

/** Whether a worktree still takes its author's changes. */
export const worktreeOpen = (state: WorktreeState) => state === "written";

/** What merging a submitted worktree would come to now, for a reviewer, without merging it. */
export interface WorktreePreview {
  id: string;
  file: string;
  /** `fits`: it merges; `conflict`: its changes no longer fit the main document; `merged`: it is merged already. */
  status: "fits" | "conflict" | "merged";
  /** Whether the main document changed since the worktree was made, so that merging transforms its changes. */
  behind?: boolean;
  message?: string;
  /** The main document's revision now: give it to office.worktree.merge as expectedRevision. */
  revision: number;
}
