import { randomUUID } from "node:crypto";
import type { IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { officeEvents } from "./tools/events.ts";

export interface ToolChange { capability: string; kind: string; operationId?: string; expectedRevision?: number; trustedReportingSync?: boolean }

interface Intent extends ToolChange {
  event: string;
  file: string;
  base: number;
  actor: Pick<ExecutionContext, "workspace" | "actor" | "channel" | "requestId" | "correlationId" | "causationId">;
}

/**
 * The SDK and workspace have separate databases. Before an SDK edit, persist the information needed to publish its
 * event. A worker recovers the exact committed revision by the SDK changeset's session id. An edit which the SDK
 * never accepted produces no event. Delivery can repeat safely after the workspace or its outbox comes back.
 */
export function toolChanges(database: IDatabaseAdapter, events: Events, tasks: Tasks) {
  const kind = "office.change.reconcile";
  const publish = (intent: Intent, revision: number) => events.publish({ ...intent.actor, scopes: [] }, officeEvents.changed.type,
    { id: intent.file, kind: intent.kind, capability: intent.capability, revision }, { id: intent.event, subject: intent.file });

  tasks.define({
    kind, queue: "events", maxAttempts: 100,
    description: "Publishes a document tool event after confirming the change in the collaboration database.",
    async run(intent: Intent, { task }) {
      if (await events.get(intent.event)) return;
      const context = { userID: "workspace", customData: {}, request: {} };
      const unit = await database.getUnit(context, intent.file);
      if (unit && unit.metadata.workspace === intent.actor.workspace) {
        for (let from = intent.base; from < unit.headRevision; from += 100) {
          const changes = await database.getChangesets(context, intent.file, { from, to: Math.min(from + 100, unit.headRevision) });
          const committed = changes?.find((change) => change.sid === `program:${intent.event}`);
          if (committed) { await publish(intent, committed.revision); return; }
        }
      }
      // A request lost before submission leaves an intent on its own. The SDK has no event to publish for it.
      if (Date.now() - task.createdAt < 24 * 60 * 60_000) throw new RetryLater("Waiting for the document change to commit.", 15 * 60_000);
    },
  });

  return {
    async prepare(caller: ExecutionContext, file: string, base: number, change: ToolChange) {
      const { workspace, actor, channel, requestId, correlationId, causationId } = caller;
      const intent: Intent = { ...change, file, base, event: change.operationId ?? randomUUID(), actor: { workspace, actor, channel, requestId, correlationId, causationId } };
      const task = await tasks.enqueue(kind, intent, { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId },
        { priority: "batch", runAfter: Date.now() + 1_000, idempotencyKey: change.operationId });
      return { sid: `program:${intent.event}`, publish: (revision: number) => publish(intent, revision), cancel: () => tasks.cancel(task.id) };
    },
  };
}
