import { CAPABILITY_ID, type JsonSchema } from "./capability.ts";

/*
 * Agent delegations (AX1; docs/design/agent-host.md, section 5): what lets an agent act in one place for a time. A
 * person appoints an agent to a place, a call or a Chat space, in a role there, and the appointment names the
 * capabilities the agent may call there without asking and those it asks about first. It is written here because the
 * module that owns a place keeps its delegations, the execution pipeline reads them, and My agents lists and stops
 * them, and none of the three imports another.
 *
 * - Bound to one place: a delegation for one call says nothing about the next call of the same meeting.
 * - Limited in time: it has an end when it is made, and ends earlier when it is stopped or its place does.
 * - Narrowing only: it turns a rule's "ask first" into allowed for the capabilities on its free list, called on its
 *   place by its agent while it is in force. A rule that forbids still forbids (decision 0042), and the access of the
 *   identity the agent acts for is checked as for any call.
 * - Kept by the server and read at each call, so that taking it back holds for the next call (decision 0069, item 2).
 */

/** The kinds of place an agent can be appointed to, by the resource type of the place. */
export const delegationPlaces = ["rtc.call", "chat.conversation"] as const;
export type DelegationPlaceType = (typeof delegationPlaces)[number];
export interface DelegationPlace { type: DelegationPlaceType; id: string }

/**
 * What the agent is in its place. `host`: it runs a call as its appointer does. `spaceAgent`: it answers in a Chat
 * space. A later package adds its own role with its own lists.
 */
export const delegationRoles = ["host", "spaceAgent"] as const;
export type DelegationRole = (typeof delegationRoles)[number];

/** A person's own Workspace Agent, by its agent account, or an organization's agent, by its service account. */
export const delegatedAgentKinds = ["personal", "organization"] as const;
export interface DelegatedAgent {
  kind: (typeof delegatedAgentKinds)[number];
  /** The agent account's id, or the service account's. */
  id: string;
  name: string;
  /** The person a personal agent acts for, and for nobody else. */
  person?: string;
}

/**
 * Why a delegation ended. `stopped`: someone who may stopped it. `expired`: its time ran out. `place_ended`: the call
 * ended or the space was deleted. `appointer_left`: whoever appointed it may no longer appoint there. `agent_paused`:
 * its person paused the agent, or its service account was disabled. `removed`: the agent was removed from the place.
 * `replaced`: a newer appointment of the same place took over.
 */
export const delegationEnds = ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"] as const;
export type DelegationEnd = (typeof delegationEnds)[number];

export interface AgentDelegation {
  id: string;
  /** The organization. */
  workspace: string;
  place: DelegationPlace;
  role: DelegationRole;
  agent: DelegatedAgent;
  /** Who appointed it, by user id. */
  appointedBy: string;
  /** Capability ids the agent may call on the place without asking. */
  free: string[];
  /** Capability ids the agent asks its appointer about before each call. */
  ask: string[];
  /** Milliseconds since 1970. */
  startsAt: number;
  expiresAt: number;
  /** Raised by every change, and named by whoever changes it. */
  revision: number;
  endedAt?: number;
  ended?: DelegationEnd;
  /** Who ended it, by user id, when a person did. */
  endedBy?: string;
}

/** Whether a delegation holds at `now`: started, not ended, not past its end. */
export const delegationInForce = (delegation: Pick<AgentDelegation, "startsAt" | "expiresAt" | "endedAt">, now: number) =>
  delegation.endedAt === undefined && delegation.startsAt <= now && now < delegation.expiresAt;

/**
 * What a delegation says about one call of a capability. `free`: it may run without asking. `ask`: the appointer is
 * asked first. `outside`: the delegation says nothing, and the rules decide as if there were none: another place,
 * another agent, a capability on neither list, or a delegation not in force.
 */
