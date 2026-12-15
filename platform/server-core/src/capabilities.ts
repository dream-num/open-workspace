import { createHash, randomUUID } from "node:crypto";
import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import { actConditionKey, actConditionProblems, actTargetProblems, capabilityActTargets, CAPABILITY_ID, capabilityActsSchema, selectCapabilityActs, type Availability, type CapabilityAct, type CapabilityDefinition, type CatalogEntry, type Channel } from "@open-workspace/core/capability";
import { disabledSuiteForCapability, suiteDisabledReason, type FeatureSuiteId } from "@open-workspace/core/feature-suites";
import { activityTaskOf } from "@open-workspace/core/agent-activity";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, type ErrorBody, type ErrorCode } from "@open-workspace/core/errors";
import { grantVocabularyProblems, isStoredGrantResourceKind } from "@open-workspace/core/grant";
import { administers } from "@open-workspace/core/organization";
import { CatalogError } from "@open-workspace/core/files";
import type { ResourceRef, ResourceUse } from "@open-workspace/core/resource";
import { callbackSchema } from "@open-workspace/core/subscription";
import { stripAdminPrivilege, withAdminPrivilege, type AdminPrivilegeService } from "./admin-roles.ts";
import { admittedReach, approval, boundTargets, forcedAsk, inPerson, ownConversation, planOf, queuedOwnConversation, checkItems, checkServiceTaskTargets, currentItems, itemCeiling, missingGrant, receiptRoot, sameResource, taskPrincipal, withinTask, type AgentResources, type GrantContext, type GrantStore, type TaskReach } from "./agent-grants.ts";
import { agentCall, auditActorAttribution, defaultAgentPolicy, type AgentDecision, type AgentPolicy } from "./agents.ts";
import { appointmentMark, type AgentDelegations, type DelegationAnswer } from "./agent-delegations.ts";
import type { ResolvedResources } from "./agent-grants.ts";
import type { ReadMentionTask } from "./task-credentials.ts";
import { recordedFirst, Unrecorded, withAuditNotes, type AuditRecord, type AuditRepository } from "./audit.ts";
import { actedResource, reversibleAct } from "./undo.ts";
import { fingerprintOf, type IdempotencyEntry, type IdempotencyRepository } from "./idempotency.ts";
import type { RequestRecord } from "./requests/repository.ts";
import { digestOfConfirmed, fingerprintOfAct, refOf, refusalWith, type Requests } from "./requests/service.ts";
import type { Act, ConfirmedAct, RequestRef, RequestRoute } from "@open-workspace/core/request";
import { principalLocalization, token, turnedOffReason, type RequestPrincipal } from "./module.ts";
import { principalBrowser, type WithBrowser } from "./browsers.ts";
import { principalTransport, type WithTransport } from "./transport.ts";
import { principalSetup, type WithSetup } from "./setup-session.ts";
import { setupSessionCapabilities } from "@open-workspace/core/setup";
import type { FileLabelsPort } from "./data-sync.ts";
import { subjectOf, type LocalizationResolver } from "./localization.ts";

/*
 * The capability registry and the pipeline every call goes through, whichever way it came in (architecture.md,
 * section 7). A module contributes capabilities when it starts; the registry checks them and keeps the global
 * catalog. The protocol adapters (protocols/http, protocols/mcp) and, later, automation and the CLI turn a
 * request into an `ExecutionContext` and an input, and hand both to `execute`:
 *
 *   1. the context, from the verified session or token, built by the adapter;
 *   2. the channel: a capability is served only where it says it is;
 *   3. the caller's scopes;
 *   4. availability: missing, switched off, not set up or out of reach, each with its reason;
 *   5. the input, against the capability's schema;
 *   6. the resources the input points at, each with what the call does to it, handed to authorization (W5);
 *   7. for a command that names an idempotency key, the answer kept under it, when there is one;
 *   8. the implementation;
 *   9. in testing, the output against its schema, so that no schema says one thing while the code does another;
 *  10. the audit record of a command, or of any call refused (audit.ts), with the task, the operation and the grant
 *      items a person's activity shares with it (AGP-044).
 *
 * An agent's call of an act a role is offered is also put to whoever keeps agents' appointments (AX1,
 * agent-delegations.ts), with the rules of step 3: in the run a place started for an appointment, the appointment's
 * lists let the act run without asking, ask whom the role says, or refuse it, and an act no appointment in force
 * covers is refused. In any other run they say nothing, save of an act that is a role's alone.
 *
 * The events a command's change causes are published by the module, in the change's transaction (events/bus.ts).
 */

/** A capability as a module contributes it: its definition and its implementation. */
export interface Capability<Input = Record<string, unknown>, Output = unknown> {
  definition: CapabilityDefinition;
  /**
   * Whether it can run now for the caller, whose context says which organization asks: a use of a model that one
   * organization turned off is off there and nowhere else. Absent: whenever its module runs.
   */
  availability?(context: ExecutionContext): Availability | Promise<Availability>;
  /**
   * The resources an input points at and what the call does to each, such as `read` or `edit` (core/access.ts),
   * for authorization to decide before the implementation runs. A capability whose implementation asks on its
   * own, as Drive's do through the routes' code, leaves it out.
   */
  resources?(input: Input, context: ExecutionContext): ResourceUse[] | ResolvedResources | Promise<ResourceUse[] | ResolvedResources>;
  /**
   * The declared acts this call asks for, when which of them apply depends on the resource as it is and not only on
   * the input: an Office tool asks `write_worktree` instead of `edit` of a document whose agent changes go to a
   * worktree (AP5, AGP-025). Answers a subset of `definition.acts`. Absent: the acts `when` selects from the input.
   */
  acts?(input: Input, context: ExecutionContext): CapabilityAct[] | Promise<CapabilityAct[]>;
  /**
   * What the act will really do, resolved from the server-side state its input points at (AGP-031): the recipients,
   * files and content a draft holds now, the members a message reaches, the guests an invitation goes to, the version
   * a change is made to, with a digest of what is written or sent. Asked where a rule says "ask first": the
   * confirmation shows it and its fingerprint binds it, and it is asked again just before the act runs; an act that
   * would do otherwise than was approved is asked about again. Absent: the input alone is what is confirmed, which
   * holds only for a capability whose input says everything its act does.
   */
  confirmation?(input: Input, context: ExecutionContext): ConfirmedAct | Promise<ConfirmedAct>;
  /**
   * Whether this call is, by what its module verified on the server, its person's own asking (section 13.1 of the
   * agent permissions): the reply a chat platform's bot posts in the thread where its linked speaker mentioned it
   * answers what that person asked there. A rule that says "ask first" has its answer in the asking, so the person is
   * not asked back, as for `askedInPerson`; a rule that forbids still forbids, and every other check is made. Asked
   * only of an agent's or an app's call, before the input is checked: it answers `false` for any input it cannot verify.
   */
  askedByItsPerson?(input: Record<string, unknown>, context: ExecutionContext): boolean | Promise<boolean>;
  /** A caller-level access rule the module can decide before checking delegated consent. */
  authorizeCaller?(context: ExecutionContext): void | Promise<void>;
  /**
   * Optional domain-specific refusal message when the central administrative privilege check denies a call
   * (for example, explaining an IT-locked group policy exception to non-guest members while disclosing nothing to guests).
   */
  explainAdminRefusal?(input: Input, context: ExecutionContext): string | undefined | Promise<string | undefined>;
  /** Rechecks access to the contents of an already-produced command result without executing that command. */
  authorizeResult?(input: Input, context: ExecutionContext, output: unknown): void | Promise<void>;
  /** A private, live result must be read and authorized again, even when the caller repeats a key. */
  retainResult?: false;
  /**
   * When true, any agent or delegated app call MUST pass server-verified human confirmation (either an approved
   * confirmation request or an approved `ask_for_plan` step), never bypassed by default policy or trusted-terminal
   * approval (BP63 Part O.4).
   */
  alwaysRequireConfirmation?: true;
  run(input: Input, context: ExecutionContext, signal?: AbortSignal): Output | Promise<Output>;
  /** Reconnects a pending client idempotency key to work already admitted to a durable queue. */
  resumePending?(input: Input, context: ExecutionContext): Promise<{ output: Output } | undefined>;
  /**
   * Whether an input still fits what it points at, without doing anything: a sheet's column it writes to, a space it
   * posts in. Verifying a flow asks it of every step before the flow may be turned on (FLW-020), through `check`.
   * Absent: nothing beyond the schema and the resources' authorization is checked.
   */
  check?(input: Input, context: ExecutionContext): CallFinding[] | Promise<CallFinding[]>;
}

/** Something a check found that would make a call fail, in words a person can act on. */
export interface CallFinding {
  code: string;
  message: string;
  /** What puts it right. */
  fix: string;
  /** Where in the input, as a JSON Pointer, when it is about one field. */
  path?: string;
}

/**
 * What `check` answers: the refusal the pipeline would answer with now, if any, with its code; otherwise what the
 * capability's own check found.
 */
export interface CheckResult {
  refusal?: ErrorBody;
  findings: CallFinding[];
}

export type { ResourceUse } from "@open-workspace/core/resource";

/** What `register` throws: capabilities that break the rules of the catalog, with every reason. */
export class CapabilityRuleError extends Error {}

/** An output that is a picture. Adapters send its bytes as they are, where other outputs go as JSON. */
export class Picture {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  constructor(bytes: Uint8Array, mimeType: string) {
    this.bytes = bytes;
    this.mimeType = mimeType;
  }
}

/**
 * What the pipeline asks of whoever keeps agents' appointments to a place (AX1; `AgentDelegations`): what an
 * appointment says of one call, and the binding of each request made under one.
 */
export interface AppointmentRules extends Pick<AgentDelegations, "rule" | "bind"> {
  /** Whether any role is offered the capability. Asked first, so that every other call is not put to the keeper. */
  offers(capability: string): boolean;
}

/** The rule an act is asked about or refused by where an appointment's own lists say so; the organization's rule where its policy does. */
export const APPOINTMENT_RULE = { key: "workspace.agentAppointment", level: "appointment" } as const;

export interface CapabilityRegistry {
  recheckTask(context: ExecutionContext, reach: TaskReach): Promise<void>;
  registerGrantStore(store: GrantStore): void;
  /** The keeper of agents' appointments, asked about every agent's call of an act a role is offered (AX1). */
  registerAgentDelegations(rules: AppointmentRules): void;
  registerAgentResources(resources: AgentResources): void;
  registerAgentPolicy(policy: AgentPolicy): void;
  /** Registers the central administrative privilege evaluator enforced on every `administrative: true` capability (BP57). */
  registerAdminPrivileges(service: Pick<AdminPrivilegeService, "evaluate"> & Partial<Pick<AdminPrivilegeService, "myStanding">>): void;
  /** Registers BP30 sensitivity labels lookup for V.8 outside-agent `blockedSensitivityLabels` enforcement. */
  registerFileLabels(port: Pick<FileLabelsPort, "fileLabels">): void;
  /** What a run shows before it starts an act. Execution always checks the current rule again. */
  agentDecision: AgentPolicy["decide"];

