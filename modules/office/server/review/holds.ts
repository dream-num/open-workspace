import type { ExecutionContext } from "@open-workspace/core/context";
import { agentCall } from "@open-workspace/server-core/agents";
import type { DocumentReview } from "@open-workspace/server-core/document-review";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { ReviewRepository } from "./records.ts";

/*
 * The one rule every way in asks (AGP-051 to AGP-053): whether this call's change to a document's content is held
 * for review. It is, when the call is not a person's own, that is an app with a delegation, the person's Workspace
 * Agent, an agent's account or a service account, and the document's setting is on. A task queued while the
 * setting was on is still held after it is turned off, so that turning it off lets nothing waiting through to the
 * main document. A person editing as themselves is never held.
 */
export function reviewHolds(repository: Pick<ReviewRepository, "review">, tasks?: Pick<Tasks, "get">): DocumentReview["holds"] {
  return async (context: ExecutionContext, file: string) => {
    if (!agentCall(context)) return false;
    const setting = await repository.review(context.workspace, file);
    if (!setting) return false;
    if (setting.enabled) return true;
    const queued = context.taskId && setting.disabledAt !== undefined ? await tasks?.get(context.taskId) : undefined;
    return Boolean(queued && queued.createdAt < setting.disabledAt!);
  };
}
