import { CAPABILITY_ID, type JsonSchema } from "./capability.ts";
import type { ExecutionContext } from "./context.ts";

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
 * - Bound to the place's own run: it covers only a call made in the run the place's module started for it, which
 *   marks its context with the delegation's id. Another run of the same agent, a mail run or a chat mention, is
 *   outside it, so text injected anywhere else moves nothing in the place.
 * - Limited in time: it ends when it is stopped or its place does, and at its end where it has one. Only a space's
 *   appointment may last until revoked (AGH-003).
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
 * What the agent is in its place, which decides the acts it is offered. `host`: it runs a call as its appointer does.
 * `attendee`: it attends a call for its absent person, hears and notes, and has no act of the host's (AGH-190 to
 * AGH-192). `spaceAgent`: it acts in a Chat space. A place has one delegation in force per role and agent: a call has
 * one hosting agent and may have several attending ones.
 */
export const delegationRoles = ["host", "attendee", "spaceAgent"] as const;
export type DelegationRole = (typeof delegationRoles)[number];

/** A person's own Workspace Agent, by its agent account, an organization's service account, or a credentialless identity belonging to one space. */
export const delegatedAgentKinds = ["personal", "organization", "space"] as const;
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
 * `replaced`: its appointer appointed anew for the same place and role.
 */
export const delegationEnds = ["stopped", "expired", "place_ended", "appointer_left", "agent_paused", "removed", "replaced"] as const;
export type DelegationEnd = (typeof delegationEnds)[number];
export const delegationSources = ["consent", "administrator", "policy"] as const;

/** The three lists of capability ids, in rising strictness: done without asking, asked about first, never done. */
export const delegationRulings = ["free", "ask", "never"] as const;
export type ListedRuling = (typeof delegationRulings)[number];
/** Laxness rank of each ruling (`never` = 0, `ask` = 1, `free` = 2) for policy ceiling comparisons. */
export const RULING_ORDER: Readonly<Record<ListedRuling, number>> = { never: 0, ask: 1, free: 2 };
export interface DelegationLists { free: string[]; ask: string[]; never: string[] }

export interface AgentDelegation extends DelegationLists {
  id: string;
  /** The organization. */
  workspace: string;
  place: DelegationPlace;
  role: DelegationRole;
  agent: DelegatedAgent;
  /** Who appointed it, by user id: always a person, also where a rule made the delegation for them, as a series' appointment makes one per call. */
  appointedBy: string;
  /** Where it came from, as a grant says (AGP-020): the appointer's own act, an administrator, or a rule that made it. */
  source: (typeof delegationSources)[number];
  /** Milliseconds since 1970. */
  startsAt: number;
  /** Absent for a delegation that lasts until revoked, as a grant's end is. */
  expiresAt?: number;
  /** Raised by every change, and named by whoever changes it. */
  revision: number;
  endedAt?: number;
  ended?: DelegationEnd;
  /** Who ended it, by user id, when a person did. */
  endedBy?: string;
}

/** A shared Chat appointment follows the space and the service grant, never the appointing manager's personal authority. */
export function sharedSpaceAppointment(delegation: Pick<AgentDelegation, "agent" | "place" | "role">) {
  return delegation.place.type === "chat.conversation" && delegation.role === "spaceAgent" && delegation.agent.kind !== "personal";
}

/** Whether a delegation holds at `now`: started, not ended, not past its end where it has one. */
export const delegationInForce = (delegation: Pick<AgentDelegation, "startsAt" | "expiresAt" | "endedAt">, now: number) =>
  delegation.endedAt === undefined && delegation.startsAt <= now && (delegation.expiresAt === undefined || now < delegation.expiresAt);

/**
 * What a delegation says about one call of a capability. `free`: it may run without asking. `ask`: the appointer is
 * asked first. `never`: it is refused. `outside`: the delegation says nothing about this call: another place, another
 * agent, another run than the one the place started for it, a capability on no list, or a delegation not in force.
 */
export type DelegationRuling = ListedRuling | "outside";
export interface DelegatedCall {
  capability: string;
  place: DelegationPlace;
  agent: string;
  /** The delegation the call's run is under (`appointmentOf`): its mark, or its binding; absent in any other run. */
  marked?: string;
  now: number;
}
export function delegationRules(delegation: AgentDelegation, call: DelegatedCall): DelegationRuling {
  if (!delegationInForce(delegation, call.now) || delegation.agent.id !== call.agent || call.marked !== delegation.id) return "outside";
  if (delegation.place.type !== call.place.type || delegation.place.id !== call.place.id) return "outside";
  // The stricter list wins where a capability is on several: a list never widens another.
  if (delegation.never.includes(call.capability)) return "never";
  if (delegation.ask.includes(call.capability)) return "ask";
  return delegation.free.includes(call.capability) ? "free" : "outside";
}

