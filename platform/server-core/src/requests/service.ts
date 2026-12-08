import { createHash, randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type Resolution } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  actCanonical, confirmedCanonical, DAY_MS, deciderKey, deciderOf, personalReplyPreview, PLAN_ACTS_MAX, REQUEST_INPUT_MAX, REQUEST_LIFE_DAYS, requestPage,
  shownOf, type Act, type ConfirmedAct, type PlannedAct, type RequestApprovalVote, type RequestDecider, type RequestKind, type RequestRef, type RequestRoute, type RequestState, type WorkspaceRequest,
} from "@open-workspace/core/request";
import type { ResourceUse } from "@open-workspace/core/resource";
import type { AgentDecision } from "../agents.ts";
import { ownConversation, type GrantContext } from "../agent-grants.ts";
import type { Events } from "../events/bus.ts";
import { token } from "../module.ts";
import { organizationTaskReviewReason, type FlowTaskReviewers, type OrganizationTaskReview } from "../service-accounts.ts";
import { waitingForRequest, type Tasks } from "../tasks/queue.ts";
import { decidersNow, type RequestRecord, type RequestRepository } from "./repository.ts";

/*
 * The one request service (AP3; AGP-030 to AGP-034; decision 0069, items 4 to 6). Whatever must be asked of someone
 * is made here, listed for whoever asked and for whoever may decide, decided once, and lapses by the worker's
 * clean-up. The pipeline asks it for a confirmation where a rule says "ask first" and for access where the caller's
 * own access falls short; a module asks it directly, as Drive does for "ask for access".
 *
 * It knows no domain. Who manages a resource and what approving a request for access does are answered by the module
 * that keeps the resource, which registers here while it starts; telling the deciders is the notifications module's,
 * which listens here. The organization's administrators are the last stage of a request for access, of an exception and
 * of a service account's confirmation outside a governed flow. A governed flow keeps its current reviewers throughout. A person's confirmation and a grant are
 * that person's alone: nobody else answers for them, and undecided within their life they lapse (AGP-031, AGP-033).
 */

/** Who manages the resources of one type, such as a shared drive's managers, for the deciders `managers:<type>:<id>`. */
export interface ManagersProvider {
  type: string;
  /** The resources of the type the caller manages now, by id. */
  managedBy(context: ExecutionContext): Promise<string[]>;
  /** Who manages one of them now, by user id, to tell them. */
  people(workspace: string, id: string): Promise<string[]>;
}

/** What a request for access to a resource of one type is routed by and does, by the resource's own rules (AGP-033). */
export interface AccessProvider {
  type: string;
  /**
   * Who may grant the caller this action on the resource, as stages, with the resource's name as the caller may know it
   * and what `approve` will need. `undefined` when there is nothing to ask: the caller may do it already, or the
   * resource's rules let nobody grant it.
   */
  route(context: ExecutionContext, resource: { type: string; id: string }, action: string): Promise<{
    route: RequestRoute;
    name?: string;
    shown?: RequestRecord["shown"];
    payload?: unknown;
    requiredApprovals?: number;
    escalateToAdministrators?: boolean;
  } | undefined>;
  /** Holds the current resource authority and its grants through the request's decision. */
  withDecision?<T>(request: RequestRecord, decider: ExecutionContext, decision: "approve" | "decline", change: () => Promise<T>): Promise<T>;
  /** Gives what was asked, as the decider, by the resource's own sharing. A refusal leaves the request waiting. */
  approve(request: RequestRecord, decider: ExecutionContext): Promise<void>;
}

/** What happened to a request and who is to be told, for whoever tells people. */
export interface RequestNews {
  what: "asked" | "escalated" | "approved" | "declined" | "lapsed" | "cancelled";
  request: RequestRecord;
  /** The people to tell, by user id: the deciders in turn when it is asked or passed on, whoever asked when it ends. */
  recipients: string[];
}

export interface RequestDraft {
  kind: RequestKind;
  key: string;
  route: RequestRoute;
  capability?: string;
  description?: string;
  action?: string;
  resource?: RequestRecord["resource"];
  shown?: RequestRecord["shown"];
  input?: RequestRecord["input"];
  requiresReviewInput?: boolean;
  /** Displayable fields too large for a list row. Stored and read only with the individual request. */
  reviewInput?: Record<string, unknown>;
  plan?: RequestRecord["plan"];
  rule?: RequestRecord["rule"];
  message?: string;
  fingerprint?: string;
  payload?: unknown;
  /** Optional custom expiry timestamp in ms; falls back to organization request lifetime. */
  expiresAt?: number;
  /** Number of distinct eligible approvers required before the request succeeds (integer 1..20, default 1). */
  requiredApprovals?: number;
  /**
   * Whether organization administrators are appended as a fallback escalation stage.
   * Defaults to the service's standard rule for `kind` and `context`. Set `false` for
   * resource-scoped approvals (such as Drive file approvals) where only assigned approvers may decide.
   */
  escalateToAdministrators?: boolean;
  /**
   * When the newest request with the same key was made. The new one is made after it, so that it is the newest
   * however soon it follows: a request taken back and asked anew in the same millisecond is still found as the new one.
   */
  after?: number;
}

/** Module-registered hook invoked before committing a matching AP3 decision or cancellation. */
export interface RequestDecisionHandler {
  capability: string;
  decide(request: RequestRecord, decider: ExecutionContext, decision: "approve" | "decline", reason?: string): Promise<void>;
  cancel?(request: RequestRecord, context: ExecutionContext): Promise<void>;
}

