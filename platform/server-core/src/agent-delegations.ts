import {
  sharedSpaceAppointment, appointmentBindingKey, appointmentOf, delegationInForce, delegationRules, offerProblems, roleActRuling,
  type AgentDelegation, type AppointmentBinding, type DelegatedAct, type DelegationEnd, type DelegationLists, type DelegationPlace, type DelegationPlaceType, type DelegationRole, type ListedRuling,
} from "@open-workspace/core/agent-delegation";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Agent delegations, as the parts that make them, keep them, read them and show them reach each other (AX1;
 * requirements-agent-host, AGH-001 to AGH-005; docs/design/agent-host.md, sections 5 and 6). Identity keeps them
 * beside its grants, since an appointment is a grant bound to one place (decision 0072, item 2) and My agents lists
 * and revokes it there. Meet makes one for a call and Chat one for a space, each after its own check of who may
 * appoint; the execution pipeline asks before an agent's call. None of them imports another.
 *
 * - A delegation covers only the run its place's module started for it. That module marks the run's context with
 *   `withAppointment` and binds the run's id with `bind`. The mark lives in one process and under a symbol, so the
 *   module that runs the agent, which builds each call's context anew, carries it onto that run's own calls with
 *   `carryAppointment`, and onto no other run's. A run restored from storage has no mark: the module that runs it
 *   looks its own run's id up (`runAppointment`) and marks the restored run again. A run's id is the engine's own,
 *   never the chain's `correlationId`, which events, queued tasks and flows copy onto what the run causes: what a
 *   run causes downstream is no appointment's run (the review of 2026-12-04). An asked act that runs after its
 *   approval, perhaps days later, is the appointment's by the binding of its request, which the pipeline makes when
 *   the request is made under the delegation. `rule` takes a binding only for the delegation's own agent, and reads
 *   the delegation again as in force.
 * - `rule` answers only for a context that names an agent, and only for a capability a role is offered (`HOST_ACTS`).
 *   In an appointment's run it always answers: "free" lets a call the rules would ask about run, "ask" asks, "never"
 *   refuses, and a call no delegation covers, because it ended or the call is for another place, is refused as
 *   `unappointed`, with `forbidden`, by the pipeline (AGH-103, HAT-28). An act that is a role's alone, as speaking
 *   into a call is, is refused so in any run. For every other call it answers nothing, and the agent's ordinary rules
 *   decide as they did before there were appointments: a person's own agent still posts to Chat, changes a meeting
 *   or records for its person where its rules let it (`roleActRuling`). A rule that forbids was applied before it
 *   was asked, and stays (decision 0042).
 * - "Ask" goes to whom the role says: a host's to its appointer, a space agent's to any one manager of the space
 *   (AGH-171, AGH-227). An approved act is checked against the delegation again when it runs.
 * - A delegation ends by events, not by waiting to be read: the keeper ends those of a member who was suspended or
 *   removed and of an agent that was paused when that is committed, and the place's module ends them when its place
 *   ends or its appointer loses the right to appoint there (AGH-004). `ended` and a sweep are the net beneath.
 * - An end is told to whoever listens, at once on the machine that made it and by a notice on the others.
 * - Identity provides both ports (`modules/identity/server/delegations.ts`); the pipeline asks `rule` through what
 *   Identity registers with the capability registry (`registerAgentDelegations`).
 */

const appointed = Symbol("the appointment a run was started under");
const appointedPlace = Symbol("the place a run was started for under an appointment");
type Marked = ExecutionContext & { [appointed]?: string; [appointedPlace]?: DelegationPlace };
/**
 * The context of the run a place's module starts for a delegation. Only that module calls it, for a delegation it just
 * read as in force. The names say appointment, since `context.delegation` is another thing: an app's grant.
 */
export function withAppointment(context: ExecutionContext, delegation: Pick<AgentDelegation, "id"> & Partial<Pick<AgentDelegation, "place">>): ExecutionContext {
  return Object.assign({ ...context }, { [appointed]: delegation.id, ...(delegation.place ? { [appointedPlace]: delegation.place } : {}) });
}
/** The delegation a context is marked with, or `undefined`: the mark is under a symbol, so no caller's input and no queue's copy carries it. */
export const appointmentMark = (context: ExecutionContext): string | undefined => (context as Marked)[appointed];
/** The place (`rtc.call` or `chat.conversation`) an appointed run's context was marked with, for per-place metering and budgets (AGH-031). */
export const appointmentPlace = (context: ExecutionContext): DelegationPlace | undefined => (context as Marked)[appointedPlace];
/**
 * A call's context with the mark of the run it belongs to: for the module that runs an agent and builds each call's
 * context field by field. `run` is the context the run was started with; a run that has no mark gives none.
 */
