import { businessScopeValid } from "./business-constraints.ts";
import { calendarOccurrenceDue } from "@open-workspace/core/calendar-occurrence";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { personalMentionEvent } from "@open-workspace/automation-contracts/chat";
import { workflowSchemaError } from "./schema.ts";
import { Ajv, type ValidateFunction } from "ajv";
import { flowDslVersion, type FlowDocument, type FlowFinding, type FlowTask, type FlowTasks } from "@open-workspace/automation-contracts";
import { expressionBody, isExpression, parse, references, type Node } from "@open-workspace/automation-contracts/expression";
import {
  errorVariables, isAvailable, kindOf, readFlow, schemaOfValue, slotOf, stepCount, variablesAt, walk, type FlowNode, type FunctionShape, type Variable,
} from "@open-workspace/automation-contracts/tree";
import { CAPABILITY_ID, type CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ITimeService } from "@open-workspace/intl/time";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { durationParts, longestMs } from "@open-workspace/automation-contracts/durable";
import { AGENT_STARTER_KEY, CONDITION_LIMIT, startsOnAgent, watchedFilters, WINDOW_HOURS_LIMIT } from "@open-workspace/automation-contracts/judgment";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { scheduleFindings } from "./schedule.ts";

/*
 * The checks before a flow is turned on (FLW-020, decision 0034, item 3). A definition is checked first as an Open
 * Workflow document of the subset F1 runs, then against the registry as its owner sees it now: every step's function
 * exists in this version, is offered to flows and can run for the organization; every input is filled and of the
 * right type; every variable it reads is there on every path to it; the owner may do the step now, as the pipeline
 * would answer (`registry.check`), which also asks the capability whether the input still fits what it points at;
 * loops and steps stay within the organization's limits; steps that reach outside or cannot be undone are marked.
 * Each finding names its task by a JSON Pointer and says how to put it right.
 */

export interface Limits { steps: number; loop: number; aiSteps: number; branches?: number; maxDepth?: number }
export interface VerifyOptions {
  registry: CapabilityRegistry;
  /** The kinds of event the modules declare. */
  events: () => EventDefinition[];
  limits: Limits;
  /** Modules whose starters and steps the organization keeps from flows. */
  blocked?: readonly string[];
  /** The flow whose definition this is, when it is kept: an approval is a flow's. */
  flow?: string;
  /**
   * What the steps the engine runs itself find, by their capability's id: a call through an outside connection is
   * checked against the connection as it is now, with the definition around it (X6).
   */
  steps?: Readonly<Record<string, StepVerifier>>;
  /** The clock and the time zones' rules, for a flow that starts on a schedule. Without them none is planned. */
  time?: ITimeService;
  /** The longest a run waits at one step, in days (`automation.waitDays`, F3). */
  waitDays?: number;
  /** What a starter of a module's own finds, as the owner: a table starter reads its table (F4). */
  starter?(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]>;
}
/** A finding of a step's own check; `path` is a JSON Pointer into the step's `with`. */
export type StepFinding = Omit<FlowFinding, "pointer"> & { path?: string };
export type StepVerifier = (context: ExecutionContext, definition: FlowDocument, pointer: string, task: FlowTask, flow?: string) => Promise<StepFinding[]>;