  /** Adds a module's capabilities. It throws, with the reasons, when one of them breaks a rule of the catalog. */
  register(capabilities: Capability[]): void;
  /** Every definition, in the order they were registered, for an adapter that sets up its routes at start. */
  definitions(): CapabilityDefinition[];
  /** The capabilities a caller may use, with whether each can run now. */
  catalog(context: ExecutionContext, ids?: readonly string[]): Promise<CatalogEntry[]>;
  /** Runs one capability through the pipeline. A refusal is a `WorkspaceError`. */
  execute(id: string, input: unknown, context: ExecutionContext, signal?: AbortSignal): Promise<unknown>;
  /**
   * Takes a call through the pipeline up to the implementation, without running it and without recording it: the
   * channel, the scopes, availability, the input's schema, the resources' authorization and the capability's own
   * `check`. What verifying a flow asks of each of its steps (FLW-020).
   */
  check(id: string, input: unknown, context: ExecutionContext): Promise<CheckResult>;
  /** Admit a program's source-owned projection of a query. Candidates do not spend grants. Rechecks within one call use its exact receipt. */
  admitRead(id: string, input: Record<string, unknown>, context: ExecutionContext, mode?: "candidate"): Promise<boolean>;
  /**
   * Whether what its person gave an app lets it do this act on a resource a running call came upon, beyond those the
   * call was admitted for. `Authorization.check` answers for the person and not for the app's items, so a module that
   * is about to name another module's resource to an app asks both. It consumes nothing. Who acts without an app's
   * grant, a person, their Workspace Agent or a service account, is held by `Authorization.check` alone: `true`.
   */
  grantAllows(context: ExecutionContext, resource: ResourceRef, act: string): Promise<boolean>;
  /**
   * For a plan of an administrator's own agent (section 13.1): takes one of its acts through the pipeline as `check`
   * does, without asking anyone, and answers the act as it would run, with what its capability resolved it to do and
   * the fingerprint a plan binds it by. A refusal other than being asked first is thrown.
   */
  planned(id: string, input: unknown, context: ExecutionContext): Promise<{ definition: CapabilityDefinition; act: Act; fingerprint: string }>;
  /**
   * Asks for the confirmation of one act without making it (AP3), as a call that asks first would, and records the
   * asking: the request that waits for it now, or the one already approved and not yet used. `undefined` when nothing
   * asks first about it. A refusal for any other reason is thrown, as the call would be refused.
   */
  ask(id: string, input: unknown, context: ExecutionContext): Promise<RequestRef | undefined>;
  /**
   * For a step a module runs itself, as a flow's engine runs a call through a connection (X6): takes the call through
   * the pipeline as `execute` would, making the request a rule that asks first makes, and claims an approved
   * confirmation for this one act before it is done, so that it happens once (AGP-031). A refusal is thrown as the call
   * would be refused, with the waiting request in `detail.request`. Answers the confirmation it claimed, if any.
   */
  claim(id: string, input: unknown, context: ExecutionContext): Promise<{ confirmedBy?: string }>;
  authorizeResult(id: string, input: unknown, context: ExecutionContext, output: unknown): Promise<void>;
  /**
   * For a route that stands for a capability (`ProgramRoute` in module.ts): takes the call a program's request
   * amounts to through the pipeline up to the implementation, as `execute` would, and records it, so that one place
   * decides for every way in (AGP-070). `input` is what of the capability's input the request names, enough to find
   * the call's resources; it is not checked against the whole schema, since the route takes the rest its own way.
   * A refusal is thrown, recorded as a refused call is. Admitted, the call's audit record is written before this
   * answers, whatever the capability's kind, and the route's handler runs only then: a call that cannot be recorded
   * is refused with `unavailable` before anything was done.
   */
  admitRoute(id: string, input: Record<string, unknown>, context: ExecutionContext): Promise<void>;
}

/** The catalog and its pipeline, for a module that runs other modules' capabilities, as automation does. */
export const CAPABILITIES = token<CapabilityRegistry>("workspace.capabilities", "the catalog of capabilities and its pipeline");

export interface RegistryOptions {
  mentionTask?: ReadMentionTask;
  localize?: LocalizationResolver;
  /** Checks every output against its schema. On in the tests; a mismatch is then an error. */
  checkOutputs?: boolean;
  /**
   * Told of every call when it has ended: who for, through what, and how it ended. The audit log takes its
   * records from here (W7); until then the tests read them.
   */
  onExecuted?(record: ExecutionRecord): void;
  /** Decides whether the context may do what a call does to the resources it points at, and throws when not. */
  authorize?(context: ExecutionContext, definition: CapabilityDefinition, resources: ResourceUse[]): void | Promise<void>;
  /** Where commands, and calls refused, are recorded. */
  audit?: AuditRepository;
  /** Where the answers to calls with an idempotency key are kept. */
  idempotency?: IdempotencyRepository;
  /**
   * The request service (AP3). With it, an act a rule says to ask first about is refused with a request for its
   * confirmation and runs once that is approved (AGP-031), and an act the caller's own access falls short of is
   * refused with a request to whoever may grant it (AGP-033). Without it such an act is refused, and nobody is asked.
   */
  requests?: Pick<Requests, "confirmation" | "access" | "used" | "planStep"> & Partial<Pick<Requests, "registerActs" | "requiresReviewInput">>;
  /**
   * The modules the organization turned off (EXT-11). A module that is off has its capabilities in the catalog as
   * `not_enabled`, out of MCP's list, and refused. Asked once per catalog and once per call.
   */
  modulesOff?(workspace: string): Promise<ReadonlySet<string>>;
  /**
   * The workspace Feature Suites currently enabled (BP93). A capability gated by a disabled suite is omitted from
   * HTTP `/workspace-api/capabilities`, MCP `tools/list`, and Copilot tool budgets, and refused with `403 not_enabled`.
   */
  enabledFeatureSuites?(workspace: string): Promise<ReadonlySet<FeatureSuiteId>>;
  /** Whether the organization opened administration to outside MCP clients (ADM-06). Off when absent. */
  administrationOverMcp?(workspace: string): Promise<boolean>;
  /**
   * Runs a capability declared `execution: "task"` as a task of the workspace's queues, once the call was checked,
   * and answers with the task to follow. The task runs it again with its own context, which carries `taskId`.
   * `callback` is the address the caller gave to be told when the task ends (AGF-005), taken out of the input.
   */
  defer?(id: string, input: unknown, context: ExecutionContext, options?: { callback?: string }): Promise<unknown>;
  /**
   * Refuses, by throwing, a call the deployment does not take now whatever the caller may do: a restored server held
   * until its administrators release it takes no command but the release (operations/restore.ts, EN3).
   */
  gate?(id: string, definition: CapabilityDefinition, context: ExecutionContext): Promise<void>;
  now?(): number;
}

/** What one call gathers for its audit record on its way through the pipeline. */
interface Recording {
  operation: NonNullable<AuditRecord["operation"]>;
  /** The one act this call is (AGP-044). */
  operationId: string;
  /** The grant items that allowed it. */
  grantItems?: string[];
}

/**
 * The id of the act a call is. A caller that names an idempotency key says itself which calls are one act; a step of a
 * task that repeats the call it was queued for is that call's act; anything else is an act of its own.
 */
function operationIdOf(context: ExecutionContext, admitted?: TaskReach["operation"]): string {
  const key = admitted?.idempotencyKey ?? context.idempotencyKey;
  if (key) return "op-" + createHash("sha256").update(JSON.stringify([context.workspace, context.actor.id, context.delegation?.client, context.delegation?.grant, key])).digest("hex").slice(0, 32);
  return admitted?.key ?? randomUUID();
}

/** That a call ran without asking under a rule that says ask first, because its terminal is trusted, as the audit keeps it. */
type Trusted = NonNullable<NonNullable<AuditRecord["operation"]>["trusted"]>;

/** How long an idempotency key keeps its answer. */
export const IDEMPOTENCY_TTL = 24 * 60 * 60 * 1000;
/** Where a key's receipt is kept: the caller's kind, app, grant and key, and a task's credential its task. The separator is outside the public key alphabet. */
const receiptKeyOf = (context: ExecutionContext, key: string) => "v2|" + createHash("sha256").update(JSON.stringify([context.actor.kind, context.delegation?.client, context.delegation?.grant, key, ...(context.delegation?.task ? [context.delegation.task] : [])])).digest("hex");

/** One call, as the audit log will keep it. */
export interface ExecutionRecord {
  requestId: string;
  capability: string;
  workspace: string;
  actor: ExecutionContext["actor"];
  channel: ExecutionContext["channel"];
  /** `done`, or the code it was refused with. */
  outcome: "done" | ErrorCode;
}

/**
 * The context of one call from a principal, as an adapter builds it. A principal that works in no organization
 * has none: an adapter answers it as refused (`NO_ORGANIZATION` in module.ts).
 */
export function contextFor(principal: RequestPrincipal, channel: ExecutionContext["channel"], requestId: string = randomUUID()): ExecutionContext {
  const { user, kind, scopes, via } = principal;
  // A set-up session works in the organization it sets up, before its person belongs to it (FR1).
  const setup = (principal as WithSetup)[principalSetup];
  const workspace = principal.workspace ? { id: principal.workspace.id, role: principal.workspace.role } : setup ? { id: setup.workspace, role: undefined } : undefined;
  if (!workspace) throw new WorkspaceError("forbidden", "You are not a member of an organization in this workspace yet. Ask an administrator to invite you.", { detail: { resolution: "ask_admin" } });
  const localization = principal[principalLocalization];
  // A browser's proof belongs to the page's own requests: a program's way in never carries one (EN2).
  const browser = (principal as WithBrowser)[principalBrowser];
  const transport = (principal as WithTransport)[principalTransport];
  return { workspace: workspace.id, ...(workspace.role ? { role: workspace.role } : {}), actor: { id: user.id, name: user.name, kind }, scopes, channel, requestId,
    ...(via ? { delegation: via } : {}), ...(setup ? { setup: true as const, [principalSetup]: setup } : {}),
    ...(localization ? { localization } : {}), ...(browser && !via && channel === "page" ? { browser } : {}),
    ...(transport ? { [principalTransport]: transport } : {}) };
}

/** Says in words what is wrong with an input, the way a person would put it. */
function described(errors: ErrorObject[] | null | undefined) {
  return (errors ?? []).map((error) => {
    const where = error.instancePath ? error.instancePath.slice(1).replaceAll("/", ".") : "the input";
    if (error.keyword === "required") return `${error.params.missingProperty} is needed.`;
    if (error.keyword === "enum") return `${where} must be one of ${(error.params.allowedValues as unknown[]).join(", ")}.`;
    if (error.keyword === "type") return `${where} must be ${[error.params.type].flat().join(" or ")}.`;
    return `${where} ${error.message}.`;
  }).join(" ");
}

const known = (state: Availability["state"]): ErrorCode => state === "ready" ? "internal" : state;

/**
 * A capability that runs as a task takes a `callback` address besides its own input (AGF-005): the registry adds it
 * to the input's schema, so that every channel describes it, and takes it out again before the capability sees it.
 */
function withCallback(definition: CapabilityDefinition): CapabilityDefinition {
  if (definition.execution !== "task") return definition;
  const properties = (definition.input.properties ?? {}) as Record<string, unknown>;
  return { ...definition, input: { ...definition.input, properties: { ...properties, callback: callbackSchema } } };
}

/**
 * A call its module asks its person about whatever the rules say, as a proposal of a person's own agent is (AP3): it
 * is confirmed by a request like an act a rule asks first about, and runs once that is approved. A rule that forbids
 * still forbids. A module resuming one published request can bind the call to its id so it cannot ask again.
 */
export function askFirst(context: ExecutionContext, because: string, rule?: { key: string; level: string }, title?: string, request?: string): ExecutionContext {
  return Object.assign({ ...context }, { [forcedAsk]: { because, ...(rule ? { rule } : {}), ...(title ? { title } : {}), ...(request ? { request } : {}) } });
}
/**
 * A call of an administrator's own agent made as the act at `index` of the plan `request` (section 13.1): the act the
 * approved plan holds at that place runs without being asked again, once, under the plan's key for that place; any
 * other is asked about on its own.
 */
export function withinPlan(context: ExecutionContext, request: string, index: number): ExecutionContext {
  return Object.assign({ ...context }, { [planOf]: { request, index } });
}
/**
 * Server-only mark of a call a person's own Workspace Agent makes in a conversation with them, there and then, as
 * Copilot's conversation runs make theirs. Never on a task, a mention's run, a flow's step or work the agent does on
 * its own: there nobody is present to review what it administers. The run that sets it decides from what started it
 * (Copilot's `talksWithItsPerson`); a context with a task or over flows is refused it here as well.
 */
export function inOwnConversation(context: ExecutionContext): ExecutionContext {
  return Object.assign({ ...context }, { [ownConversation]: true as const });
}
/**
 * Server-only check that `context` is genuinely a person's own Workspace Agent acting directly in conversation
 * with them (`inOwnConversation`), never a mention task, personal flow step, proactive run, outside app, or forged context.
 */
export function isInOwnConversation(context: ExecutionContext): boolean {
  return (context as GrantContext)[ownConversation] === true
    && context.taskId === undefined
    && !context.flowStep
    && context.channel !== "automation"
    && context.actor.kind === "person"
    && Boolean(context.actor.agent)
    && !context.actor.agent!.onItsOwn
    && !context.delegation;
}
/**
 * Server-only mark re-attached strictly by internal synchronous tool-queue wrappers (e.g. `office-headless`)
 * when `isInOwnConversation` was already verified at submission time. Never grants administration privileges.
 */
