import { CAPABILITY_ID, type CapabilityDefinition, type CatalogEntry, type JsonSchema } from "@open-workspace/core/capability";
import { agentFaceSchema, type AgentFace } from "@open-workspace/core/agent-face";
import type { NodeUpgradeNotice } from "./data-sync.ts";
import { errorCodes, WorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { dstPolicySchema, instantSchema, localDateTimeSchema, timeZoneSchema, type DstPolicy, type Instant, type LocalDateTime, type TimeZoneId } from "@open-workspace/core/localization";
import type { ResourceRef } from "@open-workspace/core/resource";
import { taskStates, type TaskHandle, type TaskState } from "@open-workspace/core/task";
import type { FlowDuration, FlowStepAwait } from "./durable.ts";

export const flowDslVersion = "1.0.0";

/** An event a flow may start on, as the starter list shows it. */
export interface FlowStarter { type: string; module: string; description: string; resource?: string; data: JsonSchema }
export interface FlowRevisionEntry { revision: number; savedAt: number; by?: { id: string; name: string }; active: boolean; verified: boolean }
export interface AdminFlow {
  id: string; name: string; owner: { id: string; name: string }; enabled: boolean; enabledBy?: { id: string; name: string };
  paused?: { reason: string; at: number; by?: string }; starter?: string; functions: string[]; steps: number;
  lastRuns: { id: string; state: FlowRunState; at: number }[];
}

/** A business calendar at one of its versions, as the calendar module keeps them: what a schedule refers to instead of holding the days itself (GLB-009). */
export interface FlowCalendarRef { id: string; version: number }

/**
 * How a flow's `schedule.cron` is read (G4; GLB-030 to GLB-032), kept in the document at `document.metadata.schedule`:
 * the DSL's own `schedule` holds the rule and takes nothing else. Each field left out has a default that is fixed
 * when the flow is turned on and shown with it, so that a schedule never depends on who looks at it or from where.
 */
export interface FlowScheduleSettings {
  /** The zone the cron expression's times are in. Left out: the time zone of whoever turns the flow on, as it is then. */
  timeZone?: TimeZoneId;
  /** What to do on a day when a time is skipped or comes twice. Left out: skip a skipped time, run at the earlier of two. `reject` is no choice here: nobody is there to ask. */
  dst?: DstPolicy;
  /** Run only on working days of this business calendar, at this version. A later version changes nothing until the flow names it. */
  calendar?: FlowCalendarRef;
  /** What becomes of an occurrence whose time passed while nothing could run it, once a later one is due: `cancel` (the default) records it as not run, `keep` runs it late. */
  expired?: "cancel" | "keep";
}

/** What a schedule that is on runs by: its settings as they were fixed, and its next planned occurrence (GLB-032). */
export interface FlowSchedule {
  /** The cron expression, for a schedule of times of the day. Absent for one that repeats by a length of time (F3). */
  cron?: string;
  /** For `schedule.every` (F3): the length of time between two runs, as ISO 8601. Days are natural days in `timeZone`. */
  every?: string;
  /** For `schedule.after` (F3): how long after a run ends the next one starts, as ISO 8601. */
  after?: string;
  timeZone: TimeZoneId;
  dst: DstPolicy;
  calendar?: FlowCalendarRef;
  expired: "cancel" | "keep";
  /** The settings the document left out, which took their defaults when the flow was turned on. */
  defaults: ("timeZone" | "dst" | "expired")[];
  /** The revision of the flow whose rule this is. */
  revision: number;
  /** The release of the time zone database the next occurrence's instant was worked out with (GLB-034). */
  tzdb: string;
  /** The next planned occurrence: the local time that names it, and the instant that is under the rules in force. Absent when the rule names no further time. */
  next?: { occurrence: LocalDateTime; at: Instant };
}

/** One occurrence of a schedule as it is planned, or why it will not run. */
export interface FlowScheduleOccurrence {
  /** The local time the rule names: the occurrence's identity, by which it runs at most once. */
  occurrence: LocalDateTime;
  /** When it runs. Absent when it does not. */
  at?: Instant;
  /** `exact`, or what decided: the policy for a skipped or repeated time, or a day the business calendar does not work. */
  applied: "exact" | "skip" | "shiftForward" | "earlier" | "later" | "nonWorkingDay";
  /** The wall clock at `at`, when a skipped time was moved forward. */
  shownAs?: LocalDateTime;
}

export const FLOW_SCHEDULE_METADATA = "schedule";
/** Match the person who enabled the active revision before persisting an event in a run. */
export const FLOW_PERSONAL_EVENT_METADATA = "onlyRunnerEvents";

/** The Open Workflow DSL subset F1 authors. The server verifies imported documents against the pinned schema. */
export interface FlowDocument {
  document: {
    dsl: typeof flowDslVersion;
    namespace: string;
    name: string;
    version: string;
    title?: string;
    summary?: string;
    tags?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  };
  /** What a manual flow asks for when it is run: the DSL's input schema, a JSON Schema of an object. */
  input?: { schema?: { format?: "json"; document?: JsonSchema } };
  /** Omit for a manual flow. A cron expression is read by `document.metadata.schedule` (`FlowScheduleSettings`). */
  schedule?: { cron: string; on?: never } | {
    cron?: never;
    on: { one: { with: { type: string } & Record<string, unknown> } };
  } | { every: FlowDuration; cron?: never; on?: never } | { after: FlowDuration; cron?: never; on?: never }
    // The events an agent starter watches (WA4): any of them makes its owner's agent look.
    | { cron?: never; on: { one?: never; any: { with: { type: string } & Record<string, unknown> }[] } };
  do: FlowTasks;
}

/** Each map has exactly one entry. Its name is the target of any `then` directive in the sequence. */
export type FlowTasks = Record<string, FlowTask>[];
export type FlowTask = { if?: string; then?: string; export?: { as: string | Record<string, unknown> }; metadata?: Record<string, unknown>; timeout?: { after: FlowDuration } } & (
  | { call: string; with?: Record<string, unknown> }
  | { switch: Record<string, { when?: string; then: string }>[] }
  | { for: { in: string; each?: string; at?: string }; while?: string; do: FlowTasks }
  | { do: FlowTasks }
  | { set: Record<string, unknown> }
  | { raise: { error: { type: string; status: number; title?: string; detail?: string; instance?: string } } }
  // Durable runs (F3): a wait for a time, a wait for one event, and a failure path.
  | { wait: FlowDuration }
  | { listen: { to: { one: { with: { type: string } & Record<string, unknown> } } } }
  | { try: FlowTasks; catch: { errors?: { with?: Record<string, unknown> }; as?: string; when?: string; exceptWhen?: string; do?: FlowTasks } }
);

export interface FlowFunction extends Pick<CatalogEntry, "id" | "version" | "description" | "input" | "output" | "effect" | "preview" | "availability"> {
  /** The versioned function name used by a task's `call`. */
  name: string;
}

export const flowFunctionName = (capability: Pick<CapabilityDefinition, "id" | "version">) => `${capability.id}:${capability.version}@default`;

export interface FlowView {
  id: string;
  name: string;
  owner: { id: string; name: string };
  createdAt: number;
  enabled: boolean;
  definition: FlowDocument;
  /** Drive's saved content revision, independent of the exported document's semantic version. */
  draftRevision: number;
  activeRevision?: number;
  /** Who turned the active revision on: whom its runs run as (AG-08). */
  enabledBy?: { id: string; name: string };
  /** Turned off by the workspace rather than by a person, with the reason: it kept failing, or an administrator paused it. */
  paused?: { reason: string; at: number; by?: string };
  /** Its live runs have failed since this time without one that succeeded; the owner was told once (FLW-032). */
  failing?: { since: number; runs: number; error?: FlowRunError };
  /** Whether the caller may change it; one shared to read is copied, not changed (FLW-040). */
  canEdit?: boolean;
  /** Reached because it was shared with the caller, rather than made by them. */
  shared?: boolean;
  lastRun?: { id: string; state: FlowRunState; at: number };
  /** For a flow on a schedule that is on: what it runs by and when it runs next. */
  schedule?: FlowSchedule;
  /**
   * An organization's flow (F3): it runs as this service account of the organization, which an administrator chose
   * when turning it on. `enabledBy` names the account; `by` is the administrator, recorded apart.
   */
  service?: { id: string; name: string; face?: AgentFace; by: { id: string; name: string }; at: number; taskOwner?: string; taskOwnerVersion: number };
  /** Present when this caller may propose a delivery using the active, governed report template. */
  reportDelivery?: { senders: string[]; reviewer?: { id: string; name: string } };
  /** True when any published data node pinned in this flow has a newer immutable version available (BP52). */
  newerVersionAvailable?: boolean;
  /** Details of published data nodes in this flow that have newer versions available (BP52). */
  nodeUpgrades?: NodeUpgradeNotice[];
}

export interface FlowDraftUpdate { id: string; expectedRevision: number; definition: FlowDocument }
export interface FlowRevision { id: string; revision: number }

export interface FlowFinding {
  severity: "error" | "warning";
  code: string;
  message: string;
  fix: string;
  /** Display name for a localized skill check, only when visible to the caller. */
  skillName?: string;
  /** JSON Pointer to the task or field in the definition. */
  pointer?: string;
}

export interface FlowVerification extends FlowRevision { findings: FlowFinding[] }
export interface FlowExportView {
  id: string;
  name: string;
  revision: number;
  format: "yaml" | "json";
  mediaType: "application/yaml" | "application/json";
  content: string;
  definition: FlowDocument;
}
export interface FlowImportResult {
  flow: FlowView;
  findings: FlowFinding[];
}

export type FlowRunInput =
  | { id: string; mode: "live"; input?: unknown; manualRevision?: number; reportProposal?: { service: string; revision: number } }
  | {
    id: string;
    mode: "test";
    revision: number;
    input?: unknown;
    /** JSON Pointers to tasks the caller confirms may act for real in this revision. */
    confirmedTasks?: string[];
  };

export interface FlowRunHandle extends TaskHandle { run: string }
export type FlowRunState = TaskState | "suppressed";
export interface FlowRunError extends ErrorBody { detail?: string; hint?: string }

export interface FlowRunSummary {
  id: string;
  flow: string;
  /** The flow's name when the run was listed, for a list across flows. */
  name?: string;
  /** Whom it ran as. */
  actor?: { id: string; name: string };
  revision: number;
  mode: FlowRunInput["mode"];
  state: FlowRunState;
  at: number;
  event?: string;
  task?: string;
  reason?: string;
  error?: FlowRunError;
}

export interface FlowRunStep {
  pointer: string;
  /** The task's name. */
  name?: string;
  /** For a step inside loops: the index of each loop around it, outermost first. */
  iteration?: number[];
  state: TaskState | "skipped";
  attempt: number;
  startedAt?: number;
  durationMs?: number;
  input?: ResourceRef;
  output?: ResourceRef;
  /** What went in and came out, shown only to whom the run ran as: reading a run shows nothing else (FLW-031). */
  inputValue?: unknown;
  outputValue?: unknown;
  /** A test run's step that only showed what it would do (FLW-021). */
  preview?: true;
  /** A test run's step that would act for real and waits for the caller to confirm it, by its pointer (FLW-021). */
  confirm?: true;
  /** For a Check if: the path it took. */
  path?: string;
  /**
   * A step that calls through an outside connection and waits: for an administrator to approve the flow's use of the
   * connection (AGF-015), or for the service to call back before `until` (AGF-014). `reason` says it in words.
   */
  waiting?: FlowStepWait;
  /** A step of a durable run that waits: until a time, for an event or for a person's decision (F3). */
  awaiting?: FlowStepAwait;
  error?: FlowRunError;
}

/** What a step that calls through an outside connection waits for. */
/**
 * What a step that calls through an outside connection waits for: an administrator's approval, the service to call back,
 * or, since X8, its person to sign in to the service again.
 */
export interface FlowStepWait { for: "approval" | "callback" | "signIn" | "breaker"; connection: string; reason: string; until?: number; approval?: string }

export interface FlowRunView extends FlowRunSummary {
  steps: FlowRunStep[];
  /** What a run that is done answered: the output of its last step that was done, shown to whom it ran as alone (F4). */
  answer?: unknown;
}

const shape = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);

