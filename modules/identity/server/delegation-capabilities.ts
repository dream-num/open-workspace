import { sharedSpaceAppointment, agentDelegationSchema, delegationInForce, delegationRulings, type AgentDelegation, type ListedRuling } from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { DELEGATION_RESOURCE } from "./delegations.ts";
import type { DelegationRepository } from "./delegations-repository.ts";

/*
 * Appointments in My agents (AX1; AGH-005, AGP-041): each person reads the appointments they made and those of their
 * own agent, with the acts and the end of each, and revokes one there. The keeper decides who may end an appointment;
 * here a person reads and revokes only what is theirs, themselves, never through an app or an agent.
 */

/** How long an ended appointment stays listed, so that its person sees that it ended and why. Reasoned: a month, as a request's history reads. */
export const ENDED_LISTED_DAYS = 30;
const LISTED = 100;

/** An appointment as My agents shows it. */
export interface AppointmentView extends AgentDelegation {
  /** The place's name as the reader may see it; absent where they may not, and the place is shown by its kind. */
  placeName?: string;
  inForce: boolean;
  /** Each act on the lists, with what it does in a sentence, the strictest list first where the page groups them. */
  acts: { capability: string; list: ListedRuling; description?: string }[];
}

const text = { type: "string", minLength: 1 } as const;
export const appointmentSchema = {
  type: "object", required: [...agentDelegationSchema.required, "inForce", "acts"],
  properties: {
    ...agentDelegationSchema.properties,
    placeName: { ...text, description: "The place's name, where the reader may see it." },
    inForce: { type: "boolean", description: "Whether it holds now: started, not ended and not past its end." },
    acts: { type: "array", description: "Each act on its lists: done without asking (free), asked about first (ask) or never done (never).", items: {
      type: "object", required: ["capability", "list"], properties: { capability: text, list: { enum: [...delegationRulings] }, description: { type: "string", description: "What the act does, in a sentence." } },
    } },
  },
} as const;

const firstSentence = (words: string) => (/^.*?[.!?](?=\s|$)/s.exec(words.trim())?.[0] ?? words.trim()).replace(/\s+/g, " ").slice(0, 200);

export interface DelegationCapabilitiesOptions {
  port: AgentDelegations;
  repository: DelegationRepository;
  registry: Pick<CapabilityRegistry, "definitions">;
  placeName(delegation: AgentDelegation, reader: ExecutionContext): Promise<string | undefined>;
  now?(): number;
}

export function delegationCapabilities(options: DelegationCapabilitiesOptions): Capability[] {
  const { port, repository, registry } = options;
  const now = options.now ?? Date.now;

  function personOnly(context: ExecutionContext, what: string) {
    // What acts for a person is the person's own to read and take back: never an agent's, nor an app's for them.
    if (context.delegation || context.actor.kind !== "person" || context.actor.agent) throw new WorkspaceError("forbidden", `Only a person themselves can ${what}.`, { detail: { resolution: "sign_in" } });
    return context.actor.id;
  }
  const mine = (delegation: AgentDelegation, person: string) => !sharedSpaceAppointment(delegation) && (delegation.appointedBy === person || delegation.agent.person === person);

  async function view(delegation: AgentDelegation, reader: ExecutionContext): Promise<AppointmentView> {
    const described = new Map(registry.definitions().map((definition: CapabilityDefinition) => [definition.id, definition.description]));
    const name = await options.placeName(delegation, reader);
    const acts = (["never", "ask", "free"] as const).flatMap((list) => delegation[list].map((capability) => {
      const description = described.get(capability);
      return { capability, list, ...(description ? { description: firstSentence(description) } : {}) };
    }));
    return { ...delegation, ...(name ? { placeName: name } : {}), inForce: delegationInForce(delegation, now()), acts };
  }

  const base = { version: 1, module: "identity", execution: "inline", openWorld: false } as const;
  const personsOwn = "A person decides this themselves, in My agents or through a program they use at that moment; a flow that runs later does not decide it for them.";
  return [
    {
      definition: {
        ...base, id: "identity.delegation.list", kind: "query", effect: "none", idempotent: true, channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DELEGATION_RESOURCE }],
        description: `Lists the appointments of the caller's agents in the active organization (My agents): each agent appointed to one call or one Chat space, in a role, by the caller or acting for them, with what it does there without asking, asks about first and never does, when it ends, and whether it holds now. Those that ended in the last ${ENDED_LISTED_DAYS} days are listed with why they ended. The latest first.`,
        input: { type: "object", additionalProperties: false, properties: {} },
        output: { type: "object", required: ["appointments"], properties: { appointments: { type: "array", items: appointmentSchema } } },
      },
      run: async (_input, context) => {
        const person = personOnly(context, "see which appointments their agents hold");
        const listed = await repository.listed(context.workspace, person, now() - ENDED_LISTED_DAYS * 86_400_000, LISTED);
        return { appointments: await Promise.all(listed.filter((each) => !sharedSpaceAppointment(each)).map((each) => view(each, context))) };
      },
    },
    {
      definition: {
        ...base, id: "identity.delegation.revoke", kind: "command", effect: "write", idempotent: true, channels: ["http", "mcp", "cli"], leftOut: { automation: personsOwn },
        requires: { scopes: ["write"] }, acts: [{ act: "revoke", resource: DELEGATION_RESOURCE, target: "delegation" }],
        description: "Revokes one appointment of the caller's agent, named by its id from identity.delegation.list: from its agent's next act it does nothing in that place, what it was saying or doing there stops, and what it asked about there is withdrawn. Revoking one that has ended answers it as it is. Answers with the appointment.",
        input: { type: "object", additionalProperties: false, required: ["delegation"], properties: { delegation: { ...text, maxLength: 200, description: "The appointment's id." } } },
        output: appointmentSchema,
      },
      run: async ({ delegation }, context) => {
        const person = personOnly(context, "revoke an appointment of their agent");
        const found = await repository.get(String(delegation));
        if (!found || found.workspace !== context.workspace || !mine(found, person)) throw new WorkspaceError("not_found", "There is no such appointment of your agents in this organization.");
        return view(await port.end(context, found.id, "stopped"), context);
      },
    },
  ];
}