/** A function's name parsed: `office.document.create:1@default`. */
export function parseFunction(name: string): { id: string; version: number } | undefined {
  const match = /^([^:]+):([1-9]\d*)@default$/.exec(name);
  return match && CAPABILITY_ID.test(match[1]) ? { id: match[1], version: Number(match[2]) } : undefined;
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ajv = new Ajv({ allErrors: false, allowUnionTypes: true, strict: false });
const validators = new WeakMap<object, ValidateFunction>();
function validatorOf(schema: Record<string, unknown>) {
  let found = validators.get(schema);
  if (!found) { found = ajv.compile(schema); validators.set(schema, found); }
  return found;
}

const typesOf = (schema: Record<string, unknown> | undefined): string[] => {
  if (!schema) return [];
  if (schema.enum && Array.isArray(schema.enum)) return [...new Set(schema.enum.map((value) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value))];
  if (schema.const !== undefined) return [typeof schema.const];
  const declared = [schema.type].flat().filter((type): type is string => typeof type === "string");
  if (declared.length) return declared;
  for (const keyword of ["anyOf", "oneOf"]) if (Array.isArray(schema[keyword])) return (schema[keyword] as Record<string, unknown>[]).flatMap(typesOf);
  return [];
};
/** Whether a value of type `given` fits where `wanted` is asked: an integer is a number, text can carry anything written out. */
function fits(given: string[], wanted: string[]) {
  if (!given.length || !wanted.length) return true;
  return given.filter((type) => type !== "null").every((type) => wanted.includes(type) || (type === "integer" && wanted.includes("number")) || (type === "number" && wanted.includes("integer")));
}
const typeWords: Record<string, string> = { string: "text", number: "a number", integer: "a whole number", boolean: "yes or no", array: "a list", object: "a group of fields", null: "empty" };
const describeTypes = (types: string[]) => types.filter((type) => type !== "null").map((type) => typeWords[type] ?? type).join(" or ") || "anything";

/** A value of a schema, as small as it can be, for asking the pipeline about a step whose values come only at run time. */
export function sample(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return "";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  for (const keyword of ["anyOf", "oneOf"]) if (Array.isArray(schema[keyword])) return sample((schema[keyword] as Record<string, unknown>[])[0]);
  const type = typesOf(schema).find((each) => each !== "null") ?? "string";
  if (type === "object") {
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    return Object.fromEntries(((schema.required ?? []) as string[]).map((name) => [name, sample(properties[name])]));
  }
  if (type === "array") return Array.from({ length: Number(schema.minItems ?? 0) }, () => sample(schema.items as Record<string, unknown>));
  if (type === "number" || type === "integer") return typeof schema.minimum === "number" ? schema.minimum : 1;
  if (type === "boolean") return false;
  if (schema.format === "date-time") return "2000-01-01T00:00:00.000Z";
  const length = Number(schema.minLength ?? 1);
  return "x".repeat(Math.max(1, length));
}

/** Whether a value holds a runtime expression anywhere inside it. */
const holdsExpression = (value: unknown): boolean => isExpression(value) || (Array.isArray(value) ? value.some(holdsExpression)
  : value !== null && typeof value === "object" ? Object.values(value).some(holdsExpression) : false);

/** The input of a step with what comes at run time put in by samples of what it will be. */
function sampled(value: unknown, schema: Record<string, unknown> | undefined, variables: Variable[]): unknown {
  if (isExpression(value)) return sample(schemaOfValue(value, variables) ?? schema);
  if (Array.isArray(value)) return value.map((item) => sampled(item, schema?.items as Record<string, unknown> | undefined, variables));
  if (value !== null && typeof value === "object") {
    const properties = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
    const extra = typeof schema?.additionalProperties === "object" ? schema.additionalProperties as Record<string, unknown> : undefined;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sampled(item, properties[key] ?? extra, variables)]));
  }
  return value;
}