/**
 * Whether a call is made by or for an agent: its actor names a Workspace Agent, or is an agent or a service account.
 * The capabilities that make, widen or resume an appointment, and those that turn hearing or managed mode on, refuse
 * such a caller, so that no agent appoints itself, lifts its own hold or widens its own lists (AGH-013).
 */
export const namesAgent = (context: Pick<ExecutionContext, "actor">) =>
  Boolean(context.actor.agent) || context.actor.kind === "agent" || context.actor.kind === "service";
/** Whether a person calls for themselves: no agent on the actor and no app's delegation. Reading captions asks it (AGH-026). */
export const personInPerson = (context: Pick<ExecutionContext, "actor" | "delegation">) =>
  context.actor.kind === "person" && !context.actor.agent && !context.delegation;

const strictness: Record<ListedRuling, number> = { free: 0, ask: 1, never: 2 };
const stricter = (a: ListedRuling, b: ListedRuling): ListedRuling => strictness[a] >= strictness[b] ? a : b;

/**
 * One act a role is offered. `starts` is the list a new appointment puts it on; `most` is the laxest list it may be
 * moved to, by the appointer within the organization's policy (AGH-030, AGH-171): removing a person starts as asked
 * and may be made free, while changing who hosts starts as never and stays there.
 */
export interface DelegatedAct {
  capability: string;
  starts: ListedRuling;
  most: ListedRuling;
  /**
   * What a guard checks of the call's input before the act is free, in words. An act with one never starts as free,
   * and is never free without its guard's answer, whatever list it is on: putting it on free only lets the guard
   * decide, and never is the appointer's one way to tighten it.
   */
  guarded?: string;
  /**
   * Set for an act that is the role's alone: nobody but an agent appointed to the place does it, in the place's own
   * run, as speaking into a call is. Without it the capability is one agents also call by their ordinary rules,
   * posting a message, changing a meeting, and the role only says how it is done under an appointment.
   */
  only?: true;
}

/** What is known of one call when the delegations are asked about it. */
export interface RoleCall {
  /** What the delegation in force for the call's place, agent and run says; `outside` when none covers it. */
  listed: DelegationRuling;
  /** Whether the call's run is an appointment's: its context carries a mark, or is bound to one. */
  appointed: boolean;
  /** What the act's guard answered after seeing the input, when one is registered and answered. */
  guard?: ListedRuling;
  /** The laxest the organization's policy lets the act be now, when it is stricter than the act's own `most` (AGH-030, HAT-16). */
  policy?: ListedRuling;
}

/**
 * What an agent's call of an act a role is offered comes to, or `undefined` when the delegations say nothing and the
 * agent's ordinary rules decide, as before there were appointments.
 *
 * - A call no delegation covers is refused where its run is an appointment's (the appointment ended, or the call is
 *   for another place) and where the act is the role's alone: an agent does no host act by an appointment it does
 *   not hold (AGH-103, HAT-28). Any other run of an act agents also do by their ordinary rules is not the
 *   delegations' to decide: a person's agent still posts to Chat or changes a meeting for its person as its rules say.
 * - A never on the list stays a never.
 * - A guard's answer takes the list's place: stricter, or laxer, as a recording the appointment started is stopped
 *   without asking (AGH-171). A guarded act whose guard gave no answer, or has none registered yet, is asked about
 *   at the least, whatever list it is on.
 * - The result is never laxer than the act's `most`, nor than the organization's policy now, so an act tightened
 *   during an appointment is obeyed at its next call.
 */
export function roleActRuling(act: Pick<DelegatedAct, "most" | "guarded" | "only">, call: RoleCall): ListedRuling | undefined {
  if (call.listed === "outside") return call.appointed || act.only ? "never" : undefined;
  if (call.listed === "never") return "never";
  const answered = call.guard ?? (act.guarded === undefined ? call.listed : stricter(call.listed, "ask"));
  return stricter(stricter(answered, act.most), call.policy ?? "free");
}

/*
 * Which appointment a call's run is under. The run a place's module starts for a delegation carries its mark, which
 * lives only in that process: a run restored from storage, as an approved act run again days later is, has none. So
 * the place's module also binds the run's id, and the keeper binds the id of each request made under the delegation,
 * and a call whose context names a bound run or resumes a bound request is under that appointment too, once the
 * delegation was read again as in force. A binding is accepted only for the delegation's own agent; the ids are the
 * server's own, never a caller's input.
 */
