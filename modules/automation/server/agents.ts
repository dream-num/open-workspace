import { agentOfferOf, agentOperations, type FlowSkill } from "@open-workspace/automation-contracts/agents";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DocumentFlows } from "./documents.ts";
import type { AutomationRepository } from "./repository.ts";

/*
 * Flows offered to other agents (F4). A flow's owner offers a manual flow in its definition
 * (`document.metadata.agent`); once that revision is on, the flow is a skill of the workspace's A2A agent
 * (protocols/a2a) for those who may start it: whom it runs as, or for an organization's flow its administrators, as
 * `automation.flow.run` decides. The adapter asks this capability which skills its caller has and starts them with
 * `automation.flow.run`, so the A2A way in carries no rule of its own and widens nothing: an agent holding Ada's token
 * runs Ada's flows as Ada, and nobody else's.
 */

export function agentCapabilities(flows: DocumentFlows, repository: AutomationRepository): Capability[] {
  async function skills(context: ExecutionContext): Promise<FlowSkill[]> {
    const found: FlowSkill[] = [];
    for (const flow of await flows.documentFlows(context, "manual")) {
      if (!flow.enabled || flow.activeRevision === undefined || !flow.enabledBy) continue;
      const kept = await repository.documentFlow(context.workspace, flow.id);
      const service = kept?.enabledBy?.kind === "service";
      if (service ? !administers(context.role) : flow.enabledBy.id !== context.actor.id) continue;
      // What runs is the active revision: an offer in a draft offers nothing until it is turned on.
      const definition = (await repository.revision(context.workspace, flow.id, flow.activeRevision))?.definition;
      const offer = agentOfferOf(definition);
      if (!definition || !offer || definition.schedule) continue;
      const input = definition.input?.schema?.document as JsonSchema | undefined;
      const properties = Object.entries(((input?.properties ?? {}) as Record<string, JsonSchema>));
      const takesText = properties.length === 0 || (properties.length === 1 && [properties[0][1].type].flat().includes("string"));
      found.push({
        id: flow.id, name: flow.name, description: offer.description ?? definition.document?.summary ?? definition.document?.title ?? flow.name,
        examples: offer.examples ?? [], ...(input ? { input } : {}), takesText,
      });
    }
    return found;
  }

  const definition: CapabilityDefinition = {
    id: agentOperations.list.id, version: 1, module: "automation", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
    acts: [{ act: "read", resource: "automation.flow" }],
    channels: ["http", "mcp", "cli"], requires: { scopes: ["read"] },
    leftOut: { automation: "Not a step of flows: it says which flows other agents may start as the caller, which is a way in, not work a flow does." },
    input: agentOperations.list.input, output: agentOperations.list.output,
    description: "The caller's flows that are offered to other agents over A2A: manual flows that are on, run as the caller (or, for an organization's flow, whose administrator the caller is) and whose active revision says document.metadata.agent.offered. Each with its id, name, what it does, examples, the values it asks for and whether a message's text alone fills them. These are the skills the workspace's A2A agent shows the caller; an agent starts one with a message whose metadata.skill names it.",
  };
  return [{ definition, run: (_input, context) => skills(context) }];
}
