import type { ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "../events/bus.ts";
import type { TaskRecord } from "./repository.ts";

/*
 * A task's end as an event (AGF-005): `workspace.task.completed`, `failed` or `cancelled`, published in the
 * transaction that ends the task (`TaskOptions.ending`), so that whoever follows it by a subscription or a callback
 * hears of it at least once. Work the workspace does for nobody in particular, such as handing on events, tells
 * nothing: an event about it would only cause more of it.
 */
export function announceEndings(events: Pick<Events, "publish">, options: { capabilityOf?(task: TaskRecord): string | undefined } = {}) {
  return async (task: TaskRecord) => {
    if (task.actor.kind === "system") return;
    const verb = task.state === "done" ? "completed" : task.state === "failed" ? "failed" : task.state === "cancelled" ? "cancelled" : undefined;
    if (!verb) return;
    const { reach: _reach, rootTask: _root, bindings: _bindings, ...actor } = task.actor;
    const context: ExecutionContext = {
      workspace: task.workspace, actor, scopes: [], channel: "automation", requestId: task.requestId,
      correlationId: task.correlationId, causationId: task.id,
    };
    const capability = options.capabilityOf?.(task);
    await events.publish(context, `workspace.task.${verb}`, {
      id: task.id, kind: task.kind, state: task.state, ...(capability ? { capability } : {}),
      ...(verb === "failed" && task.error ? { error: { code: task.error.code, message: task.error.message } } : {}),
    }, { subject: task.id });
  };
}
