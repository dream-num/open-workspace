import { createWorktreeCollaborationConfig, createWorktreeMergePreviewConfig, WorktreeClient } from "@univerjs-pro/collaboration-worktree-client";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import type { OfficeKind } from "./kinds";
import { load } from "./registry";
import type { EditorSession, OfficeMountOptions } from "./session";

/*
 * What merging a submitted worktree would make of its document, in a read-only editor for its reviewer (AP5, AGP-052).
 * The Univer SDK works it out: `evaluateUnitMerge` of its Worktree client transforms the frozen draft's changes over
 * what the main document took since and answers the result as a snapshot in memory, which
 * `createWorktreeMergePreviewConfig` hands to a collaboration client that opens no session and saves nothing. Where
 * the main document did not move since, the result is the frozen draft itself, read from the worktree's own address.
 * The workspace holds the canvas as a viewer's either way (collaboration.ts, `view`). This file loads with the review.
 */

export type MergeShown =
  | { status: "shown"; session: EditorSession; behind: boolean }
  | { status: "conflict"; message: string }
  | { status: "merged" };

export async function showMerge(container: HTMLElement, file: WorkspaceFile, worktree: string, options: Omit<OfficeMountOptions, "view">): Promise<MergeShown> {
  const origin = window.location.origin;
  const evaluation = await new WorktreeClient({ origin }).evaluateUnitMerge(worktree, file.id);
  let view: OfficeMountOptions["view"];
  if (evaluation.status === "preview") view = createWorktreeMergePreviewConfig({ origin, worktreeID: worktree, preview: evaluation.preview });
  else if (evaluation.status === "not-behind") view = { snapshotServerUrl: createWorktreeCollaborationConfig({ origin, worktreeID: worktree }).snapshotServerUrl };
  else if (evaluation.status === "conflict") return { status: "conflict", message: evaluation.error.message };
  else return { status: "merged" };
  const product = await load(file.kind as OfficeKind);
  const shown: OfficeMountOptions = { ...options, view };
  const session = await product.mount(container, file, undefined, shown) as unknown as EditorSession;
  return { status: "shown", session, behind: evaluation.status === "preview" };
}