export interface Requests {
  registerManagers(provider: ManagersProvider): void;
  /** Notify current reviewers of still-pending requests after a manager assignment changes. */
  refreshManagers(workspace: string, type: string, id: string): Promise<void>;
  registerAccess(provider: AccessProvider): void;
  /** Registers a handler invoked after a request for `capability` is decided via `workspace.request.decide` (e.g. phone/link). */
  registerDecisionHandler?(handler: RequestDecisionHandler): void;
  /** Runs a pre-decision validation guard before a person's approve/decline decision is committed (e.g. mandatory detail-review gate). */
  registerBeforeDecide?(guard: (request: RequestRecord, context: ExecutionContext, decision: "approve" | "decline") => Promise<void>): void;
  /** Runs when a signed-in human decider opens full details of a request via `workspace.request.get`. */
  registerOnRead?(listener: (request: RequestRecord, context: ExecutionContext) => Promise<void> | void): void;
  /** This capability requires its displayable input to be available before a person can approve it. */
  registerReviewInput(capability: string, project: (input: Record<string, unknown>) => Record<string, unknown> | undefined): void;
  requiresReviewInput(capability: string): boolean;
  /** Told of every request made, passed on and ended, after it is kept. A failure to tell fails nothing. */
  listen(listener: (news: RequestNews) => Promise<void>): void;
  /** Makes a request as the context's actor, or answers the waiting one with the same key. A task that asks waits for it. */
  ask(context: ExecutionContext, draft: RequestDraft): Promise<RequestRecord>;
  /**
   * Asks whoever may grant it for an action on a resource. `undefined` when no module answers for the type or there
   * is nothing to ask. A task whose own request was declined or lapsed is answered with that request, not a new one.
   */
  askAccess(context: ExecutionContext, resource: { type: string; id: string }, action: string, options?: { message?: string; capability?: Pick<CapabilityDefinition, "id" | "description"> }): Promise<RequestRecord | undefined>;
  /** For the pipeline: the request for access of the first of these uses that can be asked for. */
  access(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id" | "description">, uses: readonly ResourceUse[]): Promise<RequestRecord | undefined>;
  /**
   * For the pipeline: the confirmation of one act (AGP-031), or the exception to a rule that forbids it. Answers the
   * request made for this act by this caller: approved, waiting, or, for the task that asked, as it ended. `make`
   * false only looks; `renew` asks again although an approved one exists, once that one's act has run.
   *
   * Where the capability resolves what the act will do (`act.resolved`), a request is bound to that as well: one
   * waiting that shows what would no longer happen is taken back and asked anew, and one approved for what no longer
   * would happen is not answered. A governed confirmation can also bind the approved policy exception it needs.
   * `unresolved` says the capability could not resolve it now, as for a draft sent and
   * gone: only a confirmation whose act ran already is answered then, for the pipeline to answer from what it left.
   *
   * `under` and `deciders` are for an act asked about under an agent's appointment to a place (AX1, AGH-171, AGH-227):
   * the delegation's id keeps such a request apart from one the agent's ordinary rules ask about the same act, and
   * the deciders are whom the role says, its appointer or the managers of the place, instead of the actor.
   */
  confirmation(context: ExecutionContext, definition: Pick<CapabilityDefinition, "id" | "description">, act: Act, ruling: AgentDecision, options: { make: boolean; renew?: boolean; unresolved?: boolean; message?: string; title?: string; policyException?: string; under?: string; deciders?: RequestRoute }): Promise<RequestRecord | undefined>;
  /**
   * An administrator's own Workspace Agent asks them once for a whole set of administration acts (section 13.1 of the
   * agent permissions): each act as the pipeline resolved it, bound by its fingerprint. Asking the same set again while
   * it waits answers the waiting plan. Refused for anyone but a person's own agent acting for them.
   */
  plan(context: ExecutionContext, draft: { title: string; runbook?: string; acts: (PlannedAct & { fingerprint: string })[] }): Promise<RequestRecord>;
  /**
   * Where the registry says what each capability is, for the service to hold a plan to administration acts. Without
   * it no plan is made.
   */
  registerActs(lookup: (id: string) => Pick<CapabilityDefinition, "administrative"> | undefined): void;
  /**
   * For the pipeline: where an act stands in an approved plan of the caller's, by its fingerprint: the plan and the
   * act's place in it. `undefined` when no approved plan of theirs by that id holds the act: it is asked about again.
   */
  planStep(context: ExecutionContext, id: string, fingerprint: string, index: number): Promise<{ request: RequestRecord; index: number } | undefined>;
  /** Marks an approved confirmation's act as run. Answers whether this call marked it. */
  used(id: string): Promise<boolean>;
  /** Where a request stands, for the task that waits for it: its state, until when it waits, and how it ended in words. */
  standing(id: string): Promise<{ state: RequestState; expiresAt?: number; message?: string } | undefined>;
  /** Which of these requests came from this person's own agent, for notifications kept before the sender was recorded. */
  fromPersonalAgent(workspace: string, person: string, agent: string, ids: string[]): Promise<string[]>;
  get(context: ExecutionContext, id: string): Promise<WorkspaceRequest>;
  list(context: ExecutionContext, input: { role?: "asker" | "decider" | "decided"; states?: RequestState[]; limit?: number }): Promise<WorkspaceRequest[]>;
  decide(context: ExecutionContext, id: string, decision: "approve" | "decline", reason?: string): Promise<WorkspaceRequest>;
  cancel(context: ExecutionContext, id: string): Promise<WorkspaceRequest>;
  /**
   * Takes a waiting request back as the workspace, with the reason, where what it asks can no longer happen: an act
   * asked about under an agent's appointment once the appointment ended (AX1). Whoever it waited on and whoever asked
   * are told it is gone, with the reason, and a task that waited for it goes on to fail. Answers the request as it is
   * after, or `undefined` when it is not the organization's or no longer waited.
   */
  withdraw(workspace: string, id: string, reason: string): Promise<RequestRecord | undefined>;
  /** Whether the caller asked a request or may decide it now, for what reaches only them. */
  concerns(context: ExecutionContext, id: string): Promise<boolean>;
  /** The worker's clean-up: passes on or lapses what ran out, and wakes a task a decision missed. */
  sweep(now?: number): Promise<{ escalated: number; lapsed: number }>;
}

export const REQUESTS = token<Requests>("workspace.requests", "requests for grants, confirmations, access and exceptions, and their decisions");

export interface RequestsOptions {
  repository: RequestRepository;
  /** Current public identity of a configured organization agent, resolved only for an authorized request view. */
  organizationAppearance?(workspace: string, account: string): Promise<Pick<WorkspaceRequest["asker"], "name" | "face"> | undefined>;
  events?: Pick<Events, "publish">;
  tasks?: Pick<Tasks, "wake" | "get" | "list">;
  /** A request's life in the organization, in milliseconds (AGP-032). Default 7 days. */
  lifeMs?(workspace: string): Promise<number>;
  taskReviewers?(): FlowTaskReviewers | undefined;
  /** The organization's administrators, by user id, to tell them. */
  administrators?(workspace: string): Promise<string[]>;
  /**
   * Whether the organization has one person, who holds the administrators' level and the member's at once (AGP-010):
   * there nobody else could decide what they asked. Absent: never.
   */
  alone?(workspace: string): Promise<boolean>;
  now?(): number;
  log?(error: unknown): void;
}

/** The SHA-256 of an act's canonical text (AGP-031). */
export const fingerprintOfAct = (act: Act) => createHash("sha256").update(actCanonical(act)).digest("hex");
/** The SHA-256 of what a capability resolved an act to do, which a queued act is held to when it runs. */
export const digestOfConfirmed = (resolved: ConfirmedAct) => createHash("sha256").update(confirmedCanonical(resolved)).digest("hex");
/** A digest of content a capability binds without showing it: text to be sent, a snapshot to be written. */
export const contentDigest = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value ?? null)).digest("hex");

export const refOf = (request: Pick<RequestRecord, "id" | "state" | "expiresAt">): RequestRef => ({
  id: request.id, state: request.state, link: requestPage(request.id), ...(request.state === "waiting" ? { expiresAt: request.expiresAt } : {}),
});

