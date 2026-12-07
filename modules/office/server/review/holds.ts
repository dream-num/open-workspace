import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { WORKTREES_OFFERED } from "@open-workspace/core/office-review";
import {
  PENDING_CHANGES_AUTONOMOUS_SETTING,
  PENDING_CHANGES_OWN_REQUESTS_SETTING,
  type PendingChangeMode,
} from "@open-workspace/core/pending-changes";
import { agentCall } from "@open-workspace/server-core/agents";
import { isInOwnConversation, isInQueuedOwnConversation } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { ReviewRepository } from "./records.ts";

/*
 * Initiation-based document review holds (BP60 Part N.3, revising AP5 AGP-050 to AGP-053):
 *
 *   1. A person editing directly as themselves (not in an automated flow) is NEVER held.
 *   2. Document-level strict setting ("Agent changes need review", AGP-050) ON — or a task queued before
 *      it was turned off — ALWAYS holds EVERY agent/autonomous/flow call, including the person's own secretary.
 *      If the organization does not offer worktrees, that strict hold fails closed with `not_enabled`.
 *   3. When the document-level strict setting is OFF and the organization offers worktrees (`features.worktree.enabled`):
 *      - Outside MCP/OAuth/browser agents (`context.delegation`, external `actor.kind === "agent"`, service accounts,
 *        or non-own-secretary agent calls) are PERMANENTLY forced to `pending` (worktree) even if an organization sets
 *        `copilot.pendingChanges.autonomous = "direct"` (Owner Decision A1).
 *      - Shared Drive documents ALWAYS route agent/autonomous edits to worktrees (`pending`) for safety (Owner Decision A1).
 *      - Verified own-conversation secretary call (`isOwnSecretaryConversationCall`, strictly backed by the
 *        server-only `ownConversation` symbol) editing the actor's OWN personal document: follows
 *        `copilot.pendingChanges.ownRequests` (default `"direct"` -> writes to main with `"by your secretary"`
 *        attribution and one-step undo; `"pending"` -> writes to a worktree).
 *      - Autonomous work by the person's own secretary or personal flow on a personal document: follows
 *        `copilot.pendingChanges.autonomous` (default `"pending"` -> writes to a worktree;
 *        `"direct"` -> writes directly only where agent rules already allow without asking).
 */

/** Whether this call is a verified conversation with the person's own Workspace Agent (never a mention task, flow, or forged context). */
export function isOwnSecretaryConversationCall(context: ExecutionContext): boolean {
  return isInOwnConversation(context) || isInQueuedOwnConversation(context);
}

/**
 * Whether this call comes from an outside MCP/OAuth/browser agent or non-own-secretary agent
 * (`context.delegation`, external `actor.kind === "agent"`, service account, or unverified/non-own-secretary agent).
 * Permanently forced to `pending` under Owner Decision A1 regardless of `copilot.pendingChanges.autonomous`.
 */
export function isOutsideAgentCall(context: ExecutionContext): boolean {
  if (context.delegation) return true;
  if (context.actor.kind === "agent" || context.actor.kind === "service") return true;
  if (context.actor.agent && !context.actor.agent.onItsOwn && !isOwnSecretaryConversationCall(context)) return true;
  return false;
}

/** Whether this call is made by an agent, outside app, service account, or automated flow step. */
export function isAutonomousOrAgentCall(context: ExecutionContext): boolean {
  return agentCall(context) || Boolean(context.flowStep) || context.channel === "automation";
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
  documents?: Pick<Documents, "entry"> | (() => Pick<Documents, "entry"> | undefined),
): DocumentReview["holds"] {
  const strictlyHeld = async (context: ExecutionContext, file: string) => {
    const setting = await repository.review(context.workspace, file);
    if (!setting) return false;
    if (setting.enabled) return true;
    const queued = context.taskId && setting.disabledAt !== undefined ? await tasks?.get(context.taskId) : undefined;
    return Boolean(queued && queued.createdAt < setting.disabledAt!);
  };

  const resolveDocuments = () => (typeof documents === "function" ? documents() : documents);

  return async (context: ExecutionContext, file: string) => {
    if (!isAutonomousOrAgentCall(context)) return false;

    // 1. Document strict "Agent changes need review" setting overrides everything (including own requests).
    if (await strictlyHeld(context, file)) {
      if (offered && !await offered(context.workspace)) throw worktreesNotOffered();
      return true;
    }

    // 2. Without organization worktrees enabled (or when configuration is not wired), do not hold non-strict docs.
    if (!configuration) return false;
    if (offered && !await offered(context.workspace)) return false;

    // 3. Initiation-based defaults (Part N.3): verified own conversation on actor's OWN personal doc defaults to direct;
    //    everything else (mention tasks, personal/org flows, another person's document, schedules, routines, outside apps) defaults to pending.
    //    If the copilot pending-changes settings are not declared in this deployment (e.g. copilot is not loaded), do not hold non-strict docs.
    const readMode = async (key: string, at: ReturnType<typeof placesOf>, fallback: PendingChangeMode): Promise<PendingChangeMode | "unregistered"> => {
      try {
        return (await configuration.value<PendingChangeMode>(key, at)) ?? fallback;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_found") return "unregistered";
        return fallback;
      }
    };
    const places = placesOf(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined);
    const autoMode = await readMode(PENDING_CHANGES_AUTONOMOUS_SETTING, places, "pending");
    if (autoMode === "unregistered") return false;

    // Owner Decision A1: outside MCP/OAuth/browser agents & non-own-secretary agents are permanently forced to pending,
    // even when an organization sets `copilot.pendingChanges.autonomous = "direct"`.
    if (isOutsideAgentCall(context)) return true;

    const docs = resolveDocuments();
    const entry = docs ? await docs.entry(context.workspace, file).catch(() => undefined) : undefined;
    // Owner Decision A1: keep Shared Drive edits routing to worktrees (`pending`) for safety.
    if (entry?.sharedDriveId) return true;

    if (isOwnSecretaryConversationCall(context)) {
      // Only treat as ownRequests when the file is unambiguously the actor's own personal document (never another person's or Shared Drive).
      const isOwnPersonalDoc = docs ? Boolean(entry && !entry.sharedDriveId && (entry.owner ?? entry.accessOwner) === context.actor.id) : true;
      if (isOwnPersonalDoc) {
        const mode = await readMode(PENDING_CHANGES_OWN_REQUESTS_SETTING, places, "direct");
        if (mode === "unregistered") return false;
        return mode === "pending";
      }
    }
    return autoMode === "pending";
  };
}