export type AppointmentBinding = { run: string } | { request: string };
export const appointmentBindingKey = (binding: AppointmentBinding) => "run" in binding ? `run:${binding.run}` : `request:${binding.request}`;
/** The delegation a call's run is under: its mark, else the binding of its run, else that of the request it resumes. */
export function appointmentOf(call: { mark?: string; run?: string; request?: string }, bound: (key: string) => string | undefined): string | undefined {
  return call.mark ?? (call.run === undefined ? undefined : bound(appointmentBindingKey({ run: call.run })))
    ?? (call.request === undefined ? undefined : bound(appointmentBindingKey({ request: call.request })));
}

/** The lists a new appointment starts with: every offered act on the list it starts on. */
export function startingLists(offer: readonly DelegatedAct[]): DelegationLists {
  const lists: DelegationLists = { free: [], ask: [], never: [] };
  for (const act of offer) lists[act.starts].push(act.capability);
  return lists;
}

/**
 * What is wrong with the lists an appointer chose, against the acts the role is offered: an id that is no
 * capability's, an id on two lists, an id the role is not offered, and an id put on a laxer list than the act's
 * `most`. An act may always be moved to a stricter list. An offered act left off every list is not done.
 */
export function delegationListProblems(chosen: DelegationLists, offer: readonly DelegatedAct[]): string[] {
  const problems: string[] = [];
  const all = [...chosen.free, ...chosen.ask, ...chosen.never];
  for (const id of new Set(all)) {
    const act = offer.find((each) => each.capability === id);
    const given: ListedRuling = chosen.never.includes(id) ? "never" : chosen.ask.includes(id) ? "ask" : "free";
    if (!CAPABILITY_ID.test(id)) problems.push(`"${id}" is not a capability's id`);
    else if (all.filter((each) => each === id).length > 1) problems.push(`${id} is on more than one list`);
    else if (!act) problems.push(`${id} is not an act this role is offered`);
    else if (strictness[given] < strictness[act.most]) problems.push(`${id} is at most ${act.most} and cannot be made ${given}`);
  }
  return problems;
}

/** What is wrong with an offer itself: an act twice, one that starts laxer than it may ever be, a guarded one that starts free. */
export function offerProblems(offer: readonly DelegatedAct[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const act of offer) {
    if (!CAPABILITY_ID.test(act.capability)) problems.push(`"${act.capability}" is not a capability's id`);
    if (seen.has(act.capability)) problems.push(`${act.capability} is offered twice`);
    seen.add(act.capability);
    if (strictness[act.starts] < strictness[act.most]) problems.push(`${act.capability} starts as ${act.starts}, laxer than its most, ${act.most}`);
    if (act.guarded !== undefined && act.starts === "free") problems.push(`${act.capability} is guarded and cannot start as free`);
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
    kind: { enum: [...delegatedAgentKinds], description: "personal: a person's own Workspace Agent; organization: an organization's agent, a service account. space: an internal identity bound to one Chat space." },
    id, name: id, person: { ...id, description: "The person a personal agent acts for." },
  },
} as const satisfies JsonSchema;

export const delegatedActSchema = {
  type: "object", required: ["capability", "starts", "most"], additionalProperties: false,
  properties: {
    capability: { type: "string", pattern: CAPABILITY_ID.source }, starts: { enum: [...delegationRulings], description: "The list a new appointment puts it on." },
    most: { enum: [...delegationRulings], description: "The laxest list it may be moved to." },
    guarded: { type: "string", maxLength: 300, description: "What is checked of the call's input before the act is free." },
    only: { const: true, description: "Present for an act that is the role's alone." },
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
  required: ["id", "workspace", "place", "role", "agent", "appointedBy", "free", "ask", "never", "source", "startsAt", "revision"],
  properties: {
    id, workspace: id, place: delegationPlaceSchema, role: { enum: [...delegationRoles] }, agent: delegatedAgentSchema,
    appointedBy: { ...id, description: "Who appointed the agent, by user id." },
    free: delegationListsSchema.properties.free, ask: delegationListsSchema.properties.ask, never: delegationListsSchema.properties.never,
    source: { enum: [...delegationSources], description: "Where it came from: the appointer's own act, an administrator, or a rule that made it." },
    startsAt: { ...time, description: "When it starts to hold, in milliseconds since 1970." },
    expiresAt: { ...time, description: "When it ends at the latest, in milliseconds since 1970; absent for one that lasts until revoked." },
    revision: { type: "integer", minimum: 1, description: "Raised by every change; name it when changing the delegation." },
    endedAt: time, ended: { enum: [...delegationEnds], description: "Why it ended, once it has." },
    endedBy: { ...id, description: "Who ended it, by user id, when a person did." },
  },
} as const satisfies JsonSchema;