/**
 * The refusal that carries a request (AGP-034): the existing code, the way out, and the request's id, state and link.
 * A waiting request says where to decide it; one that ended says how, so that a task waiting for it fails with the reason.
 */
export function refusalWith(request: RequestRecord, resolution: Resolution, because: string): WorkspaceError {
  const detail = { resolution, request: { ...refOf(request), kind: request.kind } } as const;
  if (request.state === "waiting") {
    return new WorkspaceError("forbidden", `${because ? `${because} ` : ""}Request ${request.id} waits for a decision.`.trim(), {
      detail, hint: "Have it decided at the request's link, then make the same call again with the same input: it runs once.", retryable: true,
    });
  }
  const how = request.state === "declined" ? `was declined${request.reason ? `: ${request.reason}` : "."}`
    : request.state === "lapsed" ? "lapsed: nobody decided it within its life." : request.state === "cancelled" ? `was taken back${request.reason ? `: ${request.reason}` : "."}` : "was approved.";
  return new WorkspaceError("forbidden", `Request ${request.id} ${how}`, { detail, retryable: false });
}

/** How a person's own Workspace Agent is named as the way a request came: like an app, by a client id of its own. */
export const agentClient = (agent: string) => `agent:${agent}`;

/** The most requests one list reads from the store while it looks for the caller's own. */
const MOST_READ = 10_000;