const text = { type: "string" };
const id = { type: "string", minLength: 1 };
const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const time = { type: "number" };
const revision = integer;
const byId = shape({ id }, ["id"]);
const atRevision = shape({ id, revision }, ["id", "revision"]);
const list = (items: JsonSchema) => ({ type: "array", items });
const taskState = { enum: [...taskStates] };
const runState = { enum: [...taskStates, "suppressed"] };
const runMode = { enum: ["live", "test"] };
const pointer = { type: "string", pattern: "^(/([^~/]|~[01])*)*$" };

/** The transport checks the envelope. The server reports DSL and F1 validation findings at their task paths. */
export const flowDocumentSchema = {
  type: "object",
  properties: {
    document: {
      type: "object", required: ["dsl", "namespace", "name", "version"],
      properties: { dsl: { const: flowDslVersion }, namespace: text, name: text, version: text },
    },
    do: { type: "array" },
    schedule: { type: "object" },
  },
  required: ["document", "do"],
} as const;

const calendarRef = shape({ id, version: { type: "integer", minimum: 1 } }, ["id", "version"]);
const expiredPolicy = { enum: ["cancel", "keep"], description: "What becomes of an occurrence whose time passed unrun once a later one is due: cancel records it as not run, keep runs it late." };
const flowSchedule = shape({
  cron: { ...text, description: "The five fields of cron, read on the wall clock of timeZone. Absent for a schedule that repeats by a length of time." },
  every: { ...text, description: "For a flow that runs every so often: the length of time between runs, as ISO 8601; days are natural days in timeZone." },
  after: { ...text, description: "For a flow that starts again some time after its last run ended: that time, as ISO 8601." },
  timeZone: timeZoneSchema, dst: dstPolicySchema, calendar: calendarRef, expired: expiredPolicy,
  defaults: { ...list({ enum: ["timeZone", "dst", "expired"] }), description: "The settings the flow left out, which took their defaults when it was turned on." },
  revision, tzdb: { ...text, description: "The release of the IANA time zone database the next occurrence was worked out with." },
  next: shape({ occurrence: localDateTimeSchema, at: instantSchema }, ["occurrence", "at"]),
}, ["timeZone", "dst", "expired", "defaults", "revision", "tzdb"]);
const scheduleOccurrence = shape({
  occurrence: localDateTimeSchema, at: instantSchema, applied: { enum: ["exact", "skip", "shiftForward", "earlier", "later", "nonWorkingDay"] }, shownAs: localDateTimeSchema,
}, ["occurrence", "applied"]);