export type DelegationRuling = "free" | "ask" | "outside";
export function delegationRules(delegation: AgentDelegation, call: { capability: string; place: DelegationPlace; agent: string; now: number }): DelegationRuling {
  if (!delegationInForce(delegation, call.now) || delegation.agent.id !== call.agent) return "outside";
  if (delegation.place.type !== call.place.type || delegation.place.id !== call.place.id) return "outside";
  // Asking wins where a capability is on both lists: a list never widens the other.
  if (delegation.ask.includes(call.capability)) return "ask";
  return delegation.free.includes(call.capability) ? "free" : "outside";
}

/** The lists a role starts with, and the most an appointer may give: what an organization's setting holds. */
export interface DelegationLists { free: string[]; ask: string[] }

/**
 * What is wrong with the lists an appointer chose, against the lists offered: an id that is no capability's, an id
 * on both lists, an id the offer does not have, and an id made free that the offer only lets the agent ask about.
 * Moving an act from free to ask is always allowed; the other way is not.
 */
export function delegationListProblems(chosen: DelegationLists, offered: DelegationLists): string[] {
  const problems: string[] = [];
  const known = new Set([...offered.free, ...offered.ask]);
  for (const id of new Set([...chosen.free, ...chosen.ask])) {
    if (!CAPABILITY_ID.test(id)) problems.push(`"${id}" is not a capability's id`);
    else if (!known.has(id)) problems.push(`${id} is not an act this role is offered`);
  }
  for (const id of chosen.free) {
    if (chosen.ask.includes(id)) problems.push(`${id} is on both lists`);
    else if (known.has(id) && !offered.free.includes(id)) problems.push(`${id} is asked about first and cannot be made free`);
  }
  return problems;
}

const id = { type: "string", minLength: 1, maxLength: 200 } as const;
const capabilityIds = { type: "array", uniqueItems: true, maxItems: 200, items: { type: "string", pattern: CAPABILITY_ID.source } } as const;
const time = { type: "integer", minimum: 0 } as const;

export const delegationPlaceSchema = {
  type: "object", required: ["type", "id"], additionalProperties: false,
  properties: { type: { enum: [...delegationPlaces], description: "The resource type of the place: a call or a Chat conversation." }, id },
} as const satisfies JsonSchema;

export const delegatedAgentSchema = {
  type: "object", required: ["kind", "id", "name"], additionalProperties: false,
  properties: {
    kind: { enum: [...delegatedAgentKinds], description: "personal: a person's own Workspace Agent; organization: an organization's agent, a service account." },
    id, name: id, person: { ...id, description: "The person a personal agent acts for." },
  },
} as const satisfies JsonSchema;

export const delegationListsSchema = {
  type: "object", required: ["free", "ask"], additionalProperties: false,
  properties: {
    free: { ...capabilityIds, description: "Capability ids the agent may call on the place without asking." },
    ask: { ...capabilityIds, description: "Capability ids the agent asks its appointer about before each call." },
  },
} as const satisfies JsonSchema;

/** A delegation as capabilities answer it and events refer to it. */
export const agentDelegationSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "place", "role", "agent", "appointedBy", "free", "ask", "startsAt", "expiresAt", "revision"],
  properties: {
    id, workspace: id, place: delegationPlaceSchema, role: { enum: [...delegationRoles] }, agent: delegatedAgentSchema,
    appointedBy: { ...id, description: "Who appointed the agent, by user id." },
    free: delegationListsSchema.properties.free, ask: delegationListsSchema.properties.ask,
    startsAt: { ...time, description: "When it starts to hold, in milliseconds since 1970." },
    expiresAt: { ...time, description: "When it ends at the latest, in milliseconds since 1970." },
    revision: { type: "integer", minimum: 1, description: "Raised by every change; name it when changing the delegation." },
    endedAt: time, ended: { enum: [...delegationEnds], description: "Why it ended, once it has." },
    endedBy: { ...id, description: "Who ended it, by user id, when a person did." },
  },
} as const satisfies JsonSchema;
