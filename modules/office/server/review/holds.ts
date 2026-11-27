import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { WORKTREES_OFFERED } from "@open-workspace/core/office-review";
import { agentCall } from "@open-workspace/server-core/agents";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { ReviewRepository } from "./records.ts";

/*
 * The one rule every way in asks (AGP-051 to AGP-053): whether this call's change to a document's content is held
 * for review. It is, when the call is not a person's own, that is an app with a delegation, the person's Workspace
 * Agent, an agent's account or a service account, and the document's setting is on. A task queued while the
 * setting was on is still held after it is turned off, so that turning it off lets nothing waiting through to the
 * main document. A person editing as themselves is never held.
 *
 * A held change needs a worktree the organization offers. Where it offers none (AGP-050, control 1), the change is
 * refused with `not_enabled`: it is neither written to the main document, which the setting forbids, nor to a
 * worktree nobody could see or merge. Worktrees already made stay, for review once they are offered again.
 */

/** Whether the organization offers worktrees, by its "Offer worktrees" switch. */
export const worktreesOffered = (configuration: Pick<ConfigurationService, "value"> | undefined) =>
  async (workspace: string) => await configuration?.value<boolean>(WORKTREES_OFFERED, placesOf(workspace)) === true;

/** The refusal of a held change where the organization offers no worktrees. */
export const worktreesNotOffered = () => new WorkspaceError("not_enabled",
  "This organization does not offer worktrees; turn it on or turn off review for the document. Agent changes to this document are reviewed in a worktree, and none can be kept now.",
  { detail: { resolution: "not_enabled", review: "required" } });

/** Whether an error is the refusal above, for a way in that reads instead of writing. */
export const isNotOffered = (error: unknown) => error instanceof WorkspaceError && error.code === "not_enabled" && (error.toBody().detail as { review?: string } | undefined)?.review === "required";

export function reviewHolds(repository: Pick<ReviewRepository, "review">, tasks?: Pick<Tasks, "get">, offered?: (workspace: string) => Promise<boolean>): DocumentReview["holds"] {
  const held = async (context: ExecutionContext, file: string) => {
    if (!agentCall(context)) return false;
    const setting = await repository.review(context.workspace, file);
    if (!setting) return false;
    if (setting.enabled) return true;
    const queued = context.taskId && setting.disabledAt !== undefined ? await tasks?.get(context.taskId) : undefined;
    return Boolean(queued && queued.createdAt < setting.disabledAt!);
  };
  return async (context: ExecutionContext, file: string) => {
    if (!await held(context, file)) return false;
    if (offered && !await offered(context.workspace)) throw worktreesNotOffered();
    return true;
  };
}