export function carryAppointment(run: ExecutionContext, call: ExecutionContext): ExecutionContext {
  const mark = appointmentMark(run);
  const place = appointmentPlace(run);
  return mark === undefined && place === undefined ? call : Object.assign({ ...call }, { ...(mark !== undefined ? { [appointed]: mark } : {}), ...(place !== undefined ? { [appointedPlace]: place } : {}) });
}

/** What the module that owns a kind of place says about its places, for the delegations bound to them. */
export interface DelegationPlaceRules {
  /** The place type it answers for, as delegations name it. */
  place: DelegationPlaceType;
  /**
   * Why a delegation no longer holds by its place, or `undefined` while it does: the place ended, or whoever
   * appointed is no longer one who may. The net under the module's own events, asked by the sweep.
   */
  ended(delegation: AgentDelegation): Promise<Extract<DelegationEnd, "place_ended" | "appointer_left"> | undefined>;
  /** Whether this person may stop a delegation of the place besides its appointer and an administrator: a call's co-hosts, a space's managers. */
  mayStop(context: ExecutionContext, delegation: AgentDelegation): Promise<boolean>;
  /** Whether this person may read the appointed agent's activity in this place (AGH-033): defaults to `mayStop`. */
  mayReadActivity?(context: ExecutionContext, delegation: AgentDelegation): Promise<boolean>;
  /** The place's name as this reader may see it, for My agents; `undefined` where they may not, and the place is shown by its kind. */
  name?(delegation: AgentDelegation, reader: ExecutionContext): Promise<string | undefined>;
  /** Whether the appointed agent is currently held (a host took over) at this place (AGH-175). */
  held?(delegation: AgentDelegation): Promise<boolean>;
}

/** Whether a person may have an agent appointed in a role now, and why not: what a place shows before appointing (HAT-04). */
export type Appointing = { allowed: true } | {
  allowed: false;
  because: string;
  /** The organization's rule that forbids it, and the level that set it, where a rule does (AGH-030). */
  rule?: { key: string; level: string };
};

/**
 * What a module asks for when it appoints: everything of a delegation the keeper does not make itself. `appointedBy`
 * is always named: it is the caller, or, where a rule makes the delegation, the person in whose name it is made, as a
 * series' appointment is made when someone else starts the call.
 */
export type NewDelegation = Pick<AgentDelegation, "place" | "role" | "agent" | "appointedBy" | "free" | "ask" | "never" | "source"> & {
  /** At most a short time after it is made (`APPOINT_AHEAD_MS` of the keeper); now when absent. */
  startsAt?: number;
  /** Absent: the place's default end, a day for a call and 90 days for a space. `null`: until revoked, where the organization allows it. */
  expiresAt?: number | null;
};

/** How a capability names the place it acts on, so that a delegation of that place can cover its calls. */
export interface DelegatedPlaceOf {
  /** The place a call with this input acts on, or `undefined` when it names none. It may read: a session's call, a thread's conversation. */
  (input: Readonly<Record<string, unknown>>, context: ExecutionContext): Promise<DelegationPlace | undefined> | DelegationPlace | undefined;
}

/** What `rule` answers for one call. */
export interface DelegationAnswer {
  ruling: ListedRuling;
  /** The delegation that says so; absent for `unappointed`. */
  delegation?: AgentDelegation;
  /** `list`: the delegation's lists. `guard`: a guard that saw the input. `unappointed`: an appointment's run or a role's own act, and no delegation covers the call. `held`: a host took over from the agent (AGH-175). */
  because: "list" | "guard" | "unappointed" | "held";
  /** Who is asked, for `ask`: the appointer, or the managers of the place. */
  asks?: "appointer" | "managers";
  /**
   * For `unappointed`, where the run's own delegation was read and no longer holds: why it ended, `expired` also for
   * one whose time ran out before anything ended it. The refusal says it, so that a late act is refused with that
   * reason (HAT-02). Absent where the delegation holds and the call is for another place, or the run has none.
   */
  ended?: DelegationEnd;
  /** The rule of the organization's policy that held the answer stricter than the lists and the guard gave, and who set it (AGH-030, HAT-16). */
  policy?: { key: string; level: string };
}

