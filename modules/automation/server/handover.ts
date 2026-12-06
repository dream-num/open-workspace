import { flowEvents } from "@open-workspace/automation-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "@open-workspace/server-core/events";
import type { HandedItem, Handover } from "@open-workspace/server-core/handovers";
import type { AutomationRepository, DocumentFlow, Flow, RunActor } from "./repository.ts";

/*
 * A leaver's flows handed to their successor (EN1; ENT-014), in the step Drive's `drive.admin.owner.transfer` runs.
 * A flow kept as a file of the leaver's My Drive has its file handed over by Drive; what automation keeps beside it,
 * its owner, is handed here, as is the owner of a flow of one step, which has no file, and of a flow in a shared drive
 * that the leaver made.
 *
 * A flow runs as whoever turned it on, with their permission (AG-08). Handing it over does not make it run as the
 * successor behind their back: a flow that ran as the leaver is turned off, paused with the reason, and runs again
 * once the successor turns it on as themselves. That is what Google Workspace does with an Apps Script project's
 * installable triggers when their user is deleted: they stop, and the new owner sets them up again.
 */

/** Whether a flow's runs run as this person. A service account's or an agent's flow runs as them, not the person. */
const runsAs = (flow: DocumentFlow, person: string) => {
  const actor: RunActor = flow.enabledBy ?? flow.owner;
  return actor.id === person && (actor.kind === undefined || actor.kind === "person");
};

export function flowHandover(options: {
  repository: AutomationRepository;
  events: Events;
  /** Turns a flow kept as a file off with a reason its owner reads in Flows. */
  turnOff(id: string, context: ExecutionContext, paused: NonNullable<DocumentFlow["paused"]>): Promise<unknown>;
  now?: () => number;
}): Handover {
  const { repository, events } = options;
  const now = options.now ?? Date.now;
  return {
    module: "automation",
    async handOver(context, from, to) {
      const handed: HandedItem[] = [];
      const at = now();
      const reason = `Its owner left the organization and it was handed to ${to.name}. It ran as them, so it stays off until ${to.name} turns it on to run as themselves.`;
      // Flows of one step, kept apart from any file.
      const legacy = new Map<string, Flow>((await repository.flows(context.workspace)).map((flow) => [flow.id, flow]));
      const documents = await repository.documentFlows(context.workspace);
      // Hers, or on and running as her; once handed and off, running it again finds nothing more.
      const ids = new Set([...documents.filter((flow) => flow.owner.id === from || (flow.enabled && runsAs(flow, from))).map((flow) => flow.id),
        ...[...legacy.values()].filter((flow) => flow.owner.id === from).map((flow) => flow.id)]);
      for (const id of ids) {
        const document = documents.find((flow) => flow.id === id);
        const single = legacy.get(id);
        const stops = Boolean((document && document.enabled && runsAs(document, from)) || (!document && single?.enabled));
        await repository.atomically(async (store) => {
          if (single && single.owner.id === from) await store.putFlow({ ...single, owner: { ...to }, enabled: single.enabled && !stops });
          if (document && document.owner.id === from) await store.putDocumentFlow({ ...document, owner: { ...to } });
          // Owner-bound incoming webhooks must never keep firing as the departing owner or silently run as the successor.
          for (const webhook of await store.incomingWebhooks(context.workspace, { flowId: id })) {
            if (webhook.runAsKind === "owner" && webhook.runAsId === from && webhook.enabled) {
              await store.putIncomingWebhook({ ...webhook, enabled: false, updatedAt: at });
            }
          }
          await events.publish(context, flowEvents.transferred.type, { id, from, to: to.id }, { subject: id });
        });
        if (stops && document) await options.turnOff(id, context, { reason, at, by: context.actor.id });
        handed.push({ kind: "flow", id, name: document?.name ?? single?.name ?? id, ...(stops ? { reason: "Turned off: it ran as the leaver." } : {}) });
      }
      // Personal data connections are NEVER transferred to a successor (BP52 section 4.1).
      const personalConnections = await repository.dataConnections(context.workspace, { layer: "personal", ownerUserId: from });
      const kept = personalConnections.map((conn) => ({
        kind: "data_connection",
        id: conn.id,
        name: conn.name,
        reason: "Personal data connections and their sealed credentials are never transferred; the successor must connect their own credentials.",
      }));
      return { handed, kept };
    },
  };
}