export function createRequests(options: RequestsOptions): Requests {
  const { repository } = options;
  const now = options.now ?? Date.now;
  const managers = new Map<string, ManagersProvider>();
  let actsOf: ((id: string) => Pick<CapabilityDefinition, "administrative"> | undefined) | undefined;
  const accesses = new Map<string, AccessProvider>();
  const decisionHandlers = new Map<string, RequestDecisionHandler>();
  const beforeDecideGuards: ((request: RequestRecord, context: ExecutionContext, decision: "approve" | "decline") => Promise<void>)[] = [];
  const readListeners: ((request: RequestRecord, context: ExecutionContext) => Promise<void> | void)[] = [];
  const reviewInputs = new Map<string, (input: Record<string, unknown>) => Record<string, unknown> | undefined>();
  const listeners: ((news: RequestNews) => Promise<void>)[] = [];
  const lifeOf = async (workspace: string) => await options.lifeMs?.(workspace) ?? REQUEST_LIFE_DAYS * DAY_MS;
  const systemContext = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });

  function reviewRun(request: Pick<RequestRecord, "kind" | "asker" | "payload">) {
    const data = request.payload;
    if (request.kind === "confirmation" && request.asker.kind === "service" && data && typeof data === "object"
        && "organizationReviewRun" in data && typeof data.organizationReviewRun === "string") return data.organizationReviewRun;
  }
  const requiresReviewInput = (request: RequestRecord) => request.requiresReviewInput
    || (request.kind === "confirmation" && request.capability !== undefined && reviewInputs.has(request.capability));
  async function inputForDecision(request: RequestRecord) {
    const capability = request.capability;
    if (!capability || request.kind !== "confirmation") return request.input;
    const project = reviewInputs.get(capability);
    if (request.input && project) return project(request.input);
    if (request.requiresReviewInput) {
      const stored = await repository.reviewInput(request.id);
      if (stored || !project) return stored;
    } else if (request.input) return request.input;
    const run = reviewRun(request);
    if (run) {
      const data = request.payload;
      const key = data && typeof data === "object" && "reviewCall" in data && typeof data.reviewCall === "string" ? data.reviewCall : undefined;
      const input = await options.taskReviewers?.()?.inputForReview?.(run, request.id, capability, key);
      return input && project ? project(input) : input;
    }
    return undefined;
  }
  const reviewBinding = (review: OrganizationTaskReview) => JSON.stringify([review.flow, review.revision, review.version, review.owner ?? null]);
  async function canUseApproval(request: RequestRecord, transactional = false) {
    const run = reviewRun(request);
    if (!run) return true;
    const current = await options.taskReviewers?.()?.forRun(request.workspace, run, request.asker.id, transactional);
    return !!current && !!request.decidedBy && request.decidedBy.taskReview === reviewBinding(current) && current.approvers.includes(request.decidedBy.id);
  }
  async function canReadReview(request: RequestRecord, context: ExecutionContext) {
    const run = reviewRun(request);
    if (!run) return true;
    const current = await options.taskReviewers?.()?.forRun(request.workspace, run, request.asker.id);
    if (!current) return false;
    if (context.actor.kind === "service") return context.actor.id === request.asker.id && context.flowStep?.organizationReviewRun === run;
    return inPerson(context) && !context.flowStep && !context.taskId && context.channel !== "automation" && current.approvers.includes(context.actor.id);
  }

  /** Deciding is its person's own act, signed in: never an app's, an agent's or a flow's (AGP-033, AGP-035). */
  const inPerson = (context: ExecutionContext) => context.actor.kind === "person" && !context.delegation && !context.actor.agent;

  /** The deciders the caller is now: themselves, the administrators when they are one, and what they manage. */
  async function keysOf(context: ExecutionContext): Promise<string[]> {
    if (!inPerson(context)) return [];
    const keys = [deciderKey({ kind: "person", id: context.actor.id })];
    if (administers(context.role) || context.scopes.includes("admin")) keys.push(deciderKey({ kind: "administrators" }));
    for (const provider of managers.values()) {
      for (const id of await provider.managedBy(context).catch(() => [])) keys.push(deciderKey({ kind: "managers", type: provider.type, id }));
    }
    return keys;
  }

  /**
   * Whether the request is the context's own asking for something only someone else may give: access it lacks, or an
   * exception to a rule. Nobody decides that themselves, though they administer or manage the resource, except in an
   * organization of one person. A confirmation is its person's by its nature: their app asked, they answer.
   */
  const ownAsking = (request: RequestRecord, context: ExecutionContext) =>
    (request.kind === "access" || request.kind === "exception") && request.asker.id === context.actor.id;
  const alreadyApprovedBy = (request: RequestRecord, userId: string) =>
    Boolean(request.approvals?.some((vote) => vote.id === userId));
  const aloneIn = async (workspace: string) => await options.alone?.(workspace).catch(() => false) ?? false;
  const mayDecideNow = (request: RequestRecord, keys: string[], context: ExecutionContext, alone: boolean) => request.state === "waiting"
    && inPerson(context) && decidersNow(request).some((key) => keys.includes(key))
    && !alreadyApprovedBy(request, context.actor.id)
    && (alone || !ownAsking(request, context));

  type Appearance = ReturnType<NonNullable<RequestsOptions["organizationAppearance"]>>;
  async function viewOf(request: RequestRecord, keys: string[], context: ExecutionContext, alone = false, appearances?: Map<string, Appearance>): Promise<WorkspaceRequest> {
    const { key: _key, fingerprint: _fingerprint, route, lifeMs: _life, payload: _payload, requiresReviewInput: _needsInput, app, resource, decidedBy, ...shown } = request;
    if (requiresReviewInput(request)) delete shown.input;
    if (request.asker.kind === "service" && options.organizationAppearance) {
      const reading = appearances?.get(request.asker.id) ?? options.organizationAppearance(request.workspace, request.asker.id);
      appearances?.set(request.asker.id, reading);
      const current = await reading;
      if (current) shown.asker = { ...request.asker, ...current };
    }
    // What they could not open, whoever asked is not told the name of by asking: its deciders read it, and so do
    // they once it is theirs to open. Manager-facing advice on an access request stays with its deciders alone (AGH-221).
    const decider = decidersNow(request).some((key) => keys.includes(key))
      || request.decidedBy?.id === context.actor.id
      || alreadyApprovedBy(request, context.actor.id);
    const unnamed = request.kind === "access" && request.state !== "approved" && request.asker.id === context.actor.id && !decider;
    if (request.kind === "access" && !decider && shown.shown?.advice) {
      const { advice: _advice, ...restShown } = shown.shown;
      if (Object.keys(restShown).length) shown.shown = restShown;
      else delete shown.shown;
    }
    const needed = request.requiredApprovals ?? 1;
    return {
      ...shown, ...(request.message === organizationTaskReviewReason && reviewRun(request) ? { systemMessage: "organizationReview" as const } : {}),
      ...(decidedBy ? { decidedBy: { id: decidedBy.id, name: decidedBy.name } } : {}), ...(app ? { app: { client: app.client, name: app.name } } : {}),
      ...(resource ? { resource: unnamed ? { type: resource.type, id: resource.id } : resource } : {}),
      ...(needed > 1 ? { requiredApprovals: needed, approvals: request.approvals ?? [] } : request.approvals?.length ? { approvals: request.approvals } : {}),
      deciders: decidersNow(request).map(deciderOf).filter((decider): decider is RequestDecider => decider !== undefined),
      stages: route.length, link: requestPage(request.id),
      mayDecide: mayDecideNow(request, keys, context, alone),
    };
  }
  /**
   * Whether the context asked the request itself: its person did, in person or through any app, and an app or a
   * task's credential did only through that same app. Another app of the same person asked nothing of it.
   */
  const askedBy = (request: RequestRecord, context: ExecutionContext) => request.asker.id === context.actor.id
    && (!context.delegation || request.app?.client === context.delegation.client)
    && (!context.actor.agent || request.app?.client === agentClient(context.actor.agent.id));
  const sees = (request: RequestRecord, keys: string[], context: ExecutionContext) => request.workspace === context.workspace
    && (askedBy(request, context)
      || (inPerson(context) && (request.decidedBy?.id === context.actor.id || alreadyApprovedBy(request, context.actor.id)))
      || (request.state === "waiting" && decidersNow(request).some((key) => keys.includes(key))));
  const unknown = () => new WorkspaceError("not_found", "There is no such request of yours, or to decide.");
  /**
   * The agent or app an asking came through: the app a person connected, or the person's own Workspace Agent, which
   * is named as `agent:<id>` so that it, like an app, sees and follows only what it asked itself.
   */
  const throughOf = (context: ExecutionContext): RequestRecord["app"] => context.delegation
    ? { client: context.delegation.client, name: context.delegation.name, grant: context.delegation.grant }
    : context.actor.agent ? { client: agentClient(context.actor.agent.id), name: context.actor.agent.name, grant: "" } : undefined;
  async function visible(context: ExecutionContext, id: string) {
    const request = await repository.get(id);
    const keys = await keysOf(context);
    if (!request || !sees(request, keys, context) || !await canReadReview(request, context)) throw unknown();
    return { request, keys };
  }

  async function publish(context: ExecutionContext, verb: string, request: RequestRecord) {
    await options.events?.publish(context, `workspace.request.${verb}`, {
      id: request.id, kind: request.kind, state: request.state, asker: request.asker.id, stage: request.stage,
      ...(request.capability ? { capability: request.capability } : {}),
      ...(request.resource ? { resource: { type: request.resource.type, id: request.resource.id } } : {}),
      ...(request.decidedBy ? { decidedBy: request.decidedBy.id } : {}), ...(request.task ? { task: request.task } : {}),
    }, { subject: request.id });
  }

  async function peopleOf(request: RequestRecord): Promise<string[]> {
    const run = reviewRun(request);
    if (run) return (await options.taskReviewers?.()?.forRun(request.workspace, run, request.asker.id))?.approvers ?? [];
    const found = new Set<string>();
    for (const key of decidersNow(request)) {
      const decider = deciderOf(key);
      if (decider?.kind === "person") found.add(decider.id);
      else if (decider?.kind === "managers") for (const id of await managers.get(decider.type)?.people(request.workspace, decider.id) ?? []) found.add(id);
      else if (decider?.kind === "administrators") for (const id of await options.administrators?.(request.workspace) ?? []) found.add(id);
    }
    return [...found];
  }
  /** After the change is kept: nobody is told of what was taken back, and a failure to tell takes nothing back. */
  async function tell(what: RequestNews["what"], request: RequestRecord, to?: string[]) {
    try {
      const recipients = to ? [...new Set(to)] : what === "asked" || what === "escalated" ? await peopleOf(request)
        : request.asker.kind === "person" && request.asker.id !== request.decidedBy?.id ? [request.asker.id] : [];
      // Whoever asks a confirmation of themselves through an app is told like any decider: the app asked, not they.
      const told = what === "asked" && !request.app ? recipients.filter((id) => id !== request.asker.id) : recipients;
      if (!told.length) return;
      for (const listener of listeners) await listener({ what, request, recipients: told });
    } catch (error) {
      options.log?.(error);
    }
  }
  /**
   * Every task that waits for the request goes on, to run its step or to fail with the reason: the one that asked,
   * and any that asked the same while it waited and was answered with the same request.
   */
  const wake = async (request: RequestRecord) => {
    const tasks = options.tasks;
    if (!tasks) return;
    try {
      const waiting = (await tasks.list({ workspace: request.workspace, states: ["waiting"], limit: 500 })).filter((task) => task.waitingFor === waitingForRequest(request.id)).map((task) => task.id);
      for (const id of new Set([...(request.task ? [request.task] : []), ...waiting])) await tasks.wake(id);
    } catch (error) {
      options.log?.(error);
    }
  };

  /**
   * Whether the administrators stand at the end of a request's route: where the resource's rules, a policy or a
   * service account have deciders besides whoever is asked first. Never for what only its person may answer: an
   * administrator approving a person's confirmation would let the app act as that person on someone else's word.
   */
  const administratorsLast = (kind: RequestKind, context: ExecutionContext) =>
    kind === "access" || kind === "exception" || (kind === "confirmation" && context.actor.kind === "service" && !context.flowStep?.organizationReviewRun);

  /** Stages nobody can answer are left out; the administrators stand at the end where `last` says so. */
  async function settled(workspace: string, route: RequestRoute, last: boolean): Promise<string[][]> {
    const stages: string[][] = [];
    for (const stage of route) {
      const keys: string[] = [];
      for (const decider of stage) {
        if (decider.kind === "managers" && !(await managers.get(decider.type)?.people(workspace, decider.id).catch(() => []))?.length) continue;
        keys.push(deciderKey(decider));
      }
      if (keys.length) stages.push([...new Set(keys)]);
    }
    const administrators = deciderKey({ kind: "administrators" });
    if (last && !stages.some((stage) => stage.includes(administrators))) stages.push([administrators]);
    if (!stages.length) throw new WorkspaceError("internal", "A request needs somebody to decide it.");
    return stages;
  }

  const service: Requests = {
    registerManagers(provider) {
      if (managers.has(provider.type)) throw new Error(`Two modules answer who manages ${provider.type}.`);
      managers.set(provider.type, provider);
    },
    async refreshManagers(workspace, type, id) {
      const deciders = [deciderKey({ kind: "managers", type, id })];
      let before: { createdAt: number; id: string } | undefined;
      for (;;) {
        const batch = await repository.list({ workspace, deciders, before, limit: 100 });
        for (const request of batch) {
          if (request.expiresAt > now()) await tell("asked", request);
        }
        if (batch.length < 100) return;
        before = batch[batch.length - 1];
      }
    },
    registerAccess(provider) {
      if (accesses.has(provider.type)) throw new Error(`Two modules answer requests for access to ${provider.type}.`);
      accesses.set(provider.type, provider);
    },
    registerDecisionHandler(handler) {
      if (decisionHandlers.has(handler.capability)) throw new Error(`Two modules register a decision handler for ${handler.capability}.`);
      decisionHandlers.set(handler.capability, handler);
    },
    registerBeforeDecide(guard) {
      beforeDecideGuards.push(guard);
    },
    registerOnRead(listener) {
      readListeners.push(listener);
    },
    requiresReviewInput: capability => reviewInputs.has(capability),
    registerReviewInput(capability, project) {
      if (reviewInputs.has(capability)) throw new Error(`Two modules provide the approval preview for ${capability}.`);
      reviewInputs.set(capability, project);
    },
    listen(listener) { listeners.push(listener); },

    async ask(context, draft) {
      const { route, after, reviewInput, expiresAt, escalateToAdministrators, requiredApprovals, ...rest } = draft;
      const needed = requiredApprovals ?? 1;
      if (!Number.isInteger(needed) || needed < 1 || needed > 20) {
        throw new WorkspaceError("invalid_input", "requiredApprovals must be an integer between 1 and 20.");
      }
      const at = Math.max(now(), after === undefined ? -Infinity : after + 1);
      const lifeMs = await lifeOf(context.workspace);
      const record: RequestRecord = {
        id: randomUUID(), workspace: context.workspace, state: "waiting", ...rest,
        asker: { id: context.actor.id, name: context.actor.name, kind: context.actor.kind },
        ...(throughOf(context) ? { app: throughOf(context)! } : {}),
        route: await settled(context.workspace, route, escalateToAdministrators ?? administratorsLast(draft.kind, context)), stage: 0, lifeMs, createdAt: at,
        expiresAt: expiresAt !== undefined && expiresAt > at ? expiresAt : at + lifeMs,
        ...(context.taskId ? { task: context.taskId } : {}),
        ...(needed > 1 ? { requiredApprovals: needed, approvals: [] } : {}),
      };
      const kept = await repository.atomically(async (store) => {
        const added = await store.add(record, reviewInput);
        if (added.id === record.id) await publish(context, "created", added);
        return added;
      });
      if (kept.id === record.id) await tell("asked", kept);
      return kept;
    },

    async askAccess(context, resource, action, extra = {}) {
      const provider = accesses.get(resource.type);
      if (!provider) return undefined;
      const key = `access:${context.actor.id}:${resource.type}:${resource.id}:${action}`;
      const latest = await repository.latest(context.workspace, key);
      if (latest?.state === "waiting") return latest;
      // The task that asked and was answered no fails with that answer; it does not ask again.
      if (latest && latest.state !== "approved" && context.taskId && latest.task === context.taskId) return latest;
      const found = await provider.route(context, resource, action);
      if (!found) return undefined;
      return service.ask(context, {
        kind: "access", key, route: found.route, action, resource: { ...resource, ...(found.name ? { name: found.name } : {}) },
        ...(found.shown ? { shown: found.shown } : {}),
        ...(extra.capability ? { capability: extra.capability.id, description: extra.capability.description } : {}),
        ...(extra.message ? { message: extra.message } : {}), ...(found.payload !== undefined ? { payload: found.payload } : {}),
        ...(found.requiredApprovals !== undefined ? { requiredApprovals: found.requiredApprovals } : {}),
        ...(found.escalateToAdministrators !== undefined ? { escalateToAdministrators: found.escalateToAdministrators } : {}),
      });
    },

    async access(context, definition, uses) {
      for (const use of uses) {
        if (use.resource.workspace !== context.workspace || !accesses.has(use.resource.type)) continue;
        const request = await service.askAccess(context, { type: use.resource.type, id: use.resource.id }, use.action, { capability: definition });
        if (request) return request;
      }
      return undefined;
    },

    async confirmation(context, definition, act, ruling, { make, renew, unresolved, message, title, policyException, under, deciders }) {
      const kind: RequestKind = ruling.decision === "forbidden" ? "exception" : "confirmation";
      const fingerprint = fingerprintOfAct(act);
      // A caller's idempotency key names one operation: the same act under another key is another operation, asked
      // about on its own, and a repeat under the same key, or under none, is a retry of the one that was confirmed.
      // The key is the call's; what the capability resolved it to do is bound by the request's fingerprint.
      const called = act.resolved ? fingerprintOfAct({ capability: act.capability, input: act.input, targets: act.targets }) : fingerprint;
      const run = kind === "confirmation" && context.actor.kind === "service" ? context.flowStep?.organizationReviewRun : undefined;
      // A credential used outside the worker cannot reuse or replace the human approval of a flow run.
      let principal: string = kind;
      // An act asked about under an appointment is that appointment's asking: never answered by, nor answering, a
      // request the same agent's ordinary rules made for the same act.
      const appointed = kind === "confirmation" && !run && under !== undefined;
      if (appointed) principal = `appointment:${JSON.stringify([under])}`;
      else if (run) principal = `flow:${JSON.stringify(policyException ? [context.actor.id, run, policyException] : [context.actor.id, run])}`;
      else if (kind === "exception" && context.actor.kind === "service" && context.flowStep?.organizationReviewRun) {
        principal = `flow-exception:${JSON.stringify([context.flowStep.organizationReviewRun, ruling.rule.level, ruling.rule.key, ruling.exception?.administrator ?? null])}`;
      } else if (policyException) {
        principal = `confirmation-with-exception:${policyException}`;
      } else if (kind === "exception" && reviewInputs.has(definition.id)) {
        principal = `policy-exception:${JSON.stringify([ruling.rule.level, ruling.rule.key, ruling.exception?.administrator ?? null])}`;
      }
      const key = `${principal}:${context.actor.id}:${context.delegation?.grant ?? ""}:${called}:${context.idempotencyKey ?? ""}`;
      const review = run ? await options.taskReviewers?.()?.forRun(context.workspace, run, context.actor.id) : undefined;
      if (run && !review?.approvers.length) throw new WorkspaceError("forbidden", "The organization workflow no longer has a current reviewer.");
      let latest = await repository.latest(context.workspace, key);
      const current = !unresolved && latest?.fingerprint === fingerprint
        && (latest.state !== "approved" || latest.usedAt !== undefined || await canUseApproval(latest));
      let stale = false;
      if (latest?.state === "waiting") {
        if (current) return latest;
        if (unresolved || !make) return undefined;
        // What it shows would no longer happen, a recipient added to the draft meanwhile: nobody may approve that.
        const ended = await repository.atomically(async (store) => {
          const after = await store.end(latest!.id, { state: "cancelled", at: now() });
          if (after) await publish(systemContext(latest!.workspace), "cancelled", after);
          return after;
        });
        if (ended) await wake(ended);
        latest = ended;
        stale = true;
      }
      if (latest && !renew && !stale) {
        // Its act ran: the pipeline answers from what it left, or asks again, without resolving it anew.
        if (latest.state === "approved" && latest.usedAt !== undefined) return latest;
        if (unresolved) return undefined;
        if (latest.state === "approved") {
          if (current) return latest;
          // Approved for what would no longer happen: asked anew below.
        } else if (context.taskId && latest.task === context.taskId) return latest;
      }
      if (!make || unresolved) return undefined;
      // A person is asked themselves. A service account has no person: those who answer for it are asked (decision
      // 0056), then the administrators. An exception goes to the administrator the rule names (AGP-033).
      const route: RequestRoute = kind === "exception" ? (ruling.exception?.administrator ? [[{ kind: "person", id: ruling.exception.administrator }]] : [])
        : review ? [[{ kind: "managers", type: "automation.taskowner", id: review.flow }]]
        : appointed && deciders?.length ? deciders
        : context.actor.kind === "service" ? [[{ kind: "managers", type: "identity.serviceaccount", id: context.actor.id }]]
          : [[{ kind: "person", id: context.actor.id }]];
      const first = act.targets[0];
      const shown = act.resolved?.shown ?? shownOf(act.input);
      const project = kind === "confirmation" ? reviewInputs.get(definition.id) : undefined;
      const readable = kind === "confirmation" && !project && JSON.stringify(act.input).length <= REQUEST_INPUT_MAX;
      const reviewCall = !readable && !project && run ? context.idempotencyKey : undefined;
      return service.ask(context, {
        kind, key, route, fingerprint, ...(run || policyException ? { payload: { ...(run && { organizationReviewRun: run }), ...(reviewCall && { reviewCall }), ...(policyException && { policyException }) } } : {}), capability: definition.id, description: title?.trim() ? title.trim().slice(0, 300) : definition.description, rule: { ...ruling.rule }, ...(latest ? { after: latest.createdAt } : {}),
        ...(message?.trim() ? { message: message.trim().slice(0, 1000) } : {}), ...(readable ? { input: act.input } : {}),
        ...(project ? { requiresReviewInput: true, reviewInput: project(act.input) } : {}),
        ...(first ? { resource: { type: first.type, id: first.id } } : {}), ...(Object.keys(shown).length ? { shown } : {}),
      });
    },

    async plan(context, draft) {
      // Asked only in a conversation of its person's with it, there and then (the server-only mark), never in a task
      // or a flow's step: nobody would be there to review the plan it asks for.
      if (context.actor.kind !== "person" || !context.actor.agent || context.delegation || context.taskId !== undefined || !context.correlationId
        || context.channel === "automation" || (context as GrantContext)[ownConversation] !== true) {
        throw new WorkspaceError("forbidden", "Only a person's own Workspace Agent, in a conversation with them, asks them for a plan.", { detail: { resolution: "approve_yourself" } });
      }
      if (!draft.acts.length) throw new WorkspaceError("invalid_input", "A plan holds at least one act.");
      if (draft.acts.length > PLAN_ACTS_MAX) throw new WorkspaceError("invalid_input", `A plan holds at most ${PLAN_ACTS_MAX} acts.`);
      // A plan is a set of administration acts (section 13.1): anything else is asked about on its own.
      if (!actsOf) throw new WorkspaceError("not_configured", "Plans cannot be asked for here.");
      const other = draft.acts.find((act) => !actsOf!(act.capability)?.administrative);
      if (other) throw new WorkspaceError("invalid_input", `${other.capability} is not administration: a plan holds administration acts alone.`);
      const fingerprints = draft.acts.map((act) => act.fingerprint);
      // Each act once: the same act twice would share a place, and runs once anyway.
      if (new Set(fingerprints).size !== fingerprints.length) throw new WorkspaceError("invalid_input", "A plan holds each act once.");
      // The same set asked again by the same run while it waits is the same plan; another run's, another set, or the
      // same in another order, is another. The plan is the run's that asked it, and only its calls run within it.
      const run = context.correlationId;
      const key = `plan:${context.actor.id}:${agentClient(context.actor.agent.id)}:${contentDigest([run, ...fingerprints])}`;
      const latest = await repository.latest(context.workspace, key);
      if (latest?.state === "waiting") return latest;
      const acts = draft.acts.map(({ fingerprint: _fingerprint, ...act }) => act);
      return service.ask(context, {
        kind: "plan", key, route: [[{ kind: "person", id: context.actor.id }]], description: draft.title,
        plan: { title: draft.title, ...(draft.runbook ? { runbook: draft.runbook } : {}), acts }, payload: { fingerprints, run },
        ...(latest ? { after: latest.createdAt } : {}),
      });
    },
    async planStep(context, id, fingerprint, index) {
      const request = await repository.get(id);
      if (!request || request.kind !== "plan" || request.state !== "approved" || request.workspace !== context.workspace || !askedBy(request, context)
        || !context.actor.agent || request.app?.client !== agentClient(context.actor.agent.id)) return undefined;
      const payload = request.payload as { fingerprints?: unknown; run?: unknown } | undefined;
      // Only the run that asked runs within its plan, and each act only at its own place.
      if (payload?.run !== context.correlationId || !Array.isArray(payload?.fingerprints) || payload.fingerprints[index] !== fingerprint) return undefined;
      return { request, index };
    },
    registerActs(lookup) { actsOf = lookup; },

    async used(id) {
      const alreadyClaimed = Symbol("approval was already spent");
      try {
        return await repository.atomically(async store => {
          const request = await store.get(id);
          if (!request || request.state !== "approved" || request.usedAt !== undefined || !await canUseApproval(request, true)) return false;
          const at = now();
          const data = request.payload;
          if (request.kind === "confirmation" && data && typeof data === "object" && "policyException" in data) {
            const exception = typeof data.policyException === "string" ? await store.get(data.policyException) : undefined;
            if (exception?.kind !== "exception" || exception.workspace !== request.workspace || exception.asker.id !== request.asker.id
              || exception.fingerprint !== request.fingerprint || !await store.use(exception.id, at)) return false;
            // Roll back both claims if another worker already spent either decision for this act.
            if (!await store.use(id, at)) throw alreadyClaimed;
            return true;
          }
          return store.use(id, at);
        });
      } catch (error) {
        if (error === alreadyClaimed) return false;
        throw error;
      }
    },
    async standing(id) {
      const request = await repository.get(id);
      if (!request) return undefined;
      return request.state === "waiting" ? { state: request.state, expiresAt: request.expiresAt } : { state: request.state, message: refusalWith(request, "approve_yourself", "").message };
    },
    async fromPersonalAgent(workspace, person, agent, ids) {
      const rows = await repository.list({ workspace, asker: person, ids, limit: ids.length });
      return rows.filter(row => row.asker.kind === "person" && row.app?.client === agentClient(agent) && !row.app.grant).map(row => row.id);
    },

    async get(context, id) {
      const { request, keys } = await visible(context, id);
      const view = await viewOf(request, keys, context, ownAsking(request, context) && await aloneIn(context.workspace));
      if (view.mayDecide) {
        view.input = await inputForDecision(request);
        if (inPerson(context)) {
          for (const listener of readListeners) {
            await listener(request, context);
          }
        }
      }
      return view;
    },
    async list(context, input) {
      if (input.role === "decided" && !inPerson(context)) return [];
      const keys = await keysOf(context);
      const limit = input.limit ?? 50;
      // The caller's own are filtered before the limit is applied: an app's list is not cut short by requests its
      // person made elsewhere, nor a decider's by those they asked themselves. The store is read in growing pages
      // until enough are kept or it has no more.
      const read = (limit: number) => {
        const filter = { workspace: context.workspace, states: input.states, limit };
        if (input.role === "decider") return repository.list({ ...filter, deciders: keys, states: ["waiting"] });
        if (input.role === "decided") return repository.list({ ...filter, decidedBy: context.actor.id });
        return repository.list({ ...filter, asker: context.actor.id });
      };
      let kept: RequestRecord[] = [];
      let alone = false;
      for (let count = limit; ; count *= 4) {
        const found = await read(count);
        const seen = found.filter((request) => sees(request, keys, context));
        alone = seen.some((request) => ownAsking(request, context)) && await aloneIn(context.workspace);
        // What waits for someone else's decision is not listed as the caller's to decide, though they are of its stage.
        const visibleReviews = await Promise.all(seen.map(async request => await canReadReview(request, context) ? request : undefined));
        const allowed = visibleReviews.filter((request): request is RequestRecord => !!request);
        kept = input.role === "decider" ? allowed.filter((request) => mayDecideNow(request, keys, context, alone)) : allowed;
        if (kept.length >= limit || found.length < count || count >= MOST_READ) break;
      }
      const appearances = new Map<string, Appearance>();
      return Promise.all(kept.slice(0, limit).map((request) => viewOf(request, keys, context, alone, appearances)));
    },

    async decide(context, id, decision, reason) {
      const { request, keys } = await visible(context, id);
      const wanted = decision === "approve" ? "approved" : "declined";
      // Approving twice is one approval: the request answers as it stands (AGP-031).
      if (request.state === wanted && request.decidedBy?.id === context.actor.id) return viewOf(request, keys, context);
      if (!inPerson(context)) {
        throw new WorkspaceError("forbidden", "A request is decided by its decider, signed in to the workspace: not through an app or an agent.", { detail: { resolution: "approve_yourself", request: { ...refOf(request) } } });
      }
      if (!decidersNow(request).some((key) => keys.includes(key))) throw unknown();
      if (request.state !== "waiting") throw new WorkspaceError("conflict", `This request is ${request.state} already.`, { retryable: false });
      // Nobody decides their own request: another of its deciders does, unless there is nobody else (AGP-010).
      const alone = ownAsking(request, context) && await aloneIn(request.workspace);
      if (ownAsking(request, context) && !alone) {
        throw new WorkspaceError("forbidden", "Nobody decides their own request: another of its deciders does.", {
          detail: { resolution: request.kind === "exception" ? "ask_admin" : "ask_resource_owner", request: { ...refOf(request) } }, retryable: false,
        });
      }
      const access = request.kind === "access" && request.resource ? accesses.get(request.resource.type) : undefined;
      if (wanted === "approved" && request.kind === "access" && !access) throw new WorkspaceError("not_enabled", "The app that keeps this resource is not installed any more.");
      if (wanted === "approved" && personalReplyPreview(request) === null) {
        throw new WorkspaceError("precondition_failed", "The reply cannot be displayed in full. Open private Chat to shorten it and request approval again.");
      }
      if (wanted === "approved" && requiresReviewInput(request) && !await inputForDecision(request)) {
        throw new WorkspaceError("precondition_failed", "The full proposed action is unavailable. Open the request again, or ask the sender to submit a new request.");
      }
      for (const guard of beforeDecideGuards) {
        await guard(request, context, decision);
      }
      const needed = Math.max(1, request.requiredApprovals ?? 1);
      if (decision === "approve" && alreadyApprovedBy(request, context.actor.id)) {
        throw new WorkspaceError("conflict", "You have already approved this request.", { retryable: false });
      }
      const handler = request.capability ? decisionHandlers.get(request.capability) : undefined;
      const trimmedReason = reason?.trim() || undefined;

      // Multi-approver quorum path (`requiredApprovals > 1`) for approvals; declines always terminate immediately.
      if (decision === "approve" && needed > 1) {
        const RECHECK_QUORUM = Symbol("quorum reached concurrently before decision handler");
        const runAttempt = async (allowHandler: boolean): Promise<{ terminal: boolean; record: RequestRecord } | undefined> => {
          const at = now();
          const vote: RequestApprovalVote = {
            id: context.actor.id,
            name: context.actor.name,
            at,
            ...(trimmedReason ? { reason: trimmedReason } : {}),
          };
          const commitVote = () => repository.atomically(async (store) => {
            const live = await store.get(id);
            if (!live || live.state !== "waiting") return undefined;
            if (live.stage !== request.stage) throw unknown();
            const liveVotes = live.approvals ?? [];
            if (liveVotes.some((existing) => existing.id === context.actor.id)) {
              throw new WorkspaceError("conflict", "You have already approved this request.", { retryable: false });
            }
            const run = reviewRun(live);
            const review = run ? await options.taskReviewers?.()?.forRun(live.workspace, run, live.asker.id, true) : undefined;
            if (run && (!review || !review.approvers.includes(context.actor.id))) throw unknown();
            const reachesQuorum = liveVotes.length + 1 >= needed;
            if (reachesQuorum && handler && !allowHandler) {
              throw RECHECK_QUORUM;
            }
            const voted = await store.recordApproval(id, vote);
            if (!voted) {
              const latest = await store.get(id);
              if (latest?.state === "waiting" && alreadyApprovedBy(latest, context.actor.id)) {
                throw new WorkspaceError("conflict", "You have already approved this request.", { retryable: false });
              }
              return undefined;
            }
            if ((voted.approvals?.length ?? 0) < needed) {
              return { terminal: false, record: voted };
            }
            const by = { id: context.actor.id, name: context.actor.name, ...(review ? { taskReview: reviewBinding(review) } : {}) };
            const after = await store.end(id, { state: "approved", at, by });
            if (!after) return undefined;
            if (after.stage !== request.stage) throw unknown();
            await access?.approve(after, context);
            await publish(context, "approved", after);
            return { terminal: true, record: after };
          });
          return access?.withDecision ? await access.withDecision(request, context, decision, commitVote) : await commitVote();
        };

        let result: { terminal: boolean; record: RequestRecord } | undefined;
        const projectedQuorum = (request.approvals?.length ?? 0) + 1 >= needed;
        if (projectedQuorum && handler) {
          await handler.decide(request, context, decision, reason);
          result = await runAttempt(true);
        } else {
          try {
            result = await runAttempt(false);
          } catch (error) {
            if (error !== RECHECK_QUORUM) throw error;
            const latest = await repository.get(id);
            if (!latest || latest.state !== "waiting") {
              result = undefined;
            } else {
              await handler!.decide(latest, context, decision, reason);
              result = await runAttempt(true);
            }
          }
        }
        if (!result) {
          const current = (await repository.get(id))!;
          if (current.state !== wanted || current.decidedBy?.id !== context.actor.id) {
            throw new WorkspaceError("conflict", `This request is ${current.state} already.`, { retryable: false });
          }
          return viewOf(current, keys, context, alone);
        }
        if (result.terminal) {
          await wake(result.record);
          await tell("approved", result.record);
        }
        return viewOf(result.record, keys, context, alone);
      }

      if (handler) {
        // Execute and validate module-owned decision state BEFORE ending the AP3 request so a refusal
        // (e.g. stale file version or out-of-order step) never leaves the AP3 request in a split-brain state.
        await handler.decide(request, context, decision, reason);
      }
      const commit = () => repository.atomically(async (store) => {
        const run = reviewRun(request);
        const review = run ? await options.taskReviewers?.()?.forRun(request.workspace, run, request.asker.id, true) : undefined;
        if (run && (!review || !review.approvers.includes(context.actor.id))) throw unknown();
        const by = { id: context.actor.id, name: context.actor.name, ...(review ? { taskReview: reviewBinding(review) } : {}) };
        const after = await store.end(id, { state: wanted, at: now(), by, ...(wanted === "declined" && trimmedReason ? { reason: trimmedReason } : {}) });
        if (after) {
          if (after.stage !== request.stage) throw unknown();
          if (wanted === "approved") await access?.approve(after, context);
          await publish(context, wanted, after);
        }
        return after;
      });
      const ended = access?.withDecision ? await access.withDecision(request, context, decision, commit) : await commit();
      if (!ended) {
        // Only the same person repeating the same decision receives their earlier success.
        const now = (await repository.get(id))!;
        if (now.state !== wanted || now.decidedBy?.id !== context.actor.id) throw new WorkspaceError("conflict", `This request is ${now.state} already.`, { retryable: false });
        return viewOf(now, keys, context);
      }
      await wake(ended);
      await tell(wanted, ended);
      return viewOf(ended, keys, context, alone);
    },

    async cancel(context, id) {
      const { request, keys } = await visible(context, id);
      if (!askedBy(request, context)) throw new WorkspaceError("forbidden", "Only whoever asked takes a request back.");
      if (request.state !== "waiting") return viewOf(request, keys, context);
      const handler = request.capability ? decisionHandlers.get(request.capability) : undefined;
      if (handler?.cancel) {
        await handler.cancel(request, context);
      }
      const ended = await repository.atomically(async (store) => {
        const after = await store.end(id, { state: "cancelled", at: now() });
        if (after) await publish(context, "cancelled", after);
        return after;
      });
      if (ended) await wake(ended);
      return viewOf(ended ?? (await repository.get(id))!, keys, context);
    },

    async withdraw(workspace, id, reason) {
      const request = await repository.get(id);
      if (!request || request.workspace !== workspace || request.state !== "waiting") return undefined;
      // Read before it ends: those it waits on now are told it is gone, so that nobody is left asked about it.
      const deciders = await peopleOf(request).catch(() => [] as string[]);
      const ended = await repository.atomically(async (store) => {
        const after = await store.end(id, { state: "cancelled", at: now(), reason: reason.trim().slice(0, 1000) });
        if (after) await publish(systemContext(workspace), "cancelled", after);
        return after;
      });
      if (!ended) return undefined;
      await wake(ended);
      await tell("cancelled", ended, [...deciders, ...(ended.asker.kind === "person" ? [ended.asker.id] : [])]);
      return ended;
    },

    async concerns(context, id) {
      const request = await repository.get(id);
      return Boolean(request && sees(request, await keysOf(context), context) && await canReadReview(request, context));
    },

    async sweep(at = now()) {
      let escalated = 0, lapsed = 0;
      for (const request of await repository.expired(at, 500)) {
        const context = systemContext(request.workspace);
        if (request.stage + 1 < request.route.length) {
          const moved = await repository.atomically(async (store) => {
            if (!await store.advance(request.id, request.stage, at + request.lifeMs)) return undefined;
            const after = (await store.get(request.id))!;
            await publish(context, "escalated", after);
            return after;
          });
          if (moved) { escalated++; await tell("escalated", moved); }
          continue;
        }
        const ended = await repository.atomically(async (store) => {
          const after = await store.end(request.id, { state: "lapsed", at });
          if (after) await publish(context, "lapsed", after);
          return after;
        });
        if (ended) { lapsed++; await wake(ended); await tell("lapsed", ended); }
      }
      // A decision that arrived while its task was between running and waiting woke nobody: the task is woken here.
      for (const request of await repository.decidedSince(at - 2 * 3_600_000, 500)) {
        const task = request.task ? await options.tasks?.get(request.task).catch(() => undefined) : undefined;
        if (task?.state === "waiting" && task.waitingFor === waitingForRequest(request.id)) await wake(request);
      }
      return { escalated, lapsed };
    },
  };
  return service;
}