/** What the checks find at an agent starter: its condition, its window and the events it watches (WA4). */
export function agentStarterFindings(definition: FlowDocument, events: EventDefinition[], blocked: ReadonlySet<string>): FlowFinding[] {
  const findings: FlowFinding[] = [];
  const pointer = `/document/metadata/${AGENT_STARTER_KEY}`;
  const error = (code: string, message: string, fix: string, at = pointer) => findings.push({ severity: "error", code, message, fix, pointer: at });
  const starter = definition.document?.metadata?.[AGENT_STARTER_KEY] as { condition?: unknown; window?: { hours?: unknown; until?: unknown } } | undefined;
  if (!starter || typeof starter !== "object" || typeof starter.condition !== "string" || !starter.condition.trim()) {
    error("agent_condition", "The agent starter says no condition.", "Write when the flow should run, in words: \"when the customer has signed and legal has approved\".", `${pointer}/condition`);
  } else if (starter.condition.length > CONDITION_LIMIT) {
    error("agent_condition", `The condition is longer than ${CONDITION_LIMIT.toLocaleString("en")} characters.`, "Shorten it.", `${pointer}/condition`);
  }
  const window = starter && typeof starter === "object" ? starter.window : undefined;
  if (window !== undefined) {
    if (!window || typeof window !== "object") error("agent_window", "The window is not a number of hours or a time.", "Give hours, until, or both.", `${pointer}/window`);
    else {
      if (window.hours !== undefined && (typeof window.hours !== "number" || !(window.hours > 0) || window.hours > WINDOW_HOURS_LIMIT)) {
        error("agent_window", `A window is more than no hours and at most ${WINDOW_HOURS_LIMIT} (30 days).`, "Give another number of hours.", `${pointer}/window/hours`);
      }
      if (window.until !== undefined && (typeof window.until !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(window.until) || !Number.isFinite(Date.parse(window.until)))) {
        error("agent_window", "The window's end is not a time with its offset (RFC 3339).", "Give a time such as 2026-11-27T17:00:00+01:00.", `${pointer}/window/until`);
      }
    }
  }
  const schedule = definition.schedule as Record<string, unknown> | undefined;
  if (schedule && (schedule.cron !== undefined || schedule.every !== undefined || schedule.after !== undefined)) {
    error("agent_schedule", "The agent decides when the flow runs, so it does not start on a schedule as well.", "Remove the schedule, or the agent starter.", "/schedule");
    return findings;
  }
  const filters = watchedFilters(definition);
  if (!filters.length) error("agent_watch", "The agent starter watches nothing: the agent looks only when something it watches changes.", "Choose the documents, threads or events it watches.", "/schedule");
  for (const [index, filter] of filters.entries()) {
    const at = Array.isArray((schedule?.on as { any?: unknown } | undefined)?.any) ? `/schedule/on/any/${index}/with` : "/schedule/on/one/with";
    const type = filter.type;
    if (typeof type !== "string") { error("agent_watch_event", "A watched change names no event.", "Choose the event the agent looks at.", at); continue; }
    if (type === calendarOccurrenceDue.type || personalMentionEvent(type) || !events.some((event) => event.type === type)) error("starter_unknown", `${type} is not an event of this workspace.`, "Choose another event: the list shows every event the installed modules publish.", at);
    else if (blocked.has(type.split(".")[0])) error("starter_blocked", `Your organization keeps ${type.split(".")[0]} from flows.`, "Choose another event, or ask an administrator.", at);
  }
  return findings;
}

export interface Verified { findings: FlowFinding[]; functions: Map<string, CatalogEntry> }