export function inQueuedOwnConversation(context: ExecutionContext): ExecutionContext {
  return Object.assign({ ...context }, { [queuedOwnConversation]: true as const });
}
/** Whether `context` carries the server-only mark from an internal tool-queue wrapper of a verified own conversation. */
export function isInQueuedOwnConversation(context: ExecutionContext): boolean {
  return (context as GrantContext)[queuedOwnConversation] === true
    && !context.flowStep
    && context.channel !== "automation"
    && context.actor.kind === "person"
    && Boolean(context.actor.agent)
    && !context.actor.agent!.onItsOwn
    && !context.delegation;
}
/**
 * Whether the context is an administrator's own Workspace Agent in a conversation with them (`inOwnConversation`),
 * through no app and in no task: it may call administration capabilities whether or not the organization opened
 * administration to programs, and asks its administrator first, for a whole plan or act by act (section 13.1).
 * `workspace.mcpAdministration` governs apps and everything else.
 */
export function administratorsOwnAgent(context: ExecutionContext): boolean {
  return isInOwnConversation(context) && (administers(context.role) || context.scopes.includes("admin"));
}
/** The rule an administrator's own agent's administration act is asked by, outside an approved plan. */
export const ADMINISTRATION_RULE = { key: "workspace.administrationByAgent", level: "default" } as const;
/**
 * Server-only proof that the context's person asked for exactly this call themselves, a moment ago and verified, as by
 * a mention their chat platform signed (AGP-060). A rule that says "ask first" has its answer in the asking, so the
 * person is not asked back; a rule that forbids still forbids, and every other check is made.
 */
export function askedInPerson(context: ExecutionContext, fingerprint: string): ExecutionContext {
  return Object.assign({ ...context }, { [approval]: fingerprint, [inPerson]: true as const });
}

/** Where the pipeline marks each call it admits, server-side only. */
const callKey = Symbol("call");

/**
 * A value the pipeline makes for each call it admits, the same for everything that call asks of its capability (the
 * acts, the confirmation, the run) and new for a call a capability makes in turn: what a module may key what it
 * resolved for one call on, in a `WeakMap`. No client sets it, unlike a request id. Absent outside the pipeline.
 */
export function callOf(context: ExecutionContext): object | undefined {
  return (context as { [callKey]?: object })[callKey];
}

/** Where a confirmed call carries what it was approved to do, server-side only. */
const confirmedActKey = Symbol("confirmedAct");

/** Server-verified human confirmation metadata attached exclusively by the capability pipeline. */
export interface VerifiedConfirmation {
  requestId: string;
  confirmedBy?: string;
  kind: "confirmation" | "plan";
}

const verifiedConfirmationKey = Symbol("verifiedConfirmation");

/**
 * Returns the server-verified human confirmation (approved confirmation request or approved `ask_for_plan` step)
 * attached by the capability pipeline for this call, or `undefined` when the call was not confirmed through the
 * pipeline's request store. Never inherited by nested capability calls.
 */
export function verifiedConfirmationOf(context: ExecutionContext): VerifiedConfirmation | undefined {
  return (context as { [verifiedConfirmationKey]?: VerifiedConfirmation })[verifiedConfirmationKey];
}

/**
 * What a call that runs under a person's confirmation was approved to do (AGP-031), as its capability's
 * `confirmation` resolved it just before the act: the recipients, members, files and versions it may reach and write.
 * The pipeline compares that with the approval before the capability runs; what the capability reads again while it
 * runs is not covered by that comparison, so a capability acts on this, or holds what it is about to do to it with
 * `holdToConfirmed` at the moment it does it. Absent for a call that was not confirmed.
 */
export function confirmedActOf(context: ExecutionContext): ConfirmedAct | undefined {
  return (context as { [confirmedActKey]?: ConfirmedAct })[confirmedActKey];
}

/** Resolve one read-only source for an act under review. The source still passes its own policies and grants. */
export function readForConfirmation(registry: Pick<CapabilityRegistry, "definitions" | "execute">, id: string, input: unknown, context: ExecutionContext) {
  const source = registry.definitions().find(entry => entry.id === id);
  if (!source) throw new WorkspaceError("not_found", "This source capability is unavailable.");
  if (source.kind !== "query" || source.effect !== "none") throw new WorkspaceError("forbidden", "Resolving a confirmation requires a read-only source.");
  const { [forcedAsk]: _outerRequest, [confirmedActKey]: _outerApproval, [verifiedConfirmationKey]: _outerVerified, idempotencyKey: _outerKey, ...reader } = context as GrantContext & { [confirmedActKey]?: ConfirmedAct; [verifiedConfirmationKey]?: VerifiedConfirmation };
  return registry.execute(id, input, reader);
}

/** The context as a call that was not confirmed runs with: without the approval of a call that made this one. */
function withoutConfirmed(context: ExecutionContext, operation: NonNullable<AuditRecord["operation"]>): ExecutionContext {
  if (!(confirmedActKey in context) && !(verifiedConfirmationKey in context)) return context;
  const { [confirmedActKey]: _inherited, [verifiedConfirmationKey]: _inheritedVerified, ...rest } = context as ExecutionContext & { [confirmedActKey]?: ConfirmedAct; [verifiedConfirmationKey]?: VerifiedConfirmation };
  return withAuditNotes(rest, operation);
}

/** What a capability throws when its act, as it is about to be done, is not the one its person confirmed. */
export class ConfirmedActChanged extends WorkspaceError {
  /** The act as it would be done now: what the person is asked about again. */
  readonly act: ConfirmedAct;
  constructor(act: ConfirmedAct) {
    super("forbidden", "What this act would do changed since it was confirmed. Make the call again to be asked about it as it is now.", { retryable: false });
    this.act = act;
  }
}

/**
 * Refuses, with `ConfirmedActChanged`, unless `act` is what the call was confirmed to do; does nothing for a call that
 * was not confirmed. Called by a capability with what it is about to send or write, from the very values it then sends
 * or writes, so that nothing read later can differ from what was approved (issue #479).
 */
export function holdToConfirmed(context: ExecutionContext, act: ConfirmedAct): void {
  const confirmed = confirmedActOf(context);
  if (confirmed && digestOfConfirmed(confirmed) !== digestOfConfirmed(act)) throw new ConfirmedActChanged(act);
}

export type { AgentResources, GrantStore } from "./agent-grants.ts";
export { itemCovers, missingGrant } from "./agent-grants.ts";
export { fingerprintOf } from "./idempotency.ts";