const person = shape({ id, name: text }, ["id", "name"]);
const errorShape = shape({ code: { enum: [...errorCodes] }, message: text, detail: text, hint: text }, ["code", "message"]);
const flowView = shape({
  id, name: text, owner: person, createdAt: time, enabled: { type: "boolean" },
  definition: flowDocumentSchema, draftRevision: revision, activeRevision: revision,
  enabledBy: person,
  paused: shape({ reason: text, at: time, by: text }, ["reason", "at"]),
  failing: shape({ since: time, runs: integer, error: errorShape }, ["since", "runs"]),
  canEdit: { type: "boolean" }, shared: { type: "boolean" },
  lastRun: shape({ id, state: { enum: [...taskStates, "suppressed"] }, at: time }, ["id", "state", "at"]),
  schedule: flowSchedule,
  service: shape({ id, name: text, face: agentFaceSchema, by: person, at: time, taskOwner: id, taskOwnerVersion: integer }, ["id", "name", "by", "at", "taskOwnerVersion"]),
  reportDelivery: shape({ senders: { type: "array", items: text }, reviewer: person }, ["senders"]),
  newerVersionAvailable: { type: "boolean" },
  nodeUpgrades: list(shape({ stepName: text, pointer, nodeId: id, nodeName: text, pinnedVersion: integer, latestVersion: integer }, ["stepName", "pointer", "nodeId", "nodeName", "pinnedVersion", "latestVersion"])),
}, ["id", "name", "owner", "createdAt", "enabled", "definition", "draftRevision"]);