export async function verifyFlow(definition: FlowDocument, context: ExecutionContext, options: VerifyOptions): Promise<Verified> {
  const findings: FlowFinding[] = [];
  const error = (code: string, message: string, fix: string, pointer?: string) => findings.push({ severity: "error", code, message, fix, ...(pointer !== undefined ? { pointer } : {}) });
  const warning = (code: string, message: string, fix: string, pointer?: string) => findings.push({ severity: "warning", code, message, fix, ...(pointer !== undefined ? { pointer } : {}) });
  const blocked = new Set(options.blocked ?? []);
  const catalog = (await options.registry.catalog({ ...context, channel: "automation" })).filter((entry) => entry.channels.includes("automation"));
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const functions = new Map<string, CatalogEntry>();
  const shapeOf = (name: string): FunctionShape | undefined => {
    const parsed = parseFunction(name);
    const entry = parsed && byId.get(parsed.id);
    return entry && entry.version === parsed.version ? { name, input: entry.input, output: entry.output as Record<string, unknown>, title: titleOf(entry) } : undefined;
  };

  // 1. The document, as the DSL defines it.
  const head = definition?.document;
  for (const field of ["namespace", "name", "version"] as const) {
    if (typeof head?.[field] !== "string" || !head[field]) error("document_field", `The document has no ${field}.`, `Give document.${field}.`, `/document/${field}`);
  }
  if (!Array.isArray(definition?.do)) {
    error("no_steps", "The flow has no list of steps.", "Add a step after the starter.", "/do");
    return { findings, functions };
  }

  const schemaError = workflowSchemaError(definition);
  if (schemaError) {
    const pointer = schemaError.pointer;
    error(pointer === "/document/dsl" ? "document_version" : "document_schema", `Open Workflow ${flowDslVersion}: ${pointer} ${schemaError.message}.`, "Correct this part of the draft to match the Open Workflow document format.", pointer);
    return { findings, functions };
  }

  // 2. Every task: one name, known to the whole document, of a kind F1 runs.
  const names = new Map<string, string>();
  const shape = (tasks: FlowTasks, sequence: string) => {
    for (const [index, entry] of tasks.entries()) {
      const keys = entry && typeof entry === "object" ? Object.keys(entry) : [];
      if (keys.length !== 1) { error("task_shape", "Each step of a list has exactly one name.", "Give the step one name.", `${sequence}/${index}`); continue; }
      const name = keys[0];
      const pointer = `${sequence}/${index}/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      if (!NAME.test(name)) error("task_name", `"${name}" is not a name a step can have.`, "Name it with letters, digits, - and _, starting with a letter.", pointer);
      if (names.has(name)) error("task_name_taken", `Two steps are named ${name}.`, "Rename one of them.", pointer);
      names.set(name, pointer);
      const task = entry[name] as FlowTask;
      const kind = kindOf(task);
      const later: Record<string, string> = {
        fork: "Parallel paths are not run yet.",
        emit: "Publishing an event from a flow is not offered yet.", run: "A flow runs no scripts, containers or other workflows yet (decision 0002).",
      };
      if (later[kind]) error("task_kind", `${name} is a ${kind} step. ${later[kind]}`, "Remove the step, or replace it with steps this workspace runs.", pointer);
      else if (kind === "unknown") error("task_kind", `${name} is not a step of the Open Workflow DSL.`, "Remove the step.", pointer);
      if ("do" in (task as object) && Array.isArray((task as { do: FlowTasks }).do)) shape((task as { do: FlowTasks }).do, `${pointer}/do`);
      if (kind === "try") {
        const guarded = task as { try?: unknown; catch?: { do?: unknown } };
        if (Array.isArray(guarded.try)) shape(guarded.try as FlowTasks, `${pointer}/try`);
        if (Array.isArray(guarded.catch?.do)) shape(guarded.catch.do as FlowTasks, `${pointer}/catch/do`);
      }
    }
  };
  shape(definition.do, "/do");

  // 3. The starter: an event a module declares, or a person.
  const schedule = definition.schedule as Record<string, unknown> | undefined;
  let eventData: Record<string, unknown> | undefined;
  // The agent starter (WA4): the events it watches are the DSL's event consumption, its condition and window are kept beside them.
  const byAgent = startsOnAgent(definition);
  if (byAgent) findings.push(...agentStarterFindings(definition, options.events(), blocked));
  if (schedule && !byAgent) {
    const type = (schedule.on as { one?: { with?: { type?: unknown } } } | undefined)?.one?.with?.type;
    if (schedule.cron !== undefined || schedule.every !== undefined || schedule.after !== undefined) {
      if (schedule.on !== undefined) error("schedule_both", "The flow starts both on a schedule and on an event.", "Keep one of the two starters.", "/schedule");
      // The times are local to a zone, with a policy for the hours daylight saving time skips or repeats (G4).
      if (options.time) findings.push(...scheduleFindings(definition, options.time));
      else error("schedule_time", "This server plans no schedules.", "Start it from an event, or run it by hand.", "/schedule");
    } else if (typeof type !== "string") {
      error("schedule_event", "The starter names no event.", "Choose the event that starts the flow.", "/schedule");
    } else {
      const declared = options.events().find((event) => event.type === type && type !== chatPlatformEvents.mention.type);
      if (!declared) error("starter_unknown", `${type} is not an event of this workspace.`, "Choose another starter: the list shows every event the installed modules publish.", "/schedule");
      else if (blocked.has(type.split(".")[0])) error("starter_blocked", `Your organization keeps ${type.split(".")[0]} from flows.`, "Choose another starter, or ask an administrator.", "/schedule");
      eventData = declared?.data as Record<string, unknown> | undefined;
    }
  }

  if (definition.document.metadata?.businessScope !== undefined && (
    blocked.has("knowledge") || !await businessScopeValid(options.registry, context, definition).catch(() => false)
  )) {
    error("business_scope", "The business scope no longer matches its source or conditions.", "Check the published mapping, access and filters before enabling this flow.", "/document/metadata/businessScope");
  }

  // A flow offered to other agents over A2A (F4) is one a person starts: an agent's message is what starts it.
  const offer = definition.document?.metadata?.agent as { offered?: unknown; description?: unknown; examples?: unknown } | undefined;
  if (offer !== undefined) {
    if (typeof offer !== "object" || offer === null || typeof offer.offered !== "boolean") error("agent_offer", "document.metadata.agent does not say whether the flow is offered to agents.", "Give offered: true or false.", "/document/metadata/agent");
    else if (offer.offered && (schedule || startsOnIncomingWebhook(definition))) error("agent_starter", "Only a flow a person starts can be offered to other agents: an agent's message is what starts it.", "Make it start by a person, or stop offering it to agents.", "/document/metadata/agent");
    if (offer && typeof offer === "object" && offer.description !== undefined && (typeof offer.description !== "string" || offer.description.length > 1000)) {
      error("agent_description", "What the flow does for agents is text of at most 1,000 characters.", "Shorten the description.", "/document/metadata/agent/description");
    }
    if (offer && typeof offer === "object" && offer.examples !== undefined && (!Array.isArray(offer.examples) || offer.examples.length > 10 || offer.examples.some((example) => typeof example !== "string" || example.length > 500))) {
      error("agent_examples", "Examples for agents are at most 10 texts of at most 500 characters.", "Remove or shorten examples.", "/document/metadata/agent/examples");
    }
  }

  // 4. Every step against the registry, its inputs, and the variables on every path to it.
  const nodes = readFlow(definition);
  const count = stepCount(definition);
  if (count === 0) error("no_steps", "The flow has no steps.", "Add a step after the starter.", "/do");
  if (count > options.limits.steps) error("too_many_steps", `The flow has ${count} steps; your organization allows ${options.limits.steps}.`, "Remove steps, or split the flow in two.", "/do");
  const aiSteps = [...walk(nodes)].filter((node) => node.kind === "call" && node.function.startsWith("automation.ai.")).length;
  if (aiSteps > options.limits.aiSteps) error("too_many_ai_steps", `The flow has ${aiSteps} AI steps; your organization allows ${options.limits.aiSteps} in a run.`, "Remove AI steps.", "/do");
  const maxBranches = options.limits.branches ?? 20;
  const branches = [...walk(nodes)].filter((node) => node.kind === "branch").length;
  if (branches > maxBranches) error("too_many_branches", `The flow has ${branches} branches; your organization allows ${maxBranches}.`, "Combine conditions, or split the flow in two.", "/do");
  const maxDepth = options.limits.maxDepth ?? 8;
  let deepest = { depth: 0, pointer: "/do" };
  const measureDepth = (list: FlowNode[], depth: number) => {
    for (const node of list) {
      if (node.kind === "branch") {
        if (depth > deepest.depth) deepest = { depth, pointer: node.pointer };
        for (const path of node.paths) measureDepth(path.steps, depth + 1);
      } else if (node.kind === "loop" || node.kind === "group") {
        if (depth > deepest.depth) deepest = { depth, pointer: node.pointer };
        measureDepth(node.body, depth + 1);
      } else if (node.kind === "try") {
        if (depth > deepest.depth) deepest = { depth, pointer: node.pointer };
        measureDepth(node.body, depth + 1);
        measureDepth(node.recovery, depth + 1);
      }
    }
  };
  measureDepth(nodes, 1);
  if (deepest.depth > maxDepth) error("nesting_too_deep", `The flow nests branches or loops ${deepest.depth} levels deep; the limit is ${maxDepth}.`, "Flatten nested branches or loops, or split the flow in two.", deepest.pointer);

  const expressions = (value: unknown, pointer: string, variables: Variable[]) => {
    const visit = (current: unknown, at: string) => {
      if (isExpression(current)) {
        let node: Node;
        try { node = parse(expressionBody(current)); } catch (problem) {
          error("expression_invalid", `${problem instanceof Error ? problem.message : String(problem)}`, "Write the expression again, or pick a variable.", at);
          return;
        }
        for (const reference of references(node)) {
          if (!isAvailable(reference, variables)) {
            const shown = reference.variable === "context" ? String(reference.path[0]) : `$${reference.variable}`;
            error("variable_unavailable", `${shown} is not available here: the step that gives it is not on every path to this one.`,
              "Move this step after that one, or choose another value.", at);
          }
        }
        return;
      }
      if (Array.isArray(current)) current.forEach((item, index) => visit(item, `${at}/${index}`));
      else if (current !== null && typeof current === "object") for (const [key, item] of Object.entries(current)) visit(item, `${at}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
    };
    visit(value, pointer);
  };

  /** The AI steps whose answers decide the paths a node is on. */
  const decidedBy = new Map<string, string>();
  const markDecisions = (list: FlowNode[], decider?: string) => {
    for (const node of list) {
      if (decider) decidedBy.set(node.pointer, decider);
      if (node.kind === "branch") {
        for (const path of node.paths) {
          const reads = path.when ? safeReferences(path.when) : [];
          const ai = reads.find((reference) => reference.variable === "context" && [...walk(nodes)].some((other) => other.kind === "call" && other.name === reference.path[0] && other.function.startsWith("automation.ai.")));
          markDecisions(path.steps, decider ?? (ai ? String(ai.path[0]) : undefined));
        }
      }
      if (node.kind === "loop" || node.kind === "group") markDecisions(node.body, decider);
      if (node.kind === "try") { markDecisions(node.body, decider); markDecisions(node.recovery, decider); }
    }
  };
  markDecisions(nodes);

  const checks: Promise<void>[] = [];
  for (const node of walk(nodes)) {
    const variables = variablesAt(definition, slotOf(node.pointer), shapeOf, eventData);
    if (node.task.if !== undefined) expressions(node.task.if, `${node.pointer}/if`, variables);
    if (node.kind === "branch") {
      for (const [index, path] of node.paths.entries()) {
        if (path.when !== undefined) expressions(path.when, `${node.pointer}/do/0/${node.condition}/switch/${index}`, variables);
      }
      continue;
    }
    if (node.kind === "loop") {
      if (!isExpression(node.task.for.in)) error("loop_list", `${node.name} goes through no list.`, "Choose the list it goes through.", `${node.pointer}/for/in`);
      else expressions(node.task.for.in, `${node.pointer}/for/in`, variables);
      if (!node.body.length) warning("loop_empty", `${node.name} has no steps to repeat.`, "Add a step inside the loop, or remove it.", node.pointer);
      continue;
    }
    if (node.kind === "set") { expressions((node.task as { set: unknown }).set, `${node.pointer}/set`, variables); continue; }
    // Durable runs (F3): how long a step waits, the event it waits for, the errors a catch takes.
    const waitDays = options.waitDays ?? 30;
    const bounded = (value: unknown, at: string, what: string) => {
      const parts = durationParts(value);
      if (!parts) { error("duration_invalid", `${node.name}'s ${what} is not a length of time.`, "Give an ISO 8601 duration such as PT1H or P2D, or days, hours, minutes and seconds. Months and years are no fixed length.", at); return; }
      if (longestMs(parts) > waitDays * 86_400_000) error("wait_too_long", `${node.name} would wait longer than ${waitDays} days, the longest your organization lets a run wait.`, "Wait less, or ask an administrator to raise the limit in Admin › Apps › Flows.", at);
    };
    if (node.kind === "wait") { bounded(node.task.wait, `${node.pointer}/wait`, "wait"); continue; }
    if (node.kind === "listen") {
      const filter = (node.task as { listen?: { to?: { one?: { with?: Record<string, unknown> } } } }).listen?.to?.one?.with;
      const declared = node.event ? options.events().find((event) => event.type === node.event) : undefined;
      if (!node.event) error("listen_event", `${node.name} does not say which event it waits for.`, "Choose the event to wait for.", `${node.pointer}/listen/to/one/with/type`);
      else if (!declared) error("listen_unknown", `${node.event} is not an event of this workspace.`, "Choose an event an installed module publishes.", `${node.pointer}/listen/to/one/with/type`);
      else if (blocked.has(node.event.split(".")[0])) error("listen_blocked", `Your organization keeps ${node.event.split(".")[0]} from flows.`, "Choose another event, or ask an administrator.", `${node.pointer}/listen/to/one/with/type`);
      if (filter?.type === calendarOccurrenceDue.type) error("listen_calendar", "Each Calendar deadline belongs to its enabled subscription.", "Choose Calendar occurrence as the starter and set its offset.", node.pointer);
      if (personalMentionEvent(filter?.type)) error("listen_private", "A linked mention requires its named personal starter.", "Select a linked app conversation as the starter.", node.pointer);
      const other = Object.keys((node.task as { listen?: { to?: object } }).listen?.to ?? {}).filter((key) => key !== "one");
      if (other.length) error("listen_shape", `${node.name} waits for ${other.join(", ")}; a flow waits for one event at a time.`, "Wait for one event with listen.to.one.", `${node.pointer}/listen/to`);
      if (filter && Object.values(filter).some(holdsExpression)) error("listen_filter", `${node.name}'s filter holds an expression.`, "Filter on fixed values, as a starter does.", `${node.pointer}/listen/to/one/with`);
      const timeout = node.task.timeout?.after;
      if (timeout !== undefined) bounded(timeout, `${node.pointer}/timeout/after`, "timeout");
      continue;
    }
    if (node.kind === "try") {
      const spec = (node.task as { catch?: Record<string, unknown> }).catch;
      if (!spec || typeof spec !== "object") error("catch_missing", `${node.name} says nothing about what happens when a step fails.`, "Add the steps to take when one fails.", node.pointer);
      else {
        if (spec.retry !== undefined) error("catch_retry", `${node.name} asks to try again; the steps of a flow are tried again with backoff on their own, before they fail.`, "Remove retry: a step that fails for good can be resumed from Activity once the cause is fixed.", `${node.pointer}/catch/retry`);
        for (const field of ["when", "exceptWhen"] as const) {
          if (spec[field] !== undefined) expressions(spec[field], `${node.pointer}/catch/${field}`, [...variables, ...errorVariables(node.as, node.name)]);
        }
      }
      if (!node.body.length) warning("try_empty", `${node.name} has no steps to try.`, "Add the steps whose failure the block takes, or remove it.", node.pointer);
      continue;
    }
    if (node.kind !== "call") continue;
    const parsed = parseFunction(node.function);
    if (!parsed) {
      error("function_name", `${node.function} is not a function of the workspace's catalog.`, "Choose a step from the list: each is a capability of an installed module.", `${node.pointer}/call`);
      continue;
    }
    if (parsed.id === "automation.approvals.step" && (definition.document?.metadata as { kind?: unknown } | undefined)?.kind !== "approval_template") {
      error(
        "function_restricted",
        "Approval workflow wait steps can only be used inside compiled approval templates.",
        "Use a Flow decision step (Wait for decision) in user flows, or create an approval template in Approvals.",
        `${node.pointer}/call`,
      );
      continue;
    }
    const entry = byId.get(parsed.id);
    if (!entry) {
      error("function_missing", `There is no ${parsed.id} you may use in flows: its module is not installed, or it is not offered to flows.`, "Remove the step, or replace it with one from the list.", `${node.pointer}/call`);
      continue;
    }
    functions.set(node.function, entry);
    if (entry.version !== parsed.version) {
      error("function_version", `${parsed.id} is at version ${entry.version} now; this step was made for version ${parsed.version}.`, "Open the step and save it again for the new version.", `${node.pointer}/call`);
      continue;
    }
    if (blocked.has(entry.module)) error("module_blocked", `Your organization keeps ${entry.module} from flows.`, "Remove the step, or ask an administrator.", `${node.pointer}/call`);
    if (entry.availability.state !== "ready") {
      error(`function_${entry.availability.state}`, entry.availability.reason ?? `${parsed.id} cannot run now.`, "Ask an administrator to turn it on, or remove the step.", `${node.pointer}/call`);
      continue;
    }
    const input = ((node.task as { with?: Record<string, unknown> }).with ?? {});
    const before = findings.filter((finding) => finding.severity === "error").length;
    const properties = (entry.input.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const required of (entry.input.required ?? []) as string[]) {
      if (input[required] === undefined || input[required] === "") error("input_missing", `${titleOf(entry)} needs ${required}.`, `Fill in ${required}.`, `${node.pointer}/with/${required}`);
    }
    for (const [field, value] of Object.entries(input)) {
      const at = `${node.pointer}/with/${field}`;
      const schema = properties[field];
      if (!schema && entry.input.additionalProperties === false) { error("input_unknown", `${titleOf(entry)} has no input ${field}.`, `Remove ${field}.`, at); continue; }
      if (holdsExpression(value)) {
        expressions(value, at, variables);
        const given = schemaOfValue(value, variables);
        if (given && schema && !fits(typesOf(given), typesOf(schema))) {
          error("type_mismatch", `${field} needs ${describeTypes(typesOf(schema))}, and the variable gives ${describeTypes(typesOf(given))}.`, "Choose a variable of the right kind.", at);
        }
      } else if (schema && !validatorOf(schema)(value)) {
        error("input_invalid", `${field} needs ${describeTypes(typesOf(schema))}${Array.isArray(schema.enum) ? `: one of ${schema.enum.join(", ")}` : ""}.`, `Change ${field}.`, at);
      }
    }
    // What the pipeline would answer now, as the owner, and what the capability says of the input; an input already
    // found wanting is not asked about again, so each problem is said once.
    const pointer = node.pointer;
    if (findings.filter((finding) => finding.severity === "error").length === before) checks.push(options.registry.check(entry.id, sampled(input, entry.input as Record<string, unknown>, variables), { ...context, channel: "automation" }).then(({ refusal, findings: found }) => {
      // A rule that asks an app first before an act of this effect does not ask the flow: its steps run as its owner
      // and are the flow's (requirements for agents' permissions, section 13). The warning below says what it does.
      const detail = refusal && typeof refusal.detail === "object" ? refusal.detail as { resolution?: string; act?: unknown; scopes?: unknown; fields?: unknown } : undefined;
      const asksTheApp = context.delegation !== undefined && refusal?.code === "forbidden" && detail?.resolution === "approve_yourself" && detail.act === undefined
        && detail.scopes === undefined && (entry.effect === "external" || entry.effect === "destructive");
      if (refusal && !asksTheApp) {
        const fix = refusal.code === "forbidden" ? "Ask for access, or choose something you may change."
          : refusal.code === "not_found" ? "Choose something that is there and that you can open."
          : refusal.code === "invalid_input" ? "Check the step's inputs." : "Ask an administrator, or remove the step.";
        // Values that come only at run time were stood in for: what the schema says of them is a warning.
        if (refusal.code === "invalid_input" && holdsExpression(input)) warning("input_check", refusal.message, fix, `${pointer}/with`);
        else if (refusal.code === "not_found" && futureTargets(input, entry.acts, detail?.fields)) warning("runtime_target", "The resource ID comes from the run.", "The step will check access to the actual resource before running.", `${pointer}/with`);
        else error(`step_${refusal.code}`, refusal.message, fix, `${pointer}/with`);
      }
      for (const finding of found) error(finding.code, finding.message, finding.fix, `${pointer}/with${finding.path ?? ""}`);
    }));
    const own = options.steps?.[entry.id];
    if (own) checks.push(own(context, definition, pointer, node.task, options.flow).then((found) => {
      for (const { path, ...finding } of found) findings.push({ ...finding, pointer: path ? `${pointer}/with${path}` : pointer });
    }));
    if (entry.effect === "external") warning("acts_outside", `${titleOf(entry)} reaches outside the workspace.`, "A test run asks before it acts for real.", pointer);
    if (entry.effect === "destructive") warning("cannot_undo", `${titleOf(entry)} cannot be undone.`, "A test run asks before it acts for real.", pointer);
    const decider = decidedBy.get(pointer);
    if (decider && (entry.effect === "external" || entry.effect === "destructive")) {
      warning("ai_decides", `Whether ${titleOf(entry)} runs is decided by the AI step ${decider}.`, "Read the AI step's answer in test runs before you turn the flow on, or put an Ask for approval step before it.", pointer);
    }
  }
  await Promise.all(checks);
  if (options.starter) findings.push(...await options.starter(context, definition));
  findings.sort((left, right) => (left.severity === right.severity ? 0 : left.severity === "error" ? -1 : 1));
  return { findings, functions };
}

/** A checked operation can identify exactly which lookup failed, even when it also creates a resource. */
function futureTargets(input: Record<string, unknown>, acts: CatalogEntry["acts"], fields: unknown) {
  if (!acts?.length) return false;
  const declared = acts.map(act => act.target);
  const targets = fields === undefined ? declared : Array.isArray(fields) ? fields : [];
  return targets.length > 0 && targets.every(field => {
    if (typeof field !== "string" || !declared.includes(field)) return false;
    const source = input[field];
    return typeof source === "string" && safeReferences(source).length > 0;
  });
}

function safeReferences(source: string) {
  try { return isExpression(source) ? references(parse(expressionBody(source))) : []; } catch { return []; }
}

/** What a step is called on its card, from its capability's id: "Create document" for office.document.create. */
export function titleOf(entry: Pick<CatalogEntry, "id">) {
  const parts = entry.id.split(".");
  const verb = parts[parts.length - 1];
  return `${verb[0].toUpperCase()}${verb.slice(1)} ${parts.slice(1, -1).join(" ")}`;
}
