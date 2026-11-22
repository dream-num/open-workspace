import { CAPABILITY_ID, type CapabilityDefinition, type CatalogEntry, type JsonSchema } from "@open-workspace/core/capability";
import { errorCodes, WorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";
import { taskStates, type TaskHandle, type TaskState } from "@open-workspace/core/task";

export const flowDslVersion = "1.0.0";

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
  /** Omit for a manual flow. Cron uses the owner's time zone. */
  schedule?: { cron: string; on?: never } | {
    cron?: never;
    on: { one: { with: { type: string } & Record<string, unknown> } };
  };
  do: FlowTasks;
}

/** Each map has exactly one entry. Its name is the target of any `then` directive in the sequence. */
export type FlowTasks = Record<string, FlowTask>[];
export type FlowTask = { if?: string; then?: string; export?: { as: string | Record<string, unknown> } } & (
  | { call: string; with?: Record<string, unknown> }
  | { switch: Record<string, { when?: string; then: string }>[] }
  | { for: { in: string; each?: string; at?: string }; while?: string; do: FlowTasks }
  | { do: FlowTasks }
  | { set: Record<string, unknown> }
  | { raise: { error: { type: string; status: number; title?: string; detail?: string; instance?: string } } }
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
}

export interface FlowDraftUpdate { id: string; expectedRevision: number; definition: FlowDocument }
export interface FlowRevision { id: string; revision: number }

export interface FlowFinding {
  severity: "error" | "warning";
  code: string;
  message: string;
  fix: string;
  /** JSON Pointer to the task or field in the definition. */
  pointer?: string;
}

export interface FlowVerification extends FlowRevision { findings: FlowFinding[] }

export type FlowRunInput =
  | { id: string; mode: "live"; input?: unknown }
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
  state: TaskState | "skipped";
  attempt: number;
  durationMs?: number;
  input?: ResourceRef;
  output?: ResourceRef;
  error?: FlowRunError;
}

export interface FlowRunView extends FlowRunSummary { steps: FlowRunStep[] }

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

const flowView = shape({
  id, name: text, owner: shape({ id, name: text }, ["id", "name"]), createdAt: time, enabled: { type: "boolean" },
  definition: flowDocumentSchema, draftRevision: revision, activeRevision: revision,
}, ["id", "name", "owner", "createdAt", "enabled", "definition", "draftRevision"]);

const finding = shape({
  severity: { enum: ["error", "warning"] }, code: id, message: text, fix: text, pointer,
}, ["severity", "code", "message", "fix"]);

const flowFunction = shape({
  name: id, id: { type: "string", pattern: CAPABILITY_ID.source }, version: { ...integer, minimum: 1 }, description: text,
  input: { type: "object" }, output: { type: "object" }, effect: { enum: ["none", "write", "external", "destructive"] },
  preview: { const: true },
  availability: shape({
    state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] }, reason: text,
  }, ["state"]),
}, ["name", "id", "version", "description", "input", "output", "effect", "availability"]);

const error = shape({ code: { enum: [...errorCodes] }, message: text, detail: text, hint: text }, ["code", "message"]);
const resource = shape({
  workspace: id, type: id, id, source: shape({ connection: id, id }, ["connection", "id"]),
}, ["workspace", "type", "id"]);
const runStep = shape({
  pointer, state: { enum: [...taskStates, "skipped"] }, attempt: integer,
  durationMs: { type: "number", minimum: 0 }, input: resource, output: resource, error,
}, ["pointer", "state", "attempt"]);
const summaryFields = { id, flow: id, revision, mode: runMode, state: runState, at: time, event: id, task: id, reason: text, error };
const summaryRequired = ["id", "flow", "revision", "mode", "state", "at"];
const runSummary = shape(summaryFields, summaryRequired);
const runHandle = shape({ run: id, task: id, state: taskState, position: integer }, ["run", "task", "state"]);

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

/** Shared operation ids and wire schemas. The Flows server will register the handlers. */
export const flowOperations = {
  create: {
    id: "automation.flow.create",
    description: "Saves an inactive draft from definition alone. To create and turn on a single-step flow, give name, starter and step together.",
    input: shape({ ...legacyFlowOperations.create.input.properties, definition: flowDocumentSchema }, []),
    output: { anyOf: [legacyFlow, flowView] },
  },
  list: {
    id: "automation.flow.list",
    input: shape({ format: documentFormat }, []),
    output: { anyOf: [list(legacyFlow), list(flowView)] },
  },
  get: { id: "automation.flow.get", input: byId, output: flowView },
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
  turnOn: { id: "automation.flow.turnon", input: atRevision, output: flowView },
  turnOff: { id: "automation.flow.turnoff", input: byId, output: flowView },
  run: {
    id: "automation.flow.run",
    description: "Queues a run and returns its run and task ids. Use live for the active revision. Test requires a draft revision and accepts confirmedTasks for steps allowed to act for real. Either mode accepts input.",
    input: shape({
      id, mode: runMode, revision, input: { description: "The value passed to the flow as its input." },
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
  getRun: { id: "automation.run.get", input: byId, output: shape({ ...summaryFields, steps: list(runStep) }, [...summaryRequired, "steps"]) },
  resumeRun: { id: "automation.run.resume", input: byId, output: runHandle },
  cancelRun: { id: "automation.run.cancel", input: byId, output: runHandle },
  listFunctions: { id: "automation.function.list", input: shape({}, []), output: list(flowFunction) },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output"> & Partial<Pick<CapabilityDefinition, "description">>>;

// Call these checks in the respective handlers after schema validation. MCP tools need a plain object schema at the root.
export function checkFlowCreate({ definition, name, starter, step }: Record<string, unknown>): void {
  if (definition !== undefined && name === undefined && starter === undefined && step === undefined) return;
  if (definition === undefined && name !== undefined && starter !== undefined && step !== undefined) return;
  throw new WorkspaceError("invalid_input", "Give either definition alone or name, starter and step together.");
}

export function checkFlowUpdate({ id, definition, expectedRevision, enabled }: Record<string, unknown>): void {
  if (enabled !== undefined && definition === undefined && expectedRevision === undefined) return;
  if (enabled === undefined && id !== "" && definition !== undefined && expectedRevision !== undefined) return;
  throw new WorkspaceError("invalid_input", "Give either id and enabled or a non-empty id, definition and expectedRevision.");
}

export function checkFlowRun({ mode, revision, confirmedTasks }: Record<string, unknown>): void {
  if (mode === "live" && revision === undefined && confirmedTasks === undefined) return;
  if (mode === "test" && revision !== undefined) return;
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
  updated: flowEvent("updated", "A new draft of a flow was saved."),
  enabled: flowEvent("enabled", "A verified revision of a flow was turned on."),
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
} as const;