const finding = shape({
  severity: { enum: ["error", "warning"] }, code: id, message: text, fix: text, pointer, skillName: text,
}, ["severity", "code", "message", "fix"]);

const flowFunction = shape({
  name: id, id: { type: "string", pattern: CAPABILITY_ID.source }, version: { ...integer, minimum: 1 }, description: text,
  input: { type: "object" }, output: { type: "object" }, effect: { enum: ["none", "write", "external", "destructive"] },
  preview: { const: true },
  availability: shape({
    state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] }, reason: text,
  }, ["state"]),
}, ["name", "id", "version", "description", "input", "output", "effect", "availability"]);

const error = errorShape;
const resource = shape({
  workspace: id, type: id, id, source: shape({ connection: id, id }, ["connection", "id"]),
}, ["workspace", "type", "id"]);
const runStep = shape({
  pointer, name: text, iteration: list(integer), state: { enum: [...taskStates, "skipped"] }, attempt: integer, startedAt: time,
  durationMs: { type: "number", minimum: 0 }, input: resource, output: resource,
  inputValue: { description: "What went in, for whom the run ran as." }, outputValue: { description: "What came out, for whom the run ran as." },
  preview: { const: true }, confirm: { const: true }, path: text, error,
  waiting: shape({ for: { enum: ["approval", "callback", "signIn", "breaker"] }, connection: id, reason: text, until: time, approval: id }, ["for", "connection", "reason"]),
  awaiting: shape({
    for: { enum: ["time", "event", "decision", "request"] }, reason: text, until: time, event: text, decision: id, approvers: list(shape({ id, name: text }, ["id"])),
    request: id, link: text,
  }, ["for", "reason"]),
}, ["pointer", "state", "attempt"]);
const summaryFields = { id, flow: id, name: text, actor: person, revision, mode: runMode, state: runState, at: time, event: id, task: id, reason: text, error };
const summaryRequired = ["id", "flow", "revision", "mode", "state", "at"];
const runSummary = shape(summaryFields, summaryRequired);
const runHandle = shape({ run: id, task: id, state: taskState, position: integer }, ["run", "task", "state"]);