export interface AgentDelegations {
  register(rules: DelegationPlaceRules): void;
  /**
   * Records an appointment, which the calling module checked: who may appoint at the place, and that the agent is the
   * appointer's own or an organization's that the place was given (AGH-002). Its lists were checked against the role's
   * offer. A place has one delegation in force per role and agent, and one hosting or managing agent: appointing
   * again by the same appointer answers the one in force, or replaces it where the agent differs; while another
   * person's agent holds the role it is refused as a `conflict` (AGH-025, HAT-15). Answers the delegation as it is kept:
   * its `expiresAt` is the end it got, which may be earlier than asked, a call's a day after it starts at the latest
   * and a space's within the organization's longest grant, and absent only where it lasts until revoked. The place's
   * module tells the appointer that end (the lead's reading, 2026-12-04).
   */
  appoint(context: ExecutionContext, delegation: NewDelegation): Promise<AgentDelegation>;
  /** The delegations in force at a place, of every role: a call's hosting agent and its attending ones. */
  inForce(workspace: string, place: DelegationPlace): Promise<AgentDelegation[]>;
  /** Changes the lists or the end of a delegation at the revision read, as its appointer. Answers it as kept, with the end it got, cut as `appoint` cuts it. */
  update(context: ExecutionContext, delegation: string, revision: number, change: Partial<DelegationLists> & { expiresAt?: number | null }): Promise<AgentDelegation>;
  /** Ends a delegation: its appointer, an administrator, whoever its place lets stop it, or the workspace itself with a reason. Ending twice ends once. */
  end(context: ExecutionContext, delegation: string, reason: DelegationEnd): Promise<AgentDelegation>;
  /**
   * Binds a run or a request to a delegation in force, so that its calls are known as the appointment's where the mark
   * is gone: the place's module binds the run's id when it starts the run, and the pipeline binds each request made
   * under the delegation. A key is bound once. A binding rules nothing once its delegation ended, and is kept: a
   * late call by it is known as the appointment's and refused, where without it the agent's ordinary rules would decide.
   */
  bind(delegation: string, binding: AppointmentBinding): Promise<void>;
  /**
   * The delegation a run of the agent was bound to, by the run's own id as its engine keeps it, ended or not: for the
   * engine to mark a run it restores from storage with `withAppointment` again. A run's id is never a chain's
   * `correlationId`, which work the run causes carries too.
   */
  runAppointment(workspace: string, run: string): Promise<string | undefined>;
  /** Told of every end, whoever made it. Answers the function that stops listening. */
  onEnd(listener: (delegation: AgentDelegation) => void): () => void;
  /**
   * What the delegations say about an agent's call, or `undefined` where they say nothing: a capability no role is
   * offered, or one agents also call by their ordinary rules, in a run that is no appointment's. Asked by the pipeline
   * for a context whose actor names an agent or is a service account, after the rules and before a request is made,
   * and again when an approved act runs, where the request's binding stands for the mark: `resumes` names the
   * request whose approval the call runs under, which the pipeline found by the act's fingerprint or its module pinned.
   */
  rule(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id">, input: Readonly<Record<string, unknown>>, resumes?: { request: string }): Promise<DelegationAnswer | undefined>;
  /** The delegations in force of one agent, across places: what My agents lists (AGH-005, AGP-041). */
  of(workspace: string, agent: string): Promise<AgentDelegation[]>;
  /**
   * Whether the caller may have their agent appointed in this role now, by who they are and the organization's rules:
   * a place shows appointing disabled with the answer's reason, and the rule and level where a rule says so (HAT-04).
   * `appoint` refuses the same, whatever the place showed. The place's own check of who may appoint there is its own.
   */
  mayAppoint(context: ExecutionContext, role: DelegationRole): Promise<Appointing>;
  /**
   * One delegation of the organization by its id, as it is now, ended or not; `undefined` where it has none. A place's
   * module reads it to tell an appointment that ended, and how, from one that has not begun.
   */
  get(workspace: string, delegation: string): Promise<AgentDelegation | undefined>;
  /** Withdraws all waiting confirmation requests bound to this delegation, e.g. when a host takes over (AGH-175). */
  withdrawRequests?(workspace: string, delegation: string, reason: string): Promise<number>;
  /** The ids of confirmation requests bound to this delegation, for surfacing in-call pending confirmations (AGH-171). */
  boundRequests?(workspace: string, delegation: string): Promise<string[]>;
}

export const AGENT_DELEGATIONS = token<AgentDelegations>("workspace.agent-delegations", "appointments of agents to one place for a time, kept beside the grants");

/**
 * What the organization's policy says of appointments now (AGH-030), for the keeper to hold every answer to: the
 * module that keeps the agents' rules at decision 0042's levels provides it, and the keeper asks at each call, so
 * that an act tightened during an appointment is obeyed at its next call (HAT-16). Without a provider nothing is
 * narrower than the role's own offer.
 */
export interface DelegationPolicy {
  /**
   * The laxest the organization lets an appointed agent's act be now for this appointer, with the rule that says so
   * and the level that set it; `undefined` where no rule narrows the act below its `most`.
   */
  most(workspace: string, appointer: string, role: DelegationRole, capability: string): Promise<{ ruling: ListedRuling; rule: { key: string; level: string }; locked?: { level: string; reason: string } } | undefined>;
  /**
   * The rule that forbids this person to have an agent appointed in the role now, with the level that set it and why
   * in words, or `undefined` where none does: an organization may forbid hosting agents for a group (AGH-030, HAT-04).
   */
  appointing?(workspace: string, appointer: string, role: DelegationRole): Promise<{ rule: { key: string; level: string }; because: string } | undefined>;
  /** Four-level room hearing policy for this person's hosting agent (AGH-030): whether hearing is allowed, and whether with guests present. */
  hearing?(workspace: string, appointer: string): Promise<{
    allowed: boolean;
    withGuests: boolean;
    rule?: { key: string; level: string; locked?: { level: string; reason: string } };
    because?: string;
    guestsRule?: { key: string; level: string; locked?: { level: string; reason: string } };
    guestsBecause?: string;
  }>;
  /** Four-level space-agent policy for this person (AGH-030): whether managed mode and organization-agent appointments are allowed. */
  space?(workspace: string, appointer: string): Promise<{
    managedMode: boolean;
    organizationAgent: boolean;
    managedModeRule?: { key: string; level: string; locked?: { level: string; reason: string } };
    managedBecause?: string;
    organizationAgentRule?: { key: string; level: string; locked?: { level: string; reason: string } };
    organizationBecause?: string;
  }>;
}
/** Looked up when asked: the module that provides it starts after the keeper. */
export const DELEGATION_POLICY = token<DelegationPolicy>("workspace.delegation-policy", "the organization's rules for agents appointed to a place", "on-use");

/*
 * Host acts (section 6): what an appointed agent may do in a place, by role, said by the module that offers each act.
 * An entry names a capability of the module's own; the live loop offers the registered acts of the delegation's role
 * to the agent's run as its tools, through the capability registry, so every call is checked by the pipeline. A
 * feature of a later package, polls, presenting, breakouts, registers its acts here and is imported by nobody. An
 * attending agent is offered the acts of its own role, never the host's (AGH-192).
 */
export interface HostAct extends DelegatedAct {
  /** The role the act belongs to. */
  role: DelegationRole;
  /** The place a call acts on, from its input: most name the call in a property. */
  placeOf: DelegatedPlaceOf;
  /**
   * Sees the call's input and answers what the lists cannot say: whose recording, whom to admit, whose message. Its
   * answer holds within the act's `most` (`roleActRuling`). An act declared `guarded` is asked about at the least,
   * whatever list it is on, until its guard is registered and answers.
   */
  guard?(input: Readonly<Record<string, unknown>>, context: ExecutionContext, delegation: AgentDelegation): Promise<ListedRuling | undefined>;
  /** One sentence for the agent's run on when the act is the role's to do. English; the model is told, not the page. */
  when: string;
}

export interface HostActs {
  register(act: HostAct): void;
  /** Attaches or replaces the guard on a guarded act for a role; works whether registered before or after. */
  setGuard?(role: DelegationRole, capability: string, guard: NonNullable<HostAct["guard"]>): void;
  /** The acts registered for a role, in the order of registration. */
  of(role: DelegationRole): HostAct[];
  /** The registration of a capability, by whatever role offers it, or none: what tells `rule` that a capability is a role's act. */
  act(capability: string): HostAct[];
}

export const HOST_ACTS = token<HostActs>("workspace.host-acts", "the acts modules offer to an agent appointed to a place, by role");

/** What `HostActs.register` throws: an act that breaks the rules of an offer, with every reason. */
export class HostActError extends Error {}

/**
 * The registry of host acts, kept in memory by whoever provides `HOST_ACTS`: acts are registered as modules start and
 * read at each call. An act is refused when it is registered twice for a role, when it breaks the rules of an offer
 * (`offerProblems`), and when it has a guard it does not declare: a guard may answer laxer than the list, so the offer
 * must say that the act has one.
 */
export function hostActs(): HostActs {
  const acts: HostAct[] = [];
  const pendingGuards = new Map<string, NonNullable<HostAct["guard"]>>();
  const keyOf = (role: DelegationRole, capability: string) => `${role}:${capability}`;
  return {
    register(act) {
      const problems = offerProblems([...acts.filter((each) => each.role === act.role), act]);
      if (act.guard && act.guarded === undefined) problems.push(`${act.capability} has a guard and does not say what it checks (guarded)`);
      if (!act.when.trim()) problems.push(`${act.capability} does not say when the act is the role's to do`);
      if (problems.length) throw new HostActError(`A host act of the role ${act.role} breaks the rules of its offer: ${problems.join("; ")}.`);
      const pending = pendingGuards.get(keyOf(act.role, act.capability));
      if (pending && act.guarded !== undefined && !act.guard) {
        acts.push({ ...act, guard: pending });
        pendingGuards.delete(keyOf(act.role, act.capability));
      } else {
        acts.push(act);
      }
    },
    setGuard(role, capability, guard) {
      const existing = acts.find((each) => each.role === role && each.capability === capability);
      if (existing) {
        if (existing.guarded === undefined) throw new HostActError(`${capability} on ${role} is not declared guarded.`);
        existing.guard = guard;
      } else {
        pendingGuards.set(keyOf(role, capability), guard);
      }
    },
    of: (role) => acts.filter((act) => act.role === role),
    act: (capability) => acts.filter((act) => act.capability === capability),
  };
}

/** What `delegationRuling` reads of whoever keeps the delegations: nothing is kept between two calls. */
export interface DelegationReads {
  acts: Pick<HostActs, "act">;
  /** The delegation with this id in the organization, ended or not. */
  delegation(workspace: string, id: string): Promise<AgentDelegation | undefined>;
  /** The delegation a run or a request was bound to, by `appointmentBindingKey`; a binding is kept past its delegation's end. */
  bound(workspace: string, key: string): Promise<string | undefined>;
  /** The organization's policy now, where a module provides one. */
  policy?(): DelegationPolicy | undefined;
  /** Whether the agent is currently held at its place (a host took over, AGH-175). */
  held?(delegation: AgentDelegation): Promise<boolean>;
  now(): number;
}

/** The agent a context names: a person's Workspace Agent on its actor, or an agent's or a service account's own id. */
export const agentOfContext = (context: Pick<ExecutionContext, "actor">): string | undefined =>
  context.actor.agent?.id ?? (context.actor.kind === "agent" || context.actor.kind === "service" ? context.actor.id : undefined);

/**
 * `AgentDelegations.rule`, from what the keeper reads (section 5 of the design): the one place that decides what an
 * appointment says of a call, for the keeper and for the tests of the pipeline.
 *
 * 1. A capability no role is offered: nothing.
 * 2. Which appointment the run is under: its mark, else the binding of the request it resumes. Nothing of the
 *    context's chain counts: `correlationId` is copied onto events, tasks and flows the run causes. A binding counts
 *    only for the delegation's own agent. A run under none: nothing, unless the act is a role's alone.
 * 3. The run is an appointment's. The delegation must be the context's agent's, in force, of a role that is offered
 *    the capability, for the place the input names, with the capability on one of its lists; else the call is refused
 *    as `unappointed`, with why the delegation ended where it did. A request bound to another delegation is refused so too.
 * 4. Never stays never. Else the act's guard sees the input, and a guard that fails asks. The answer is held to the
 *    act's `most` and to the organization's policy as it is now (`roleActRuling`).
 */
export async function delegationRuling(reads: DelegationReads, context: ExecutionContext, definition: Pick<CapabilityDefinition, "id"> & Partial<Pick<CapabilityDefinition, "effect">>,
  input: Readonly<Record<string, unknown>>, resumes?: { request: string }): Promise<DelegationAnswer | undefined> {
  const acts = reads.acts.act(definition.id);
  const unappointed = (ended?: DelegationEnd): DelegationAnswer => ({ ruling: "never", because: "unappointed", ...(ended && { ended }) });
  const agent = agentOfContext(context);
  const mark = appointmentMark(context);
  const request = resumes === undefined ? undefined : await reads.bound(context.workspace, appointmentBindingKey({ request: resumes.request }));
  const under = appointmentOf({ mark, ...(resumes && { request: resumes.request }) }, () => request);
  if (!acts.length) {
    // Hard invariant (AGH-192, HAT-66): an attending agent's run NEVER executes any non-read capability
    // outside its role's acts (never votes in polls/quizzes, never accepts to-dos/commitments, never mutates anything).
    if (under !== undefined && definition.effect !== "none") {
      const delegation = await reads.delegation(context.workspace, under);
      if (delegation && (delegation.role === "attendee" || delegation.agent.kind === "space") && agent !== undefined && delegation.agent.id === agent && delegation.workspace === context.workspace) {
        return { ruling: "never", delegation, because: "unappointed" };
      }
    }
    return undefined;
  }
  // Outside any appointment the delegations speak only of what nobody but an appointed agent does.
  const otherwise = acts.some((act) => act.only) ? unappointed() : undefined;
  if (under === undefined) return otherwise;
  const delegation = await reads.delegation(context.workspace, under);
  // A binding is taken only for the delegation's own agent: another agent's run by that id is not the appointment's.
  if (mark === undefined && (!delegation || agent === undefined || delegation.agent.id !== agent)) return otherwise;
  if (!delegation || agent === undefined || delegation.agent.id !== agent || delegation.workspace !== context.workspace) return unappointed();
  if (sharedSpaceAppointment(delegation) && (context.actor.kind !== "service" || context.actor.id !== delegation.agent.id)) return unappointed();
  // A personal agent delegation is bound to its appointer: another person's actor never acts under it (AGH-002).
  if (delegation.agent.kind === "personal" && context.actor.id !== delegation.appointedBy) return unappointed();
  // An approved act runs under the appointment it was asked under, and under no other.
  if (request !== undefined && request !== delegation.id) return unappointed();
  const now = reads.now();
  if (!delegationInForce(delegation, now)) {
    return unappointed(delegation.ended ?? (delegation.endedAt === undefined && delegation.expiresAt !== undefined && delegation.expiresAt <= now ? "expired" : undefined));
  }
  // An attending agent is offered the acts of its own role, never the host's (AGH-192).
  const act = acts.find((each) => each.role === delegation.role);
  if (!act) return unappointed();
  let place: DelegationPlace | undefined;
  try { place = await act.placeOf(input, context); } catch { place = undefined; }
  if (!place) return unappointed();
  const listed = delegationRules(delegation, { capability: definition.id, place, agent, marked: delegation.id, now });
  if (listed === "outside") return unappointed();
  // While a host has taken over (held), the agent performs no host acts until resumed (AGH-175).
  if (await reads.held?.(delegation).catch(() => false)) return { ruling: "never", delegation, because: "held" };
  const subject = sharedSpaceAppointment(delegation) ? delegation.agent.id : delegation.appointedBy;
  const held = await reads.policy?.()?.most(delegation.workspace, subject, delegation.role, definition.id);
  if (listed === "never") return { ruling: "never", delegation, because: "list", ...(held?.ruling === "never" && { policy: held.rule }) };
  let guard: ListedRuling | undefined;
  // A guard that cannot answer lets nothing through unasked.
  if (act.guard) { try { guard = await act.guard(input, context, delegation); } catch { guard = "ask"; } }
  const own = roleActRuling(act, { listed, appointed: true, ...(guard && { guard }) })!;
  const ruling = roleActRuling(act, { listed, appointed: true, ...(guard && { guard }), ...(held && { policy: held.ruling }) })!;
  return {
    ruling, delegation, because: guard === undefined ? "list" : "guard", ...(ruling === "ask" && { asks: delegation.role === "spaceAgent" ? "managers" as const : "appointer" as const }),
    ...(held && (ruling !== own || held.ruling === "never") && { policy: held.rule }),
  };
}