export function createRegistry(options: RegistryOptions = {}): CapabilityRegistry {
  // Union types (`["string", "null"]`) are how the inputs say "this or empty"; other unknown keywords are mistakes.
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  const validActs = ajv.compile(capabilityActsSchema);
  // `definition` is the capability's as the catalog shows it: a task's input takes a callback as well.
  const entries = new Map<string, { capability: Capability; definition: CapabilityDefinition; input: ValidateFunction; output: ValidateFunction }>();
  type ReadReceipt = { reach: TaskReach; items?: string[]; confirmation?: string };
  const sourceReads = new WeakMap<object, Map<string, Promise<ReadReceipt | undefined>>>();
  // The request service asks which acts are administration when an agent asks for a plan of them (section 13.1).
  options.requests?.registerActs?.((id) => entries.get(id)?.definition);

  function problems(definition: CapabilityDefinition) {
    const found: string[] = [];
    const { id, module } = definition;
    if (validActs(definition.acts)) {
      const issues = [...grantVocabularyProblems(definition.acts), ...actConditionProblems(definition.acts, definition.input), ...actTargetProblems(definition.acts, definition.input)];
      found.push(...issues.map(problem => `${id}: ${problem}`));
    } else found.push(`${id}: invalid acts declaration: ${ajv.errorsText(validActs.errors)}`);
    if (!CAPABILITY_ID.test(id)) found.push(`${id}: an id is <module>.<noun>.<verb> in lower case`);
    if (!id.startsWith(`${module}.`)) found.push(`${id}: the id must start with its module, ${module}`);
    if (entries.has(id)) found.push(`${id}: registered twice`);
    if (!Number.isInteger(definition.version) || definition.version < 1) found.push(`${id}: the version is a whole number from 1`);
    if (!definition.description.trim()) found.push(`${id}: it needs a description`);
    if (!definition.channels.length) found.push(`${id}: it names no channel`);
    if (definition.input.type !== "object") found.push(`${id}: the input is an object`);
    if (definition.kind === "query" && definition.effect !== "none") found.push(`${id}: a query changes nothing, so its effect is none`);
    if (definition.execution === "task" && (definition.input.properties as Record<string, unknown> | undefined)?.callback) {
      found.push(`${id}: callback is the address a task's caller is told at, which the registry adds; name the input otherwise`);
    }
    return found;
  }

  const now = options.now ?? Date.now;
  let policy = defaultAgentPolicy;
  let grants: GrantStore | undefined;
  let resources: AgentResources | undefined;
  let appointments: AppointmentRules | undefined;
  let adminPrivileges: (Pick<AdminPrivilegeService, "evaluate"> & Partial<Pick<AdminPrivilegeService, "myStanding">>) | undefined;
  let fileLabels: Pick<FileLabelsPort, "fileLabels"> | undefined;
  const auditedRule = (ruling: AgentDecision) => ({ ...ruling.rule, decision: ruling.decision as "ask" | "forbidden" });

  // V.8 outside-agent toolset aliases and label matching helpers.
  const TOOLSET_ALIASES: Readonly<Record<string, string>> = { files: "drive", documents: "office", flows: "automation", people: "organization" };
  function matchesAllowedToolsets(definition: CapabilityDefinition, allowed: readonly string[]): boolean {
    if (!allowed.length) return true;
    const normalized = new Set(allowed.map((entry) => {
      const lower = entry.trim().toLowerCase();
      return TOOLSET_ALIASES[lower] ?? lower;
    }).filter(Boolean));
    if (normalized.has("all")) return true;
    if (normalized.has(definition.module.toLowerCase())) return true;
    if (definition.administrative && normalized.has("admin")) return true;
    if (definition.toolsets?.some((set) => normalized.has(set.toLowerCase()))) return true;
    return false;
  }
  const LABEL_CHECK_MODULES = new Set(["drive", "office", "copilot", "knowledge", "sites"]);
  function candidateFileIds(definition: CapabilityDefinition, values: Record<string, unknown>, targets: readonly ResourceRef[], uses: readonly ResourceUse[]): string[] {
    const ids = new Set<string>();
    for (const target of targets) if (target.type === "drive.file" || target.type === "drive.folder") ids.add(target.id);
    for (const use of uses) if (use.resource.type === "drive.file" || use.resource.type === "drive.folder") ids.add(use.resource.id);
    if (LABEL_CHECK_MODULES.has(definition.module)) {
      for (const field of ["id", "file", "fileId", "document", "sourceId", "sourceFileId"]) {
        const val = values[field];
        if (typeof val === "string" && val.trim()) ids.add(val.trim());
      }
      for (const listField of ["files", "sourceFiles", "fileIds"]) {
        const arr = values[listField];
        if (Array.isArray(arr)) {
          for (const item of arr) if (typeof item === "string" && item.trim()) ids.add(item.trim());
        }
      }
    }
    return [...ids];
  }
  async function blockedLabelsOnFile(workspace: string, fileId: string, blocked: readonly string[]): Promise<string[]> {
    if (!fileLabels?.fileLabels || !blocked.length) return [];
    const want = new Set(blocked.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
    if (!want.size) return [];
    let attached: Awaited<ReturnType<NonNullable<FileLabelsPort["fileLabels"]>>>;
    try {
      attached = await fileLabels.fileLabels(workspace, fileId);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError("unavailable", "Unable to verify file sensitivity labels for outside app access.", {
        detail: { reason: "sensitivity_label_check_failed", fileId },
      });
    }
    const matched: string[] = [];
    for (const entry of attached) {
      if (want.has(entry.labelId.toLowerCase()) || want.has(entry.labelName.toLowerCase())) {
        matched.push(entry.labelName || entry.labelId);
      }
    }
    return matched;
  }
  async function filterBlockedLabelOutput(workspace: string, definition: CapabilityDefinition, output: unknown, blocked: readonly string[]): Promise<unknown> {
    if (!fileLabels?.fileLabels || !blocked.length || definition.kind !== "query" || !LABEL_CHECK_MODULES.has(definition.module)) return output;
    if (!output || typeof output !== "object" || output instanceof Picture) return output;
    const filterList = async (items: unknown[]): Promise<unknown[]> => {
      const kept: unknown[] = [];
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) { kept.push(item); continue; }
        const rec = item as Record<string, unknown>;
        const resource = rec.resource && typeof rec.resource === "object" && !Array.isArray(rec.resource)
          ? rec.resource as { type?: unknown; id?: unknown }
          : undefined;
        const fileId = typeof rec.fileId === "string" ? rec.fileId
          : typeof rec.documentId === "string" ? rec.documentId
          : typeof rec.sourceId === "string" && rec.sourceType === "drive" ? rec.sourceId
          : (resource && (resource.type === "drive.file" || resource.type === "drive.folder") && typeof resource.id === "string") ? resource.id
          : (definition.module === "drive" && typeof rec.id === "string") ? rec.id
          : undefined;
        if (fileId) {
          const matched = await blockedLabelsOnFile(workspace, fileId, blocked);
          if (matched.length) continue;
        }
        kept.push(item);
      }
      return kept;
    };
    if (Array.isArray(output)) return filterList(output);
    const rec = output as Record<string, unknown>;
    let next: Record<string, unknown> | undefined;
    for (const key of ["files", "items", "results", "passages"]) {
      if (Array.isArray(rec[key])) {
        next ??= { ...rec };
        next[key] = await filterList(rec[key] as unknown[]);
      }
    }
    return next ?? output;
  }

  /** The refusal of an act an appointment forbids, or that no appointment in force covers (AGH-103, HAT-02, HAT-28). */
  function refusedByAppointment(answer: DelegationAnswer): WorkspaceError {
    const rule = answer.policy ?? APPOINTMENT_RULE;
    const ends: Record<NonNullable<DelegationAnswer["ended"]>, string> = {
      stopped: "it was stopped", expired: "its time ran out", place_ended: "its call or space ended", appointer_left: "whoever appointed the agent may no longer appoint there",
      agent_paused: "the agent was paused", removed: "the agent was removed from the place", replaced: "another appointment took its place",
    };
    const message = answer.because === "held"
      ? "A host took over from the agent: it cannot act while held."
      : answer.because !== "unappointed"
      ? answer.policy ? "The organization's rules do not let an appointed agent do this." : "The agent's appointment says it never does this."
      : answer.ended ? `The agent's appointment has ended: ${ends[answer.ended]}. It does no act of its role there any more.`
        : "Only an agent appointed to this place does this, in the run its appointment started, and no appointment in force covers this call.";
    return new WorkspaceError("forbidden", message, { retryable: false, detail: {
      resolution: "forbidden_by_policy", rule: rule.key, level: rule.level,
      appointment: { because: answer.because, ...(answer.delegation && { delegation: answer.delegation.id }), ...(answer.ended && { ended: answer.ended }) },
    } });
  }
  /** Whom an act asked about under an appointment is decided by: its appointer, or the managers of its place. */
  const decidersOf = ({ delegation, asks }: DelegationAnswer): RequestRoute | undefined => !delegation ? undefined
    : asks === "managers" ? [[{ kind: "managers", type: delegation.place.type, id: delegation.place.id }]] : [[{ kind: "person", id: delegation.appointedBy }]];


  const nothingOff: ReadonlySet<string> = new Set();
  async function availabilityOf(
    capability: Capability,
    off: ReadonlySet<string>,
    suitesEnabled: ReadonlySet<FeatureSuiteId> | undefined,
    context: ExecutionContext,
  ): Promise<Availability> {
    if (off.has(capability.definition.module)) return { state: "not_enabled", reason: turnedOffReason(capability.definition.module) };
    if (suitesEnabled) {
      const blockedSuite = disabledSuiteForCapability(capability.definition.id, suitesEnabled, capability.definition.suite);
      if (blockedSuite) {
        return { state: "not_enabled", reason: suiteDisabledReason(blockedSuite) };
      }
    }
    try {
      return (await capability.availability?.(context)) ?? { state: "ready" };
    } catch (error) {
      return { state: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  /** The ways in that serve a capability for the context: administration reaches MCP only where the organization opened it. */
  function channelsFor(definition: CapabilityDefinition, administrationOpened: boolean): readonly Channel[] {
    if (!definition.administrative || definition.channels.includes("mcp")) return definition.channels;
    return administrationOpened ? [...definition.channels, "mcp"] : definition.channels;
  }
  /** Whether `context` is an unrestricted or BP57 specialist administrator's own Workspace Agent in conversation. */
  async function isOwnAdminAgent(context: ExecutionContext): Promise<boolean> {
    if (administratorsOwnAgent(context)) return true;
    if (!isInOwnConversation(context) || !adminPrivileges?.myStanding) return false;
    const standing = await adminPrivileges.myStanding(context);
    return standing.hasAnyAdminAccess;
  }
  const opened = async (context: ExecutionContext) => await isOwnAdminAgent(context) || (await options.administrationOverMcp?.(context.workspace) ?? false);
  const offFor = async (context: ExecutionContext) => await options.modulesOff?.(context.workspace) ?? nothingOff;
  const suitesFor = async (context: ExecutionContext) => options.enabledFeatureSuites ? await options.enabledFeatureSuites(context.workspace) : undefined;

  return {
    async recheckTask(caller, reach) {
      const entry = entries.get(reach.capability);
      if (!entry) throw new WorkspaceError("not_enabled", "The task's capability is no longer installed.");
      const context: GrantContext = { ...caller, channel: reach.channel, [itemCeiling]: reach.items };
      // A rule that asks only since the task was made cannot be confirmed here: the input is not at hand.
      const checked = await checkCaller(entry.capability, entry.definition, context, {}, reach.confirmedInput, undefined, undefined, undefined, true);
      const { asks, context: checkedContext } = checked;
      if (asks) throw new WorkspaceError("forbidden", asks.because, { detail: asks.decision === "forbidden" ? { resolution: "forbidden_by_policy", rule: asks.rule.key, level: asks.rule.level } : { resolution: checkedContext.actor.kind === "service" ? "ask_admin" : "approve_yourself" } });
      await checkAccess(checkedContext, entry.definition, reach.uses);
      if (checkedContext.delegation?.rules?.blockedSensitivityLabels?.length && fileLabels?.fileLabels) {
        const blocked = checkedContext.delegation.rules.blockedSensitivityLabels;
        for (const fileId of candidateFileIds(entry.definition, {}, reach.targets, reach.uses)) {
          const matched = await blockedLabelsOnFile(checkedContext.workspace, fileId, blocked);
          if (matched.length) {
            throw new WorkspaceError("forbidden", `This file carries a sensitivity label (${matched.join(", ")}) blocked for this outside app or agent.`, {
              detail: { resolution: "ask_admin", reason: "blocked_sensitivity_label", labels: matched },
            });
          }
        }
      }
      if (checkedContext.delegation && checkedContext.actor.kind !== "service") {
        // Old tasks and newly introduced conditions have no recorded choice. Require the act in that case.
        // A capability that chooses its acts by the resource's state (`acts`) is held to the ones it chose when admitted.
        const chosen = Boolean(entry.capability.acts && reach.acts);
        const current = chosen ? [] : entry.definition.acts?.filter(act => isStoredGrantResourceKind(act.resource) && (actConditionKey(act) === undefined || reach.conditions?.[actConditionKey(act)!] !== false)) ?? [];
        const acts = [...current, ...(reach.acts ?? []).filter(old => !current.some(act => old.act === act.act && old.resource === act.resource))];
        if (acts.length && reach.operation && checkedContext.taskId) await grants?.bindTask(checkedContext.delegation.grant, reach.operation.key, checkedContext[receiptRoot]?.id ?? checkedContext.taskId);
        await checkItems(grants, resources?.covers, checkedContext, acts, reach.targets, now, false, reach.operation?.key);
      }
    },
    registerGrantStore(store) {
      if (grants) throw new Error("Two modules provide agent grant items.");
      grants = store;
    },
    registerAgentDelegations(rules) {
      if (appointments) throw new Error("Two modules keep agents' appointments.");
      appointments = rules;
    },
    registerAgentResources(provider) {
      if (resources) throw new Error("Two modules resolve agent resources.");
      resources = provider;
    },
    registerAgentPolicy(provider) {
      if (policy !== defaultAgentPolicy) throw new Error("Two modules provide the agent policy.");
      policy = provider;
    },
    registerAdminPrivileges(service) {
      if (adminPrivileges) throw new Error("Two services provide central admin privilege evaluation.");
      adminPrivileges = service;
    },
    registerFileLabels(port) {
      fileLabels = port;
    },
    async agentDecision(context, definition) {
      const ruling = await policy.decide(context, definition);
      if (ruling.decision === "forbidden") await audit(definition.id, context, "forbidden", { operation: { rule: auditedRule(ruling) }, operationId: operationIdOf(context) });
      return ruling;
    },
    register(capabilities) {
      const found: string[] = [];
      const compiled: [Capability, CapabilityDefinition, ValidateFunction, ValidateFunction][] = [];
      const ids = new Set<string>();
      for (const capability of capabilities) {
        const { definition } = capability;
        const mine = problems(definition);
        if (ids.has(definition.id)) mine.push(`${definition.id}: registered twice`);
        ids.add(definition.id);
        const shown = withCallback(definition);
        try {
          compiled.push([capability, shown, ajv.compile(shown.input), ajv.compile(definition.output)]);
        } catch (error) {
          mine.push(`${definition.id}: its schema is not valid: ${error instanceof Error ? error.message : String(error)}`);
        }
        found.push(...mine);
      }
      if (found.length) throw new CapabilityRuleError(`Capabilities that break the rules of the catalog:\n  ${found.join("\n  ")}`);
      for (const [capability, definition, input, output] of compiled) entries.set(definition.id, { capability, definition, input, output });
    },

    definitions: () => [...entries.values()].map(({ definition }) => definition),

    async catalog(context, ids) {
      if (context.delegation?.audienceRefused) return [];
      const clientRules = context.delegation?.rules;
      // Narrow the candidates before running any availability providers. The same visibility rules apply to both reads.
      const candidates = ids ? [...new Set(ids)].flatMap(id => entries.get(id) ?? []) : [...entries.values()];
      const allowed = candidates.filter(({ definition }) => definition.requires.scopes.every((scope) => context.scopes.includes(scope))
        && (!context.setup || setupSessionCapabilities.includes(definition.id))
        && (!clientRules?.readOnly || (definition.kind === "query" && definition.effect === "none"))
        && (!clientRules?.allowedToolsets?.length || matchesAllowedToolsets(definition, clientRules.allowedToolsets)));
      const [off, suitesEnabled, administration] = await Promise.all([offFor(context), suitesFor(context), opened(context)]);
      const visible = suitesEnabled
        ? allowed.filter(({ definition }) =>
          disabledSuiteForCapability(definition.id, suitesEnabled, definition.suite) === undefined)
        : allowed;
      return Promise.all(visible.map(async ({ capability, definition }) => {
        const channels = channelsFor(definition, administration);
        const { leftOut } = definition;
        // A channel the caller is served on has no reason to be left out: administration opened to apps is on MCP.
        const reasons = leftOut && Object.fromEntries(Object.entries(leftOut).filter(([channel]) => !channels.includes(channel as Channel)));
        return { ...definition, channels, ...(reasons ? { leftOut: reasons } : {}), availability: await availabilityOf(capability, off, suitesEnabled, context) };
      }));
    },

    async authorizeResult(id, input, context, output) {
      const { capability, definition, given, context: caller } = await admitted(id, input, context);
      if (definition.oneTimeResult || !capability.authorizeResult) throw new WorkspaceError("unsupported", "This command cannot serve a saved result.", { hint: "Use its authorized read operation to retrieve the resource." });
      await capability.authorizeResult(given as Record<string, unknown>, caller, output);
    },

    async check(id, input, context) {
      try {
        const { capability, given, context: checked } = await admitted(id, input, context, undefined, true);
        return { findings: await capability.check?.(given as Record<string, unknown>, checked) ?? [] };
      } catch (error) {
        if (error instanceof WorkspaceError) return { refusal: error.toBody(), findings: [] };
        throw error;
      }
    },

    async admitRead(id, input, caller: GrantContext, mode) {
      if (!agentCall(caller) || entries.get(id)?.definition.kind !== "query") return false;
      const call = callOf(caller), { actor, delegation } = caller;
      const key = JSON.stringify([caller.workspace, actor.kind, actor.id, actor.agent?.id, actor.agent?.onItsOwn, delegation?.client,
        delegation?.grant, delegation?.task, caller.taskId, caller.channel, fingerprintOf(id, input)]);
      const reads = call && (sourceReads.get(call) ?? new Map<string, Promise<ReadReceipt | undefined>>());
      if (call && reads) sourceReads.set(call, reads);
      const previous = reads?.get(key);
      async function admit(): Promise<ReadReceipt | undefined> {
        const receipt = await previous;
        // Only this exact source query can reuse its operation. Subsequent checks still see current policy, resource
        // permissions and grant changes, with the same grant items that admitted the first read.
        const context = receipt ? { ...caller, [admittedReach]: receipt.reach, [itemCeiling]: receipt.items ?? caller[itemCeiling] } : caller;
        const recording: Recording = { operation: {}, operationId: operationIdOf(context) };
        try {
          // Discovery must not open a request for each candidate. An existing approval is claimed once before release.
          const { context: checked, grantCheck, confirmation } = await admitted(id, input, context, recording, true);
          if (confirmation && confirmation.id !== receipt?.confirmation) {
            if (receipt || confirmation.usedAt !== undefined) return;
            if (!mode && !await options.requests?.used(confirmation.id)) return;
          }
          if (!receipt && !mode) {
            await grantCheck(true);
            await audit(id, context, "done", recording, false, true);
          }
          const reach = checked[admittedReach];
          if (reach) return { reach, items: recording.grantItems, confirmation: confirmation?.id };
        } catch (error) {
          if (!(error instanceof WorkspaceError) || !["not_found", "forbidden", "unauthenticated", "not_enabled", "not_configured"].includes(error.code)) throw error;
        }
      }
      const result = admit();
      if (!mode) reads?.set(key, result);
      return Boolean(await result);
    },

    async grantAllows(caller: GrantContext, resource, act) {
      if (!caller.delegation || caller.actor.kind === "service") return true;
      // The targets bound to the call's own acts say nothing of this one.
      const acts = [{ act, resource: resource.type }];
      try {
        const context = await narrowMentionTask({ ...caller, [boundTargets]: undefined }, acts, [resource], []);
        const blocked = context.delegation?.rules?.blockedSensitivityLabels;
        if (blocked?.length && (resource.type === "drive.file" || resource.type === "drive.folder")
          && (await blockedLabelsOnFile(context.workspace, resource.id, blocked)).length) return false;
        await checkItems(grants, resources?.covers, context, acts, [resource], now, false);
        return true;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "forbidden") return false;
        throw error;
      }
    },

    async ask(id, input, context) {
      const recording: Recording = { operation: {}, operationId: operationIdOf(context) };
      try {
        const { confirmation, askAgain } = await admitted(id, input, context, recording);
        // One whose act ran already holds for that act alone: the same act asked about again is a new request.
        if (confirmation?.usedAt !== undefined) throw await askAgain!();
        return confirmation ? refOf(confirmation) : undefined;
      } catch (error) {
        noteRefusal(error, context, recording);
        await audit(id, context, error instanceof WorkspaceError ? error.code : "internal", recording);
        const asked = error instanceof WorkspaceError ? (error.toBody().detail as { request?: RequestRef } | undefined)?.request : undefined;
        if (asked?.state === "waiting") return asked;
        throw error;
      }
    },

    async claim(id, input, context) {
      const recording: Recording = { operation: {}, operationId: operationIdOf(context) };
      try {
        const { confirmation, askAgain } = await admitted(id, input, context, recording);
        if (!confirmation) return {};
        // One whose act ran already holds for that act alone; of two claims at once, one marks it and runs.
        if (confirmation.usedAt !== undefined || !await options.requests?.used(confirmation.id)) throw await askAgain!();
        return { confirmedBy: confirmation.id };
      } catch (error) {
        noteRefusal(error, context, recording);
        await audit(id, context, error instanceof WorkspaceError ? error.code : "internal", recording);
        throw error;
      }
    },

    async planned(id, input, context) {
      // A plan is a set of administration acts of an administrator's own agent in a conversation with them (13.1).
      if (!await isOwnAdminAgent(context)) throw new WorkspaceError("forbidden", "Only an administrator's own agent, in a conversation with them, asks for a plan.");
      if (!entries.get(id)?.definition.administrative) throw new WorkspaceError("invalid_input", `${id} is not administration: a plan holds administration acts alone, and anything else is asked about on its own.`);
      const { definition, planned } = await admitted(id, input, context, undefined, true, false, true);
      return { definition, act: planned!, fingerprint: fingerprintOfAct(planned!) };
    },

    async admitRoute(id, input, context) {
      const recording: Recording = { operation: {}, operationId: operationIdOf(context) };
      try {
        const { grantCheck, confirmation, askAgain } = await admitted(id, input, context, recording, false, true);
        // A confirmation holds for one act (AGP-031), and a route keeps no receipt to answer a repeat from: once it
        // was used, the same call on the route is a new act and asks again.
        if (confirmation?.usedAt !== undefined) throw await askAgain!();
        // The confirmation is claimed before anything is done: of two calls under one approval, the one that marks it
        // goes on and the other is asked again (AGP-031).
        if (confirmation && !await options.requests?.used(confirmation.id)) throw await askAgain!();
        // A single use is spent by the call it lets through, here as in `execute`.
        await grantCheck(true);
      } catch (error) {
        noteRefusal(error, context, recording);
        await audit(id, context, error instanceof WorkspaceError ? error.code : "internal", recording);
        throw error;
      }
      await audit(id, context, "done", recording, false, true);
    },

    async execute(id, input, context, signal) {
      const recording: Recording = { operation: {}, operationId: operationIdOf(context) };
      let output: unknown;
      try {
        output = await run(id, input, context, recording, signal);
      } catch (error) {
        noteRefusal(error, context, recording);
        // For a caller whose record comes first, a refusal that cannot be recorded is answered as unavailable too.
        await audit(id, context, error instanceof WorkspaceError ? error.code : "internal", recording, error instanceof Unrecorded && error.changed);
        throw error;
      }
      // The result is handed over only after its record: where the record must be written and is not, nothing is.
      await audit(id, context, "done", recording);
      return output;
    },
  };

  /**
   * The way out a refusal names, and the request it made, are what a person's activity says of a step that was
   * refused or waits (AGP-034, AGP-042).
   */
  function noteRefusal(error: unknown, context: ExecutionContext, recording: Recording) {
    if (!(error instanceof WorkspaceError) || !agentCall(context)) return;
    const detail = error.toBody().detail;
    const told = detail && typeof detail === "object" ? detail : undefined;
    const asked = told?.request;
    const request = typeof asked === "string" ? asked : asked && typeof asked === "object" && !Array.isArray(asked) && typeof asked.id === "string" ? asked.id : undefined;
    if (typeof told?.resolution === "string" || request) {
      recording.operation.refusal = { ...(typeof told?.resolution === "string" && { resolution: told.resolution }), ...(request && { request }) };
    }
  }

  /**
   * `changed`: a change this call caused was already made, whatever the outcome recorded here. `always`: recorded
   * also when it only read, as a program's call on a route is, which hands its result over outside `execute`.
   */
  async function audit(id: string, context: ExecutionContext, outcome: ExecutionRecord["outcome"], recording: Recording, changed = false, always = false) {
    options.onExecuted?.({ requestId: context.requestId, capability: id, workspace: context.workspace, actor: context.actor, channel: context.channel, outcome });
    const definition = entries.get(id)?.definition;
    if (!options.audit || (!always && outcome === "done" && !context.delegation?.task && definition?.kind !== "command" && !definition?.audited)) return;
    const taskId = context.delegation?.task ?? context.taskId;
    const { operation, operationId, grantItems } = recording;
    const attribution = auditActorAttribution(context);
    const actedBy = operation.actedBy ?? (context.actor.kind === "system" && attribution.actedBy !== "agent" ? undefined : attribution.actedBy);
    const agentKind = operation.agentKind ?? attribution.agentKind;
    const onBehalfOfUserId = operation.onBehalfOfUserId ?? attribution.onBehalfOfUserId;
    const externalService = operation.externalService;
    const written = options.audit.add({
      id: randomUUID(), workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel, capability: id, outcome,
      requestId: context.requestId, ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(taskId && { taskId }),
      // A call that belongs to no chain is a task of its own. One its caller keyed is named by its operation, so that
      // a retry of it, which arrives as another request, is the same task and not a second one.
      task: context.idempotencyKey && !context.delegation?.task && !context.correlationId ? operationId : activityTaskOf(context), operationId,
      ...(context.delegation ? { delegation: context.delegation } : {}), ...(grantItems?.length && { grantItems }),
      ...(actedBy ? { actedBy } : {}),
      ...(agentKind ? { agentKind } : {}),
      ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
      ...(externalService ? { externalService } : {}),
      ...(Object.keys(operation).length && { operation }),
    });
    // A person's own call is answered whether or not its record could be kept, as before.
    if (!recordedFirst(context)) return void await written.catch(() => undefined);
    try {
      await written;
    } catch {
      throw new Unrecorded(changed || (outcome === "done" && definition?.kind === "command"));
    }
  }

  async function narrowMentionTask(context: GrantContext, acts: readonly CapabilityAct[], targets: readonly ResourceRef[], uses: readonly ResourceUse[]): Promise<GrantContext> {
    if (context.delegation?.task) {
      const task = await options.mentionTask?.(context.workspace, context.delegation.task);
      if (!task || task.id !== context.delegation.task || task.workspace !== context.workspace || task.author !== context.actor.id
        || task.connector !== context.delegation.client || (task.state !== "queued" && task.state !== "running" && !(task.state === "waiting_for_input" && task.waitReason === "input"))
        || !targets.length || context[boundTargets]?.some(binding => !binding.ids.length) || acts.some(act => !targets.some(target => target.type === act.resource))
        || acts.some(act => task.reach.acts ? !task.reach.acts.some(allowed => allowed.act === act.act && allowed.resource === act.resource)
          : !uses.some(use => use.resource.type === act.resource))
        || !targets.every(target => task.reach.targets.some(allowed => sameResource(allowed, target)))
        || !uses.every(use => task.reach.uses.some(allowed => allowed.action === use.action && sameResource(allowed.resource, use.resource)))) {
        throw new WorkspaceError("forbidden", "The call is outside this task's recorded reach.", { detail: { resolution: "approve_yourself" } });
      }
      const previous = context[itemCeiling];
      context = { ...context, [itemCeiling]: previous ? task.reach.items.filter(id => previous.includes(id)) : task.reach.items };
    }
    return context;
  }

  async function checkCaller(capability: Capability, definition: CapabilityDefinition, context: GrantContext,
    operation: NonNullable<AuditRecord["operation"]>, confirmedInput?: string, trusting?: (trusted: Trusted) => void,
    appointment?: DelegationAnswer, input?: unknown, recheckingTask = false): Promise<{ asks: AgentDecision | undefined; context: GrantContext }> {
    const { id } = definition;
    /** The rule whose asking waits for the act to be known: a confirmation, or an exception to a rule that forbids. */
    let asks: AgentDecision | undefined;
    if (agentCall(context)) {
      const decided = await policy.decide(context, definition);
      // A service account has no person who could be asked: a rule nobody set does not ask it, and what it may do
      // was given to it on each resource. A rule that a level did set asks those who answer for it.
      let ruling: AgentDecision = decided.decision === "ask" && decided.rule.level === "default" && context.actor.kind === "service" ? { ...decided, decision: "allowed" } : decided;
      // An appointment in force lets its agent do, in the run its place started, what a rule would ask about first
      // (AGH-001). It answers nothing else: what its module asks about whatever the rules say is still asked below.
      if (appointment?.ruling === "free" && ruling.decision === "ask") ruling = { ...ruling, decision: "allowed" };
      // What its module asks its person about whatever the rules say, and an administrator's own agent's
      // administration act, are asked first unless a rule forbids them (section 13.1).
      const forced = (context as GrantContext)[forcedAsk];
      const ownAdminAgent = await isOwnAdminAgent(context);
      // Under an appointment it is the appointment's asking, by its rule, of whom the role says (the lead's reading, 2026-12-04).
      if (ruling.decision !== "forbidden" && forced) ruling = { decision: "ask", rule: appointment?.delegation && appointment.ruling !== "never" ? { ...APPOINTMENT_RULE } : forced.rule ?? ruling.rule, because: forced.because };
      else if (ruling.decision !== "forbidden" && capability.alwaysRequireConfirmation) {
        ruling = { decision: "ask", rule: { ...ADMINISTRATION_RULE }, because: "This remediation action requires explicit human confirmation or an approved plan before executing." };
      } else if (ruling.decision === "allowed" && definition.administrative && definition.effect !== "none" && ownAdminAgent) {
        ruling = { decision: "ask", rule: { ...ADMINISTRATION_RULE }, because: "Your agent asks you before each administration act, or once for a whole plan of them." };
      }
      // Every agent's act, a person's own agent's too, is asked about by a request: it is made once the act is known,
      // after every other check, and decided by the person on the request's page.
      const own = !context.delegation && context.actor.kind !== "service";
      if (appointment?.delegation) operation.appointment = appointment.delegation.id;
      // A rule that forbids still forbids an appointed agent (decision 0042), and nobody is asked to except it there.
      if (appointment && ruling.decision === "forbidden") {
        operation.rule = auditedRule(ruling);
        throw new WorkspaceError("forbidden", ruling.because, { detail: { resolution: "forbidden_by_policy", rule: ruling.rule.key, level: ruling.rule.level } });
      }
      if (appointment?.ruling === "never") {
        operation.rule = { ...(appointment.policy ?? APPOINTMENT_RULE), decision: "forbidden" };
        throw refusedByAppointment(appointment);
      }
      // What the appointment says is asked about first is asked of whom its role says, whatever the agent's own rules allow.
      if (appointment?.ruling === "ask" && !forced) {
        ruling = { decision: "ask", rule: { ...(appointment.policy ?? APPOINTMENT_RULE) },
          because: appointment.asks === "managers" ? "The agent asks a manager of the space before it does this there." : "The agent asks whoever appointed it before it does this there." };
      }
      if (ruling.decision === "forbidden") {
        operation.rule = auditedRule(ruling);
        // A rule that may be excepted asks the administrator it names (AGP-011, check 1). Nobody excepts themselves:
        // only a request's approval, which a task carries, lets the act through.
        const reach = (context as GrantContext)[admittedReach];
        const carried = confirmedInput !== undefined && context.taskId !== undefined && reach?.confirmedInput === confirmedInput && reach.exceptedRule === ruling.rule.key;
        const excepted = ruling.exception !== undefined && !own && !(context as GrantContext)[inPerson] && options.requests !== undefined;
        if (!carried && !excepted) throw new WorkspaceError("forbidden", ruling.because, { detail: { resolution: "forbidden_by_policy", rule: ruling.rule.key, level: ruling.rule.level } });
        if (!carried) asks = ruling;
      }
      // A terminal its person trusts (a device sign-in, requirements-agent-permissions.md section 11, item 23): until
      // then "ask first" is the person's own asking for the calls made with that sign-in's tokens. The record says it
      // ran so once the call goes on (`trusted` in run). A rule that forbids still forbids, above; nothing else is
      // skipped. A task's credential (a mention's) and a service account are never trusted.
      const trustedUntil = context.delegation?.trustedUntil;
      // A terminal's trust is its person's word on their own app's calls, never on what an appointment asks or a
      // capability that strictly requires human confirmation per invocation (BP63 Part O.4).
      const effectiveConfirmedInput = capability.alwaysRequireConfirmation && (context as GrantContext)[inPerson] ? undefined : confirmedInput;
      if (ruling.decision === "ask" && !effectiveConfirmedInput && !own && !appointment && !capability.alwaysRequireConfirmation && context.actor.kind !== "service" && !context.delegation?.task && trustedUntil !== undefined && trustedUntil > now()) {
        trusting?.({ rule: ruling.rule.key, level: ruling.rule.level, until: trustedUntil });
      } else if (ruling.decision === "ask" && !effectiveConfirmedInput) {
        operation.rule = auditedRule(ruling);
        if (!options.requests) throw new WorkspaceError("forbidden", ruling.because, { detail: { resolution: context.actor.kind === "service" ? "ask_admin" : "approve_yourself" } });
        asks = ruling;
      }
    }
    // V.8 outside-agent client rules enforced uniformly across HTTP, MCP, CLI, and tasks.
    if (context.delegation?.audienceRefused) {
      throw new WorkspaceError("forbidden", "Your organization restricts this outside app or agent to specific people, groups, or departments.", { detail: { resolution: "ask_admin", reason: "client_audience_restricted" } });
    }
    const clientRules = context.delegation?.rules;
    if (clientRules?.readOnly && (definition.kind !== "query" || definition.effect !== "none")) {
      throw new WorkspaceError("forbidden", "Your organization restricts this outside app or agent to read-only access.", { detail: { resolution: "ask_admin", reason: "client_read_only" } });
    }
    if (clientRules?.allowedToolsets?.length && !matchesAllowedToolsets(definition, clientRules.allowedToolsets)) {
      throw new WorkspaceError("forbidden", `Your organization restricts this outside app or agent to these toolsets: ${clientRules.allowedToolsets.join(", ")}.`, { detail: { resolution: "ask_admin", reason: "client_toolset_restricted", allowedToolsets: clientRules.allowedToolsets } });
    }
    const missing = definition.requires.scopes.filter((scope) => !context.scopes.includes(scope));
    if (missing.length) throw new WorkspaceError("forbidden", `${id} needs permission to ${missing.join(" and ")}.`, { detail: { scopes: missing, resolution: context.actor.kind === "service" || definition.administrative || missing.includes("admin") ? "ask_admin" : "approve_yourself" }, hint: "Reconnect with the permissions required by this action." });
    const [off, suitesEnabled] = await Promise.all([offFor(context), suitesFor(context)]);
    const availability = await availabilityOf(capability, off, suitesEnabled, context);
    if (availability.state !== "ready") throw new WorkspaceError(known(availability.state), availability.reason ?? `${id} cannot run now.`);
    await options.gate?.(id, definition, context);
    let effective = context;
    if (definition.administrative && adminPrivileges) {
      const decision = await adminPrivileges.evaluate(effective, definition, input, { recheckingTask });
      if (decision.mode === "denied") {
        const explained = capability.explainAdminRefusal && input && typeof input === "object"
          ? await capability.explainAdminRefusal(input as Record<string, unknown>, effective)
          : undefined;
        throw new WorkspaceError("forbidden", explained ?? decision.reason, { detail: { resolution: "ask_admin" } });
      }
      if (decision.mode === "organization" || decision.mode === "department") {
        effective = withAdminPrivilege(effective, decision);
        if (decision.assignmentId) {
          operation.adminPrivilege = {
            roleId: decision.roleId,
            roleName: decision.roleName,
            privilegeId: decision.privilegeId,
            scope: decision.mode,
            assignmentId: decision.assignmentId,
            ...(decision.mode === "department" && decision.matchedTarget ? {
              departmentId: decision.matchedTarget.departmentId,
              includeDescendants: decision.matchedTarget.includeDescendants,
            } : {}),
          };
        }
      }
    }
    await capability.authorizeCaller?.(effective);
    return { asks, context: effective };
  }

  async function checkAccess(context: ExecutionContext, definition: CapabilityDefinition, uses: ResourceUse[], asking = false) {
    if (definition.acts && agentCall(context) && uses.length && !options.authorize) {
      throw new WorkspaceError("forbidden", "This capability requires an access decision for the named resource.", { detail: { resolution: "ask_resource_owner" } });
    }
    try {
      await options.authorize?.(context, definition, uses);
    } catch (error) {
      if (agentCall(context) && error instanceof WorkspaceError && error.code === "forbidden" && !error.toBody().detail) {
        // Where the resource's module answers requests for access, whoever may grant it is asked (AGP-033, AGP-034).
        const request = asking ? await options.requests?.access(context, definition, uses) : undefined;
        if (request) throw refusalWith(request, "ask_resource_owner", error.message);
        throw new WorkspaceError("forbidden", error.message, { ...error.toBody(), detail: { resolution: "ask_resource_owner" } });
      }
      throw error;
    }
  }

  /** Steps 2 to 6 of the pipeline: what a call must pass before its implementation may run, or be checked. */
  async function admitted(id: string, input: unknown, caller: ExecutionContext, recording: Recording = { operation: {}, operationId: "" }, checking = false, fromRoute = false, planning = false) {
    const { operation } = recording;
    const entry = entries.get(id);
    if (!entry) throw new WorkspaceError("not_found", `There is no capability ${id}.`);
    const { capability, definition, input: validInput } = entry;
    // A set-up session makes the administrator and nothing else, on every channel (FR1).
    if (caller.setup && !setupSessionCapabilities.includes(id)) {
      throw new WorkspaceError("forbidden", "The set-up's session makes the administrator and does nothing else until they can sign in.", { hint: "Make the administrator with identity.setup.administrator and add their password or passkey, then sign in." });
    }
    // Each call is its own, also one a capability makes in turn with its caller's context.
    caller = Object.assign({ ...stripAdminPrivilege(withinTask(caller)) }, { [callKey]: {} });
    // What a queued task was admitted with, before this call's own reach takes its place below.
    const carried = (caller as GrantContext)[admittedReach];
    // A step of a task that repeats the call the task was queued for is that call's act, also when it is refused
    // before its grant is looked at.
    const queuedFor = (caller as GrantContext)[admittedReach]?.operation;
    if (caller.taskId && queuedFor?.fingerprint === fingerprintOf(id, input ?? {})) recording.operationId = operationIdOf(caller, queuedFor);
    if (agentCall(caller) && input && typeof input === "object" && !Array.isArray(input)) {
      // What an agent's call was, by the acts declared for it now: the record outlives a later change of the
      // declaration, and says it of a call refused before anything else was looked at too.
      const asked = selectCapabilityActs(definition.acts, input as Record<string, unknown>);
      if (asked.length) operation.acts = asked.map(({ act, resource }) => ({ act, resource }));
      const reaches = [...new Set(asked.flatMap((act) => act.reaches ?? []))];
      if (reaches.length) operation.reaches = reaches;
    }
    let context: GrantContext = caller.localization || !options.localize ? caller : { ...caller, localization: await options.localize(subjectOf(caller)) };
    // A preview is asked only of a capability that promises to change nothing when asked for one.
    if (context.preview && !definition.preview) throw new WorkspaceError("unsupported", `${id} cannot show what it would do without doing it.`);
    if (context.channel !== "page" && !channelsFor(definition, definition.administrative ? await opened(context) : false).includes(context.channel as Channel)) {
      throw new WorkspaceError("unsupported", `${id} is not offered over ${context.channel}.`);
    }
    // What its module verified to be its person's own asking is not asked back (section 13.1).
    if (!context[inPerson] && capability.askedByItsPerson && agentCall(context) && input && typeof input === "object"
      && await Promise.resolve(capability.askedByItsPerson(input as Record<string, unknown>, context)).catch(() => false)) {
      context = askedInPerson(context, fingerprintOf(id, input)) as GrantContext;
    }
    const shown = context[approval] && context[approval] === fingerprintOf(id, input) ? context[approval] : undefined;
    // Only a task carries an answer: that of the request approved before the task was made, kept in its admitted
    // reach. A person's own agent has no other proof than an app has (#480), save their asking in person.
    const answered = context[inPerson] === true || (context.taskId !== undefined && context[admittedReach]?.confirmedInput === shown);
    let confirmedInput = shown && answered ? shown : undefined;
    let trusted: Trusted | undefined;
    // What an appointment says of an agent's call of an act a role is offered (AX1), or any non-read call under a
    // marked or resumed appointment so an attending agent can never vote or accept commitments outside its role (AGH-192).
    const resumed = context[forcedAsk]?.request;
    const candidate = input ?? {};
    const markedWrite = (appointmentMark(context) !== undefined || resumed !== undefined) && definition.effect !== "none";
    const role = agentCall(context) && appointments && (appointments.offers(id) || markedWrite) && candidate && typeof candidate === "object" && !Array.isArray(candidate) && (fromRoute || validInput(candidate))
      ? { rules: appointments, input: candidate as Record<string, unknown> } : undefined;
    const appointment = role ? await role.rules.rule(context, definition, role.input, resumed ? { request: resumed } : undefined) : undefined;
    // A mark nobody reads would let an appointment's run pass as any other: it is refused where no keeper answers.
    if (!appointments && appointmentMark(context) !== undefined) throw refusedByAppointment({ ruling: "never", because: "unappointed" });
    const callerCheck = await checkCaller(capability, definition, context, operation, confirmedInput, (value) => { trusted = value; }, appointment, candidate);
    let asks = callerCheck.asks;
    context = callerCheck.context;
    // The request an appointment's asking makes is kept apart from the agent's own and goes to whom the role says.
    // An act the appointment asks about, or one its module asks about whatever the rules say, in the appointment's run.
    const appointed = appointment?.delegation && (appointment.ruling === "ask" || (appointment.ruling === "free" && context[forcedAsk])) && asks?.decision === "ask"
      ? { rules: role!.rules, input: role!.input, delegation: appointment.delegation, deciders: decidersOf({ ...appointment, asks: appointment.asks ?? (appointment.delegation.role === "spaceAgent" ? "managers" : "appointer") }) } : undefined;
    let given = input ?? {};
    // A route checks its own request; of the capability's input it gives what names the resources.
    if (!fromRoute && !validInput(given)) throw new WorkspaceError("invalid_input", described(validInput.errors));
    // The address to tell when a task ends is the pipeline's, not the capability's.
    let callback: string | undefined;
    if (definition.execution === "task" && typeof (given as { callback?: unknown }).callback === "string") {
      ({ callback, ...given } = given as { callback: string });
      if (!context.preview && (context.taskId || !options.defer)) throw new WorkspaceError("unsupported", "A callback is given when the task is asked for, and this server runs no tasks.");
    }
    const values = given as Record<string, unknown>;
    const declared = selectCapabilityActs(definition.acts, values);
    // A capability may narrow the declared acts by the resource's state; it never adds one the catalog does not show.
    const selected = capability.acts ? (await capability.acts(values, context)).filter(act => declared.includes(act)) : declared;
    if (capability.acts && agentCall(context)) {
      // The record says the act the call is, as the capability narrowed it, not every act it could have been.
      const reaches = [...new Set(selected.flatMap((act) => act.reaches ?? []))];
      if (selected.length) operation.acts = selected.map(({ act, resource }) => ({ act, resource }));
      else delete operation.acts;
      if (reaches.length) operation.reaches = reaches;
      else delete operation.reaches;
    }
    const acts = selected.filter(act => isStoredGrantResourceKind(act.resource));
    const resolved = await capability.resources?.(values, context) ?? [];
    const uses = [...(Array.isArray(resolved) ? resolved : resolved.uses)];
    const targets = Array.isArray(resolved) ? uses.map(use => use.resource) : [...resolved.targets];
    if (agentCall(context)) {
      for (const kind of new Set(acts.map(act => act.resource))) {
        if (targets.some(target => target.type === kind)) continue;
        const binding = resources?.targets(definition, kind, values, context);
        if (binding) {
          targets.push(...binding.targets);
          uses.push(...binding.uses);
        }
      }
    }
    if (agentCall(context) && acts.some(act => act.target !== undefined)) {
      const verified = targets.slice();
      const bindings = capabilityActTargets(acts, values).map(({ act, resource, id }) => {
        const resolvedIds = verified.filter(target => target.type === resource).map(target => target.id);
        if (resolvedIds.length || !id) return { act, resource, ids: resolvedIds };
        if (!targets.some(target => target.type === resource && target.id === id)) targets.push({ workspace: context.workspace, type: resource, id });
        return { act, resource, ids: [id] };
      });
      context = { ...context, [boundTargets]: bindings };
    } else if (context[boundTargets]) {
      context = { ...context, [boundTargets]: undefined };
    }
    if (agentCall(context) && !operation.resource) {
      // What it acts on, for the person's activity: the target of its first act, or the one thing it points at.
      const first = selected.map((act) => targets.find((target) => target.type === act.resource)).find(Boolean) ?? (targets.length === 1 ? targets[0] : undefined);
      if (first) operation.resource = first;
    }
    checkServiceTaskTargets(id, given, acts, targets, uses);
    const pinned = (context as GrantContext)[forcedAsk]?.request;
    if (pinned && !asks) throw new WorkspaceError("forbidden", "This call requires the original confirmation.");
    await checkAccess(context, definition, uses, !checking && !context.preview && !pinned);
    if (context.delegation?.rules?.blockedSensitivityLabels?.length && fileLabels?.fileLabels) {
      const blocked = context.delegation.rules.blockedSensitivityLabels;
      for (const fileId of candidateFileIds(definition, values, targets, uses)) {
        const matched = await blockedLabelsOnFile(context.workspace, fileId, blocked);
        if (matched.length) {
          throw new WorkspaceError("forbidden", `This file carries a sensitivity label (${matched.join(", ")}) blocked for this outside app or agent.`, {
            detail: { resolution: "ask_admin", reason: "blocked_sensitivity_label", labels: matched },
          });
        }
      }
    }
    context = await narrowMentionTask(context, acts, targets, uses);
    if (acts.length && context.actor.kind === "agent" && !context.delegation) throw missingGrant(acts[0].act);
    const delegated = context.delegation && context.actor.kind !== "service";
    let grantOperation: TaskReach["operation"];
    if ((delegated || context.actor.kind === "service") && acts.length) {
      const fingerprint = fingerprintOf(id, given);
      const previous = context[admittedReach]?.operation;
      if ((context.taskId || checking) && previous?.fingerprint === fingerprint && (!context.idempotencyKey || context.idempotencyKey === previous.idempotencyKey)) {
        grantOperation = previous;
      } else {
        grantOperation = { key: randomUUID(), fingerprint, idempotencyKey: context.idempotencyKey };
      }
      recording.operationId = operationIdOf(context, grantOperation);
    }
    context = { ...context, operationId: recording.operationId };
    if (delegated && grants && acts.length && !context[itemCeiling]) {
      context = { ...context, [itemCeiling]: (await currentItems(grants, context, now())).map(item => item.id) };
    }
    const checkAudience = resources?.audience;
    const grantCheck = async (consume: boolean) => {
      if (!delegated) return;
      const used = await checkItems(grants, resources?.covers, context, acts, targets, now, consume, grantOperation?.key,
        checkAudience && (audience => checkAudience(id, values, context.workspace, audience)));
      if (used.length) recording.grantItems = used;
    };
    await grantCheck(false);
    // Everything else holds: now the one act is asked about, bound to its fingerprint (AGP-031). Approved, it goes
    // on under the confirmation's own key, so that approving twice, a retry and a resumed task run it once.
    let confirmation: RequestRecord | undefined;
    let verifiedConfirmation: VerifiedConfirmation | undefined;
    let askAgain: ((resolved?: ConfirmedAct) => Promise<WorkspaceError>) | undefined;
    let foreseen: ConfirmedAct | undefined;
    let unresolved: unknown;
    let resolvedOnce = false;
    // The key the caller gave, before a plan's or a confirmation's own takes its place.
    const callerKey = context.idempotencyKey;
    // What the act will really do, where its input only points at it: a draft's recipients, a conversation's members.
    const foresee = async () => {
      if (resolvedOnce) return;
      resolvedOnce = true;
      if (capability.confirmation) {
        try { foreseen = await capability.confirmation(values, context); } catch (error) { unresolved = error ?? new Error("unresolved"); }
      }
    };
    // The address told when a task ends receives its outcome: it is part of what is confirmed.
    const called = { capability: id, input: callback ? { ...values, callback } : values, targets: targets.map(({ type, id: target }) => ({ type, id: target })) };
    if (planning) {
      // A plan binds each act as it would run now: what was resolved and its fingerprint (section 13.1).
      await foresee();
      if (unresolved !== undefined) throw unresolved;
      const act: Act = foreseen ? { ...called, resolved: foreseen } : called;
      return { entry, capability, definition, given, callback, context, grantCheck, selected, confirmation, verifiedConfirmation, askAgain, callerKey, trusted, planned: act, answered: undefined };
    }
    // An act the approved plan of an administrator's own agent holds is what its administrator approved: it runs
    // without being asked again, once, under the plan's key for its place. Any other act is asked about on its own,
    // and a plan holds administration alone.
    const plan = (context as GrantContext)[planOf];
    if (!pinned && plan && asks?.decision === "ask" && options.requests && agentCall(context) && definition.administrative && await isOwnAdminAgent(context)) {
      await foresee();
      const step = unresolved === undefined ? await options.requests.planStep(context, plan.request, fingerprintOfAct(foreseen ? { ...called, resolved: foreseen } : called), plan.index) : undefined;
      if (step) {
        asks = undefined;
        delete operation.rule;
        operation.confirmedBy = step.request.id;
        verifiedConfirmation = { requestId: step.request.id, ...(step.request.decidedBy?.id ? { confirmedBy: step.request.decidedBy.id } : {}), kind: "plan" };
        context = { ...context, idempotencyKey: `plan:${step.request.id}:${step.index}` };
      }
    }
    if (asks && options.requests) {
      const requests = options.requests;
      // The caller's key already answered a confirmed act with another input: that is a conflict, as for any key,
      // not a new act to ask about (issue 483).
      // The same key and input after the act ran is answered what it answered, without asking about it again.
      // It is a look, not a claim: a claim released at once would show a repeat that comes meanwhile a key still running.
      if (!pinned && callerKey && options.idempotency && definition.kind === "command" && capability.retainResult !== false && !context.preview) {
        const there = await options.idempotency.get(context.workspace, context.actor.id, receiptKeyOf(context, callerKey), now());
        if (there) {
          const answered = await keptAnswer(there, id, given, capability, context);
          return { entry, capability, definition, given, callback, context, grantCheck, selected, confirmation, verifiedConfirmation, askAgain, callerKey, trusted, planned: undefined, answered };
        }
      }
      await foresee();
      const act = foreseen ? { ...called, resolved: foreseen } : called;
      const confirmationRoute = context.actor.kind !== "service" ? "approve_yourself" : context.flowStep?.organizationReviewRun ? "ask_resource_owner" : "ask_admin";
      const resolution = asks.decision === "forbidden" ? "ask_admin" : confirmationRoute;
      const caller = context;
      const refused = (found: RequestRecord | undefined) => found ? refusalWith(found, found.kind === "exception" ? "ask_admin" : confirmationRoute, found.message ?? asks.because)
        : new WorkspaceError("forbidden", asks.because, { detail: asks.decision === "forbidden" ? { resolution: "forbidden_by_policy", rule: asks.rule.key, level: asks.rule.level } : { resolution } });
      const forced = (caller as GrantContext)[forcedAsk];
      const findApproval = async (concrete: Act, make: boolean, renew = false) => {
        const lookup = { make, ...(unresolved !== undefined && { unresolved: true }) };
        let ruling = asks;
        let policyException: string | undefined;
        if (ruling.decision === "forbidden" && ((forced && caller.actor.kind === "service" && caller.flowStep?.organizationReviewRun) || requests.requiresReviewInput?.(id))) {
          const exception = await requests.confirmation(caller, definition, concrete, ruling, { ...lookup, message: ruling.because });
          if (exception?.state !== "approved") return exception;
          if (renew && exception.usedAt !== undefined) {
            return requests.confirmation(caller, definition, concrete, ruling, { ...lookup, renew, message: ruling.because });
          }
          // A policy exception grants access. The person responsible for the action still decides its contents.
          policyException = exception.id;
          ruling = { decision: "ask", rule: forced?.rule ?? ruling.rule, because: forced?.because ?? "The person responsible must review this action before it runs." };
        }
        const request = await requests.confirmation(caller, definition, concrete, ruling, { ...lookup, renew, policyException,
          ...(appointed && { under: appointed.delegation.id, deciders: appointed.deciders }),
          ...(forced ? { message: forced.because, title: forced.title } : policyException ? { message: ruling.because } : {}) });
        // Each request made under an appointment is bound to it: the approved act runs again from storage, perhaps
        // days later and with no mark, and is the appointment's by this binding alone (AGH-227).
        if (request && appointed) await appointed.rules.bind(appointed.delegation.id, { request: request.id });
        return request;
      };
      const found = await findApproval(act, !pinned && !checking && !caller.preview);
      const stale = () => new WorkspaceError("conflict", "This act no longer matches its original confirmation.", { retryable: false, detail: { resolution: "original_confirmation_changed" } });
      if (pinned && found?.id !== pinned) throw stale();
      // What cannot be resolved now, a draft gone, is refused for its reason, unless its act ran already.
      if (found?.state !== "approved" && unresolved !== undefined) throw unresolved;
      if (found?.state !== "approved") throw refused(found);
      if (appointed) {
        // The appointment is read again by the request's binding before the approved act runs: one that ended while
        // the request waited, or was changed to forbid the act, lets nothing through on an old yes.
        const still = await appointed.rules.rule(caller, definition, appointed.input, { request: found.id });
        if (still?.delegation?.id !== appointed.delegation.id || still.ruling === "never") {
          const refusal = still ?? { ruling: "never" as const, because: "unappointed" as const };
          operation.rule = { ...(refusal.policy ?? APPOINTMENT_RULE), decision: "forbidden" };
          throw refusedByAppointment({ ...refusal, ruling: "never" });
        }
      }
      confirmation = found;
      operation.confirmedBy = found.id;
      verifiedConfirmation = { requestId: found.id, ...(found.decidedBy?.id ? { confirmedBy: found.decidedBy.id } : {}), kind: "confirmation" };
      confirmedInput = fingerprintOf(id, given);
      askAgain = async (again?: ConfirmedAct) => {
        if (pinned) return stale();
        if (!again && unresolved !== undefined) return unresolved instanceof WorkspaceError ? unresolved : new WorkspaceError("conflict", "What this act would do can no longer be told, so it is not done again.");
        return refused(await findApproval(again ? { ...called, resolved: again } : act, true, true));
      };
      context = { ...context, idempotencyKey: `confirmation:${found.id}` };
    }
    if (agentCall(context)) {
      const conditions = Object.fromEntries((definition.acts ?? []).flatMap(act => actConditionKey(act) !== undefined ? [[actConditionKey(act)!, selected.includes(act)]] : []));
      // What was confirmed the act would do, which it is held to when it runs, here or as a queued task's step.
      const confirmedAct = confirmation && foreseen ? digestOfConfirmed(foreseen) : confirmedInput && context.taskId ? carried?.confirmedAct : undefined;
      context = { ...context, [admittedReach]: { capability: id, channel: context.channel, items: context[itemCeiling] ?? [], targets, uses, conditions, acts: acts.map(({ act, resource }) => ({ act, resource })), operation: grantOperation, ...(confirmedInput && { confirmedInput }), ...(confirmedAct && { confirmedAct }),
        // Work queued by a call from a trusted terminal reads that trust again at each step, never a copy of it.
        ...(context.delegation?.trust && { trust: context.delegation.trust }),
        ...(confirmation && asks?.decision === "forbidden" ? { exceptedRule: asks.rule.key } : context[admittedReach]?.exceptedRule && confirmedInput ? { exceptedRule: context[admittedReach].exceptedRule } : {}) } };
    }
    return { entry, capability, definition, given, callback, context, grantCheck, selected, confirmation, verifiedConfirmation, askAgain, callerKey, trusted, planned: undefined as Act | undefined, answered: undefined as { value: unknown } | undefined };
  }

  /**
   * What a key already answered, for the same key with the same input (issue 483): its kept result, read as the caller
   * may read it. Another input under the key is a conflict; one still running, or one whose result was not kept, too.
   */
  async function keptAnswer(kept: IdempotencyEntry, id: string, given: unknown, capability: Capability, context: ExecutionContext): Promise<{ value: unknown }> {
    if (kept.capability !== id || kept.fingerprint !== fingerprintOf(id, given)) throw new WorkspaceError("conflict", "That idempotency key was used for another call. Use a new key for a new call.", { hint: "Retry the original input with this key. Use a new idempotency key for a different call.", retryable: false });
    if (kept.state === "pending") throw new WorkspaceError("conflict", "A call with that idempotency key is still running. Ask again when it has ended.");
    if (!kept.output) throw new WorkspaceError("conflict", "This operation completed. Read the resource to see its result.", { detail: { completed: true, retained: false }, retryable: false });
    const { value } = kept.output as { value: unknown };
    await capability.authorizeResult?.(given as Record<string, unknown>, context, value);
    return { value };
  }

  async function run(id: string, input: unknown, caller: ExecutionContext, recording: Recording, signal?: AbortSignal): Promise<unknown> {
    const { operation } = recording;
    const admission = await admitted(id, input, caller, recording);
    if (admission.answered) return admission.answered.value;
    const { entry, capability, definition, given, callback, grantCheck, selected, confirmation, askAgain } = admission;
    // Asking first was answered by a trusted terminal: the record says so once the call goes on, not before.
    const goesOn = () => { if (admission.trusted) operation.trusted = admission.trusted; };
    // A capability may add identifiers to its own record: what it made, whom it reached (`noteAudit`).
    const context = withAuditNotes(admission.context, operation);
    const pointedAt = operation.resource;
    const { output: validOutput } = entry;
    // A confirmation holds for one act (AGP-031). Once that ran, a repeat is answered from what it left, its receipt
    // or its task, for as long as a key keeps its answer; after that the same call is a new act, and asks again.
    const spent = !context.preview && confirmation?.usedAt !== undefined;
    if (spent && confirmation!.usedAt! + IDEMPOTENCY_TTL <= now()) throw await askAgain!();
    // An approved act is claimed before it is done, never after: of two calls under one approval at once, the one that
    // marks it runs and the other is asked again, so that the act happens once (AGP-031). An act that fails once
    // claimed is asked about again, as one that ran is.
    const claim = async () => {
      if (!confirmation || spent || context.preview) return;
      if (!await options.requests?.used(confirmation.id)) throw await askAgain!();
    };
    // Long work answers with its task; the task's own call, which carries its id, does the work.
    if (definition.execution === "task" && !context.taskId && !context.preview && options.defer) {
      await claim();
      goesOn();
      const handle = await options.defer(id, given, context, callback ? { callback } : {});
      const queued = handle && typeof handle === "object" ? (handle as { task?: unknown }).task : undefined;
      if (typeof queued === "string") operation.queued = queued;
      return handle;
    }
    // A preview changes nothing, so there is nothing for a key to keep from being done twice.
    const keyed = capability.retainResult !== false && options.idempotency && context.idempotencyKey && definition.kind === "command" && !context.preview ? options.idempotency : undefined;
    // Older receipts have no grant provenance.
    const receiptKey = keyed ? receiptKeyOf(context, context.idempotencyKey!) : "";
    // A confirmed act runs under its confirmation's key; the key its caller gave keeps a receipt of it as well, so that
    // the same key with another input is refused as a conflict rather than asked about as a new act (issue 483).
    const callerReceipt = keyed && confirmation && admission.callerKey ? receiptKeyOf(context, admission.callerKey) : undefined;
    const needsResultCheck = context.channel === "mcp" || Boolean(context.delegation);
    let resumed: { output: unknown } | undefined;
    if (keyed) {
      const at = now();
      if (await keyed.active(context.workspace, context.actor.id, context.idempotencyKey!, at)) throw new WorkspaceError("conflict", "This key has an older receipt whose app grant cannot be identified.", { hint: "Read back the outcome before starting another change.", retryable: false });
      const fingerprint = fingerprintOf(id, given);
      const kept = await keyed.claim({ workspace: context.workspace, actor: context.actor.id, key: receiptKey, capability: id, fingerprint, createdAt: at, expiresAt: at + IDEMPOTENCY_TTL });
      // Nothing is left of the act the confirmation was used for: this would be a second one.
      if (!kept && spent) {
        await keyed.release(context.workspace, context.actor.id, receiptKey);
        throw await askAgain!();
      }
      if (kept && (kept.capability !== id || kept.fingerprint !== fingerprint)) throw new WorkspaceError("conflict", "That idempotency key was used for another call. Use a new key for a new call.", { hint: "Retry the original input with this key. Use a new idempotency key for a different call.", retryable: false });
      if (kept?.state === "pending") {
        if (!definition.oneTimeResult && (!needsResultCheck || capability.authorizeResult)) resumed = await capability.resumePending?.(given as Record<string, unknown>, context);
        if (!resumed) throw new WorkspaceError("conflict", "A call with that idempotency key is still running. Ask again when it has ended.");
        await capability.authorizeResult?.(given as Record<string, unknown>, context, resumed.output);
      }
      if (kept && definition.oneTimeResult) throw new WorkspaceError("conflict", "This operation completed and its one-time result was not retained.", { hint: "Check the resource before explicitly requesting a replacement credential.", retryable: false });
      if (!kept && callerReceipt) {
        const mine = await keyed.claim({ workspace: context.workspace, actor: context.actor.id, key: callerReceipt, capability: id, fingerprint, createdAt: at, expiresAt: at + IDEMPOTENCY_TTL });
        if (mine) {
          // The caller's key answered while this was asked about: that answer, not a second act (issue 483).
          await keyed.release(context.workspace, context.actor.id, receiptKey);
          return (await keptAnswer(mine, id, given, capability, context)).value;
        }
      }
      if (kept && !resumed) {
        if (!kept.output || (needsResultCheck && !capability.authorizeResult && !confirmation)) {
          throw new WorkspaceError("conflict", "This operation completed. Read the resource to see its result.", { detail: { completed: true, retained: false }, retryable: false });
        }
        const { value } = kept.output as { value: unknown };
        await capability.authorizeResult?.(given as Record<string, unknown>, context, value);
        return value;
      }
    }
    if (!keyed && spent) throw await askAgain!();
    goesOn();
    let output: unknown;
    // An act that would do otherwise than was confirmed asks again; a queued task's step, whose request was used when
    // it was queued, is refused for it instead.
    const changed = async (now: ConfirmedAct) => confirmation ? await askAgain!(now) : new WorkspaceError("forbidden", "What this act would do changed since it was confirmed. Make the call again to be asked about it as it is now.", {
      detail: { resolution: context.actor.kind === "service" ? "ask_admin" : "approve_yourself" }, retryable: false,
    });
    try {
      if (!resumed) await claim();
      // Just before the act: what it would do now must be what was confirmed (AGP-031). A recipient added to the
      // draft since, or a member to the conversation, asks again.
      const bound = (context as GrantContext)[admittedReach]?.confirmedAct;
      let held: ConfirmedAct | undefined;
      if (bound && capability.confirmation && !resumed && !context.preview) {
        const now = await capability.confirmation(given as Record<string, unknown>, context);
        if (digestOfConfirmed(now) !== bound) throw await changed(now);
        held = now;
      }
      if (!resumed && !context.preview) await grantCheck(true);
      // The capability is handed what was confirmed, which equals what it resolves to now, so that it acts on that and
      // not on what it reads again later (issue #479); a call it makes in turn is not handed this one's.
      const baseActing = withoutConfirmed(context, operation);
      const acting = held || admission.verifiedConfirmation
        ? withAuditNotes(Object.assign({ ...baseActing }, {
            ...(held ? { [confirmedActKey]: held } : {}),
            ...(admission.verifiedConfirmation ? { [verifiedConfirmationKey]: admission.verifiedConfirmation } : {}),
          }), operation)
        : baseActing;
      const invoke = () => capability.run(given as Record<string, unknown>, acting, signal);
      output = resumed ? resumed.output : await (context.delegation?.task ? taskPrincipal.run(acting, invoke) : invoke());
      if (context.delegation?.rules?.blockedSensitivityLabels?.length) {
        output = await filterBlockedLabelOutput(context.workspace, definition, output, context.delegation.rules.blockedSensitivityLabels);
      }
    } catch (caught) {
      const error = caught instanceof ConfirmedActChanged ? await changed(caught.act) : caught;
      await keyed?.release(context.workspace, context.actor.id, receiptKey);
      if (callerReceipt) await keyed?.release(context.workspace, context.actor.id, callerReceipt);
      if (error instanceof WorkspaceError) {
        if (error.code === "forbidden" && definition.administrative && !administers(context.role) && !context.scopes.includes("admin") && !error.toBody().detail) {
          throw new WorkspaceError("forbidden", error.message, { ...error.toBody(), detail: { resolution: "ask_admin" } });
        }
        throw error;
      }
      // The catalog's rules refuse what would break it: a folder into itself, a save over someone else's.
      if (error instanceof CatalogError) throw new WorkspaceError("conflict", error.message);
      throw new WorkspaceError("internal", error instanceof Error ? error.message : String(error));
    }
    if (keyed) {
      // Every successful effect completes its receipt. Images, one-time values and results without a
      // delegated read check leave a completion-only receipt and can never re-run the command.
      // A confirmed act keeps its answer too (issue 483): a repeat under its key and input is admitted again as the
      // first call was, policy, access and the grant's items, and finds the same approval, which binds this input;
      // what it is answered is what its person approved being done.
      const retain = !(output instanceof Picture) && !definition.oneTimeResult && (!needsResultCheck || capability.authorizeResult || Boolean(confirmation));
      const kept = retain ? { value: output === undefined ? null : JSON.parse(JSON.stringify(output)) } : null;
      await keyed.complete(context.workspace, context.actor.id, receiptKey, kept);
      if (callerReceipt) await keyed.complete(context.workspace, context.actor.id, callerReceipt, kept);
    }
    if (agentCall(context) && !context.preview && !(output instanceof Picture)) {
      // What the act made is named by its result alone: the record keeps the id, so that it can be opened and undone.
      const act = reversibleAct(selected) ?? selected[0];
      const acted = act && operation.resource === pointedAt ? actedResource(act, given, output, context.workspace) : undefined;
      if (acted) operation.resource = acted;
    }
    // What a caller receives is the output as JSON, so that is what is checked: a field left undefined is absent.
    if (options.checkOutputs && !(output instanceof Picture) && !validOutput(output === undefined ? output : JSON.parse(JSON.stringify(output)))) {
      throw new WorkspaceError("internal", `${id} answered with something its output schema does not allow: ${described(validOutput.errors)}`);
    }
    return output;
  }
}