const starterEntry = shape({
  type: id, module: id, description: text, resource: text, data: { type: "object", description: "The JSON Schema of the event's data." },
}, ["type", "module", "description", "data"]);
const revisionEntry = shape({
  revision, savedAt: time, by: person, active: { type: "boolean" }, verified: { type: "boolean" },
}, ["revision", "savedAt", "active", "verified"]);
const adminFlow = shape({
  id, name: text, owner: person, enabled: { type: "boolean" }, enabledBy: person,
  paused: shape({ reason: text, at: time, by: text }, ["reason", "at"]),
  starter: text, functions: list(text), steps: integer,
  lastRuns: list(shape({ id, state: runState, at: time }, ["id", "state", "at"])),
}, ["id", "name", "owner", "enabled", "functions", "steps", "lastRuns"]);

const legacyStarter = shape({
  event: { ...text, description: "The type of event that sets the flow off, such as files.file.created. workspace.module.list names each module's events." },
  where: {
    type: "object", description: 'Only events whose data has these values, such as {"kind": "sheet"}.',
    additionalProperties: { type: ["string", "number", "boolean", "null"] },
  },
}, ["event"]);
const legacyStep = shape({
  capability: { ...text, description: "The id of a capability offered to automation, such as office.document.create." },
  input: { type: "object", description: "Its input. {{event.data.name}}, {{event.subject}} and the like are filled from the event." },
}, ["capability", "input"]);

const legacyFlow = {
  type: "object", required: ["id", "name", "owner", "starter", "steps", "enabled", "createdAt"],
  properties: {
    id: text, name: text, enabled: { type: "boolean" }, createdAt: time,
    owner: { type: "object", properties: { id: text, name: text } },
    starter: { type: "object", properties: { event: text, where: { type: "object" } } },
    steps: list({ type: "object", properties: { capability: text, input: { type: "object" } } }),
  },
};
const legacyRun = {
  type: "object", required: ["id", "flow", "event", "at", "state"],
  properties: {
    id: text, flow: text, event: text, at: time, task: text,
    state: { ...text, description: "How it went: suppressed, or the state of its task (queued, running, waiting, retrying, done, failed, cancelled)." },
    reason: { ...text, description: "Why a run was suppressed: loop, its own chain set it off; limit, the flow ran as often as it may this minute." },
    error: { type: "object", properties: { code: text, message: text } },
    output: {},
  },
};
const limit = { type: "integer", minimum: 1, maximum: 200 };

/** W7 contracts used by the existing server until the document operations are implemented. */
export const legacyFlowOperations = {
  create: { input: shape({ name: text, starter: legacyStarter, step: legacyStep }, ["name", "starter", "step"]), output: legacyFlow },
  list: { input: { type: "object", additionalProperties: false, properties: {} }, output: list(legacyFlow) },
  update: { input: shape({ id: text, enabled: { type: "boolean" } }, ["id", "enabled"]), output: legacyFlow },
  delete: {
    input: shape({ id: text }, ["id"]),
    output: { type: "object", required: ["deleted"], properties: { deleted: text } },
  },
  listRuns: { input: { type: "object", additionalProperties: false, properties: { flow: text, limit } }, output: list(legacyRun) },
} as const satisfies Record<string, Pick<CapabilityDefinition, "input" | "output">>;

