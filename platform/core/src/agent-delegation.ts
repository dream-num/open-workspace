import { CAPABILITY_ID, type JsonSchema } from "./capability.ts";

/*
 * Agent delegations (AX1; requirements-agent-host, AGH-001 to AGH-005; docs/design/agent-host.md, section 5): what
 * lets an agent act in one place for a time. A person appoints an agent to a place, a call or a Chat space, in a role
 * there, and the appointment names the capabilities the agent may call there without asking, those it asks about
 * first and those it never calls. It records what a grant records (AGP-020), and its id is the grant id the audit
 * keeps with every act done under it (AGP-044). It is written here because Identity keeps it beside its grants, Meet
 * and Chat make it for their places, the execution pipeline reads it and My agents lists and revokes it, and none of
 * them imports another.
 *
 * - Bound to one place: a delegation for one call says nothing about the next call of the same meeting.
 * - Limited in time: it has an end when it is made, and ends earlier when it is stopped or its place does.
 * - It adds no access (AGH-001): it turns a rule's "ask first" into allowed for the capabilities on its free list,
 *   called on its place by its agent while it is in force, and refuses those on its never list. A rule that forbids
 *   still forbids (decision 0042), and the access of the identity the agent acts for is checked as for any call.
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
export const delegationSources = ["consent", "administrator", "policy"] as const;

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
  /** Capability ids the agent never calls on the place, whatever its other rules allow. */
  never: string[];
  /** Where it came from, as a grant says (AGP-020): the appointer's own act, an administrator, or a rule that made it, as a series' appointment makes one per call. */
  source: (typeof delegationSources)[number];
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
 * asked first. `never`: it is refused. `outside`: the delegation says nothing, and the rules decide as if there were
 * none: another place, another agent, a capability on no list, or a delegation not in force.
 */
export type DelegationRuling = "free" | "ask" | "never" | "outside";
export function delegationRules(delegation: AgentDelegation, call: { capability: string; place: DelegationPlace; agent: string; now: number }): DelegationRuling {
  if (!delegationInForce(delegation, call.now) || delegation.agent.id !== call.agent) return "outside";
  if (delegation.place.type !== call.place.type || delegation.place.id !== call.place.id) return "outside";
  // The stricter list wins where a capability is on several: a list never widens another.
  if (delegation.never.includes(call.capability)) return "never";
  if (delegation.ask.includes(call.capability)) return "ask";
  return delegation.free.includes(call.capability) ? "free" : "outside";
}

/** The lists a role starts with, and the most an appointer may give: what an organization's policy holds (AGH-030). */
export interface DelegationLists { free: string[]; ask: string[]; never: string[] }
const strictness = { free: 0, ask: 1, never: 2 } as const;
const listed = (lists: DelegationLists, id: string): keyof DelegationLists | undefined =>
  lists.never.includes(id) ? "never" : lists.ask.includes(id) ? "ask" : lists.free.includes(id) ? "free" : undefined;

/**
 * What is wrong with the lists an appointer chose, against the lists offered: an id that is no capability's, an id
 * on two lists, an id the offer does not have, and an id put on a list less strict than the offer's. Free, ask and
 * never are in rising strictness: an act may always be moved to a stricter list, or left out, never to a laxer one.
 */
export function delegationListProblems(chosen: DelegationLists, offered: DelegationLists): string[] {
  const problems: string[] = [];
  const all = [...chosen.free, ...chosen.ask, ...chosen.never];
  for (const id of new Set(all)) {
    const most = listed(offered, id), given = listed(chosen, id)!;
    if (!CAPABILITY_ID.test(id)) problems.push(`"${id}" is not a capability's id`);
    else if (all.filter((each) => each === id).length > 1) problems.push(`${id} is on more than one list`);
    else if (!most) problems.push(`${id} is not an act this role is offered`);
    else if (strictness[given] < strictness[most]) problems.push(`${id} is offered as ${most} and cannot be made ${given}`);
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
  type: "object", required: ["free", "ask", "never"], additionalProperties: false,
  properties: {
    free: { ...capabilityIds, description: "Capability ids the agent may call on the place without asking." },
    ask: { ...capabilityIds, description: "Capability ids the agent asks its appointer about before each call." },
    never: { ...capabilityIds, description: "Capability ids the agent never calls on the place." },
  },
} as const satisfies JsonSchema;

/** A delegation as capabilities answer it and events refer to it. */
export const agentDelegationSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "place", "role", "agent", "appointedBy", "free", "ask", "never", "source", "startsAt", "expiresAt", "revision"],
  properties: {
    id, workspace: id, place: delegationPlaceSchema, role: { enum: [...delegationRoles] }, agent: delegatedAgentSchema,
    appointedBy: { ...id, description: "Who appointed the agent, by user id." },
    free: delegationListsSchema.properties.free, ask: delegationListsSchema.properties.ask, never: delegationListsSchema.properties.never,
    source: { enum: [...delegationSources], description: "Where it came from: the appointer's own act, an administrator, or a rule that made it." },
    startsAt: { ...time, description: "When it starts to hold, in milliseconds since 1970." },
    expiresAt: { ...time, description: "When it ends at the latest, in milliseconds since 1970." },
    revision: { type: "integer", minimum: 1, description: "Raised by every change; name it when changing the delegation." },
    endedAt: time, ended: { enum: [...delegationEnds], description: "Why it ended, once it has." },
    endedBy: { ...id, description: "Who ended it, by user id, when a person did." },
  },
} as const satisfies JsonSchema;
