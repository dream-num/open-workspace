import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { WORKTREES_OFFERED } from "@open-workspace/core/office-review";
import {
  PENDING_CHANGES_AUTONOMOUS_SETTING,
  PENDING_CHANGES_OWN_REQUESTS_SETTING,
  type PendingChangeMode,
} from "@open-workspace/core/pending-changes";
import { agentCall } from "@open-workspace/server-core/agents";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { ReviewRepository } from "./records.ts";

/*
 * Initiation-based document review holds (BP60 Part N.3, revising AP5 AGP-050 to AGP-053):
 *
 *   1. A person editing directly as themselves is NEVER held.
 *   2. Document-level strict setting ("Agent changes need review", AGP-050) ON — or a task queued before
 *      it was turned off — ALWAYS holds EVERY agent call, including the person's own secretary in conversation.
 *      If the organization does not offer worktrees, that strict hold fails closed with `not_enabled`.
 *   3. When the document-level strict setting is OFF and the organization offers worktrees (`features.worktree.enabled`):
 *      - Person's own secretary acting directly in conversation (`isOwnSecretaryConversationCall`): follows
 *        `copilot.pendingChanges.ownRequests` (default `"direct"` -> writes to main with `"by your secretary"`
 *        attribution and one-step undo; `"pending"` -> writes to a worktree).
 *      - Autonomous work (schedule, routine, flow, mention task, outside app, service account, another agent):
 *        follows `copilot.pendingChanges.autonomous` (default `"pending"` -> ALWAYS writes to a worktree;
 *        `"direct"` -> writes directly only where agent rules already allow without asking).
 */

/** Whether this call is the person's own Workspace Agent acting directly in conversation with them. */
export function isOwnSecretaryConversationCall(context: ExecutionContext): boolean {
  return context.actor.kind === "person"
    && Boolean(context.actor.agent)
    && !context.actor.agent!.onItsOwn
    && !context.delegation
    && !context.flowStep
    && context.channel !== "automation";
}

/** Whether the organization offers worktrees, by its "Offer worktrees" switch. */
export const worktreesOffered = (configuration: Pick<ConfigurationService, "value"> | undefined) =>
  async (workspace: string) => await configuration?.value<boolean>(WORKTREES_OFFERED, placesOf(workspace)) === true;

/** The refusal of a held change where the organization offers no worktrees. */
export const worktreesNotOffered = () => new WorkspaceError("not_enabled",
  "This organization does not offer worktrees; turn it on or turn off review for the document. Agent changes to this document are reviewed in a worktree, and none can be kept now.",
  { detail: { resolution: "not_enabled", review: "required" } });

/** Whether an error is the refusal above, for a way in that reads instead of writing. */
export const isNotOffered = (error: unknown) => error instanceof WorkspaceError && error.code === "not_enabled" && (error.toBody().detail as { review?: string } | undefined)?.review === "required";

export function reviewHolds(
  repository: Pick<ReviewRepository, "review">,
  tasks?: Pick<Tasks, "get">,
  offered?: (workspace: string) => Promise<boolean>,
  configuration?: Pick<ConfigurationService, "value">,
): DocumentReview["holds"] {
  const strictlyHeld = async (context: ExecutionContext, file: string) => {
    const setting = await repository.review(context.workspace, file);
    if (!setting) return false;
    if (setting.enabled) return true;
    const queued = context.taskId && setting.disabledAt !== undefined ? await tasks?.get(context.taskId) : undefined;
    return Boolean(queued && queued.createdAt < setting.disabledAt!);
  };

  return async (context: ExecutionContext, file: string) => {
    if (!agentCall(context)) return false;

    // 1. Document strict "Agent changes need review" setting overrides everything (including own requests).
    if (await strictlyHeld(context, file)) {
      if (offered && !await offered(context.workspace)) throw worktreesNotOffered();
      return true;
    }

    // 2. Without organization worktrees enabled (or when configuration is not wired), do not hold non-strict docs.
    if (!configuration) return false;
    if (offered && !await offered(context.workspace)) return false;

    // 3. Initiation-based defaults (Part N.3): own conversation defaults to direct; autonomous defaults to pending.
    const places = placesOf(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined);
    if (isOwnSecretaryConversationCall(context)) {
      const mode = await configuration.value<PendingChangeMode>(PENDING_CHANGES_OWN_REQUESTS_SETTING, places).catch(() => undefined) ?? "direct";
      return mode === "pending";
    }
    const mode = await configuration.value<PendingChangeMode>(PENDING_CHANGES_AUTONOMOUS_SETTING, places).catch(() => undefined) ?? "pending";
    return mode === "pending";
  };
}