const documentFormat = { const: "document" };
export interface FlowCallFilter { capability: string; field: string; values: string[] }
const flowCallFilter = shape({ capability: id, field: id, values: { type: "array", minItems: 1, maxItems: 200, items: text } }, ["capability", "field", "values"]);

/** Shared operation ids and wire schemas. The Flows server will register the handlers. */
const taskOwner = { type: ["string", "null"], minLength: 1, description: "Active member appointed to decide this organization task. Null routes it to current organization administrators." };

export const flowOperations = {
  create: {
    id: "automation.flow.create",
    description: "Saves an inactive draft from a definition, named by name or by its title. To create and turn on a single-step flow, give name, starter and step together.",
    input: shape({ ...legacyFlowOperations.create.input.properties, definition: flowDocumentSchema }, []),
    output: { anyOf: [legacyFlow, flowView] },
  },
  list: {
    id: "automation.flow.list",
    input: {
      type: "object", additionalProperties: false,
      properties: { format: documentFormat, starter: { enum: ["manual", "event", "schedule", "incoming_webhook"], description: "Only flows a person runs (manual), flows an event starts, flows on a schedule, or flows started by an incoming HTTP webhook." },
        activeAsCaller: { type: "boolean", description: "Only enabled flows that run as the caller. Return and filter their active definitions, even with a newer draft." },
        uses: { ...flowCallFilter, description: "Flows whose draft or active version calls the capability with one of these field values. Includes expressions that select a value at runtime." } },
      dependencies: { starter: ["format"], uses: ["format"], activeAsCaller: ["format"] },
    },
    output: { anyOf: [list(legacyFlow), list(flowView)] },
  },
  get: { id: "automation.flow.get", input: shape({ id, revision }, ["id"]), output: flowView },
  listRevisions: { id: "automation.flow.revision.list", input: byId, output: list(revisionEntry) },
  update: {
    id: "automation.flow.update",
    description: "Give id, definition and expectedRevision to save a draft. Give only id and enabled to switch a single-step flow on or off.",
    input: shape({ ...legacyFlowOperations.update.input.properties, definition: flowDocumentSchema, expectedRevision: revision }, ["id"]),
    output: { anyOf: [legacyFlow, flowView] },
  },
  delete: { id: "automation.flow.delete", ...legacyFlowOperations.delete },
  verify: {
    id: "automation.flow.verify", input: atRevision,
    output: shape({ id, revision, findings: list(finding) }, ["id", "revision", "findings"]),
  },
  turnOn: {
    id: "automation.flow.turnon",
    input: shape({ id, revision, taskOwner, serviceAccount: { ...id, description: "For an organization's flow: the id of the service account of the organization it runs as. Only the organization's administrators may give one." } }, ["id", "revision"]),
    output: flowView,
  },
  taskOwnerSet: {
    id: "automation.flow.taskowner.set",
    input: shape({ id, serviceAccount: id, taskOwner, expectedVersion: { type: "integer", minimum: 0 } }, ["id", "serviceAccount", "taskOwner", "expectedVersion"]),
    output: flowView,
  },
  turnOff: { id: "automation.flow.turnoff", input: byId, output: flowView },
  run: {
    id: "automation.flow.run",
    description: "Queues a run and returns its run and task ids. Use live for the active revision. Test requires a draft revision and accepts confirmedTasks for steps allowed to act for real. Either mode accepts input.",
    input: shape({
      id, mode: runMode, revision, input: { description: "The value passed to the flow as its input." },
      manualRevision: { ...revision, description: "In live mode, require this exact active version of a manual flow running as the caller. Use for a flow linked from a skill." },
      reportProposal: shape({ service: id, revision }, ["service", "revision"]),
      confirmedTasks: { ...list(pointer), uniqueItems: true },
    }, ["id", "mode"]),
    output: runHandle,
  },
  listRuns: {
    id: "automation.run.list",
    input: {
      type: "object", additionalProperties: false,
      properties: { flow: text, limit, format: documentFormat, state: runState, after: time, before: time },
      dependencies: { state: ["format"], after: ["format"], before: ["format"] },
    },
    output: { anyOf: [list(legacyRun), list(runSummary)] },
  },
  getRun: { id: "automation.run.get", input: byId, output: shape({ ...summaryFields, steps: list(runStep), answer: { description: "What a run that is done answered: the output of its last step that was done, shown to whom it ran as alone." } }, [...summaryRequired, "steps"]) },
  resumeRun: { id: "automation.run.resume", input: byId, output: runHandle },
  cancelRun: { id: "automation.run.cancel", input: byId, output: runHandle },
  listFunctions: { id: "automation.function.list", input: shape({}, []), output: list(flowFunction) },
  previewSchedule: {
    id: "automation.schedule.preview",
    description: "Works out when a schedule would run, without saving anything: the next occurrences of a cron expression in a time zone, each with its instant, or with the reason it does not run (a time daylight saving skips, a day the business calendar does not work). Says which settings were left to their defaults.",
    input: shape({
      cron: { ...text, description: "The five fields of cron: minute, hour, day of the month, month, day of the week." },
      timeZone: { ...timeZoneSchema, description: "The IANA zone the times are in. Left out: the caller's own time zone." },
      dst: dstPolicySchema, calendar: calendarRef,
      after: { ...instantSchema, description: "List the occurrences after this instant. Left out: now." },
      count: { type: "integer", minimum: 1, maximum: 50, description: "How many occurrences to list. Default 5." },
    }, ["cron"]),
    output: shape({
      cron: text, timeZone: timeZoneSchema, dst: dstPolicySchema, calendar: calendarRef, defaults: list({ enum: ["timeZone", "dst", "expired"] }),
      tzdb: text, occurrences: list(scheduleOccurrence),
    }, ["cron", "timeZone", "dst", "defaults", "tzdb", "occurrences"]),
  },
  listStarters: { id: "automation.starter.list", input: shape({}, []), output: list(starterEntry) },
  export: {
    id: "automation.flow.export",
    description: "Exports a visible flow's Open Workflow DSL 1.0 document as YAML (default) or JSON at its current draft revision or a named revision, along with its parsed definition.",
    input: shape({
      id,
      revision,
      format: { enum: ["yaml", "json"], description: "Serialization format: yaml (default) or json." },
    }, ["id"]),
    output: shape({
      id, name: text, revision, format: { enum: ["yaml", "json"] }, mediaType: text, content: text, definition: flowDocumentSchema,
    }, ["id", "name", "revision", "format", "mediaType", "content", "definition"]),
  },
  import: {
    id: "automation.flow.import",
    description: "Imports an Open Workflow DSL 1.0 document serialized as YAML or JSON, verifies it against the workspace's schema, capability catalog and limits, and saves it as an inactive draft flow. Refuses documents containing unknown or disallowed calls or tasks, naming every task at fault.",
    input: shape({
      content: { type: "string", minLength: 1, maxLength: 524_288, description: "An Open Workflow DSL 1.0 document serialized as YAML or JSON." },
      format: { enum: ["auto", "yaml", "json"], description: "Input format: auto (default, accepts YAML and JSON), yaml, or json." },
      name: { type: "string", minLength: 1, maxLength: 200, description: "Optional name for the imported flow file; defaults to document.title or document.name." },
    }, ["content"]),
    output: shape({ flow: flowView, findings: list(finding) }, ["flow", "findings"]),
  },
  adminList: { id: "automation.admin.flow.list", input: shape({}, []), output: list(adminFlow) },
  adminPause: { id: "automation.admin.flow.pause", input: shape({ id, reason: text }, ["id"]), output: adminFlow },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output"> & Partial<Pick<CapabilityDefinition, "description">>>;

// Call these checks in the respective handlers after schema validation. MCP tools need a plain object schema at the root.
export function checkFlowCreate({ definition, name, starter, step }: Record<string, unknown>): void {
  // A definition may come with the name its file gets, as a copy of a shared flow does.
  if (definition !== undefined && starter === undefined && step === undefined) return;
  if (definition === undefined && name !== undefined && starter !== undefined && step !== undefined) return;
  throw new WorkspaceError("invalid_input", "Give either a definition, with a name if you like, or name, starter and step together.");
}

export function checkFlowUpdate({ id, definition, expectedRevision, enabled }: Record<string, unknown>): void {
  if (enabled !== undefined && definition === undefined && expectedRevision === undefined) return;
  if (enabled === undefined && id !== "" && definition !== undefined && expectedRevision !== undefined) return;
  throw new WorkspaceError("invalid_input", "Give either id and enabled or a non-empty id, definition and expectedRevision.");
}

export function checkFlowRun({ mode, revision, confirmedTasks, reportProposal, manualRevision }: Record<string, unknown>): void {
  if (manualRevision !== undefined && (mode !== "live" || reportProposal !== undefined))
    throw new WorkspaceError("invalid_input", "A manual revision is only for live runs as the caller.");
  if (mode === "live" && revision === undefined && confirmedTasks === undefined) return;
  if (mode === "test" && revision !== undefined && reportProposal === undefined) return;
  throw new WorkspaceError("invalid_input", "Test mode requires a revision. Revision and confirmedTasks are only valid in test mode.");
}

const flowEvent = (verb: string, description: string): EventDefinition =>
  ({ type: `automation.flow.${verb}`, version: 1, resource: "automation.flow", description, data: atRevision });
const runEvent = (verb: string, description: string): EventDefinition => ({
  type: `automation.run.${verb}`, version: 1, resource: "automation.run", description,
  data: shape({ id, flow: id, revision }, ["id", "flow", "revision"]),
});

export const flowEvents = {
  created: flowEvent("created", "A flow document and its first revision were saved."),
  imported: flowEvent("imported", "An Open Workflow DSL 1.0 document was imported and saved as an inactive draft flow."),
  updated: flowEvent("updated", "A new draft of a flow was saved."),
  enabled: flowEvent("enabled", "A verified revision of a flow was turned on."),
  taskOwnerChanged: {
    type: "automation.flow.taskownerchanged", version: 1, resource: "automation.flow",
    description: "An administrator changed who reviews a service flow's organization tasks.",
    data: shape({ id, version: integer }, ["id", "version"]),
  } satisfies EventDefinition,
  disabled: flowEvent("disabled", "A flow was turned off so its starter stops queuing runs."),
  deleted: {
    type: "automation.flow.deleted", version: 1, resource: "automation.flow",
    description: "A flow was deleted. Its runs are still in the history.", data: byId,
  } satisfies EventDefinition,
  queued: runEvent("queued", "A run of the selected flow revision was queued."),
  started: runEvent("started", "A queued run began executing its flow revision."),
  completed: runEvent("completed", "A run of a flow finished successfully."),
  failed: runEvent("failed", "A flow run ended with a failure recorded in its history."),
  cancelled: runEvent("cancelled", "A run of a flow was cancelled."),
  waiting: {
    type: "automation.run.waiting", version: 1, resource: "automation.run",
    description: "A run stopped at a step that calls through an outside connection: it waits for an administrator's approval, for the service to call back, or for its person to sign in to the service again.",
    data: shape({ id, flow: id, revision, for: { enum: ["approval", "callback", "signIn", "breaker"] }, connection: id }, ["id", "flow", "revision", "for", "connection"]),
  } satisfies EventDefinition,
  failing: {
    type: "automation.flow.failing", version: 1, resource: "automation.flow",
    description: "A flow's live runs began to fail. Told once per failing flow, not once per run, so its owner can fix it (FLW-032).",
    data: shape({ id, revision, owner: id, run: id, code: { enum: [...errorCodes] }, message: text }, ["id", "revision", "owner", "run", "code", "message"]),
  } satisfies EventDefinition,
  rescheduled: {
    type: "automation.flow.rescheduled", version: 1, resource: "automation.flow",
    description: "The rules of a scheduled flow's time zone changed, and its next occurrence was worked out again: the same local time, at another instant (GLB-034).",
    data: shape({
      id, revision, occurrence: localDateTimeSchema, was: instantSchema, now: instantSchema,
      tzdb: shape({ was: { ...text, description: "The release the instant had been worked out with." }, now: { ...text, description: "The release in force." } }, ["was", "now"]),
    }, ["id", "revision", "occurrence", "was", "tzdb"]),
  } satisfies EventDefinition,
  paused: {
    type: "automation.flow.paused", version: 1, resource: "automation.flow",
    description: "A flow was turned off by the workspace, because it kept failing or an administrator paused it, with the reason.",
    data: shape({ id, owner: id, reason: text }, ["id", "owner", "reason"]),
  } satisfies EventDefinition,
  transferred: {
    type: "automation.flow.transferred", version: 1, resource: "automation.flow",
    description: "An administrator handed a leaving member's flow to their successor, who owns it now (ENT-014). `from` and `to` are the previous and the new owner; a flow that ran as the leaver was turned off with it.",
    data: shape({ id, from: id, to: id }, ["id", "from", "to"]),
  } satisfies EventDefinition,
} as const;
