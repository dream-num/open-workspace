import { organizationGoalAddressed } from "@open-workspace/core/mention";
import { evaluate, isExpression, expressionBody, parse, pathOf, type Node, type Reference } from "./expression.ts";
import { declaredOutput } from "./ai.ts";
import { announcementReviewStep } from "./durable.ts";
import { startsOnIncomingWebhook } from "./incoming-webhooks.ts";
import type { FlowDocument, FlowTask, FlowTasks } from "./index.ts";

/*
 * A flow's definition as the flowchart reads it, and the edits the flowchart makes (decision 0034, FLW-011, FLW-012).
 * The definition is an Open Workflow document; its `do` is a tree of sequences. The chart is computed from it:
 *
 *   - a `call`, `set` or `raise` is a card;
 *   - a Check if is a `do` task whose sequence is a `switch` followed by one `do` task per path, each case of the
 *     switch naming its path; every path but the last ends with `then: exit`, so that a path leaves the block when it
 *     is done and the paths join again below it. The last case has no `when`: it is the path taken otherwise;
 *   - a loop is a `for` task, its body drawn inside a frame;
 *   - another `do` is a group drawn as a frame;
 *   - a `wait` (a length of time) and a `listen` (one event) are cards of durable runs (F3);
 *   - a `try` is a frame with its steps, and below them the steps of its `catch`, taken when one of them fails (F3).
 *
 * Anything else (a `switch` that jumps elsewhere, a task kind F1 does not run) is read as `unknown`, drawn as a card
 * that names what it is, and refused by the checks. Edits only insert, move and remove whole tasks at the + points
 * between cards, so a wire cannot be left hanging and no task can be made that nothing reaches.
 */

/** A JSON Pointer's part, escaped. */
export const escapePointer = (part: string | number) => String(part).replace(/~/g, "~0").replace(/\//g, "~1");
export const unescapePointer = (part: string) => part.replace(/~1/g, "/").replace(/~0/g, "~");
/** The pointer of the task at `index` of the sequence at `sequence`, named `name`. */
export const taskPointer = (sequence: string, index: number, name: string) => `${sequence}/${index}/${escapePointer(name)}`;

export type FlowNode =
  | { kind: "call"; name: string; pointer: string; task: FlowTask & { call: string }; function: string }
  | { kind: "set" | "raise"; name: string; pointer: string; task: FlowTask }
  | { kind: "branch"; name: string; pointer: string; task: FlowTask; condition: string; paths: FlowPath[] }
  | { kind: "loop"; name: string; pointer: string; task: FlowTask & { for: { in: string; each?: string; at?: string } }; sequence: string; body: FlowNode[] }
  | { kind: "group"; name: string; pointer: string; task: FlowTask; sequence: string; body: FlowNode[] }
  | { kind: "wait"; name: string; pointer: string; task: FlowTask & { wait: unknown } }
  | { kind: "listen"; name: string; pointer: string; task: FlowTask; event?: string }
  | {
    kind: "try"; name: string; pointer: string; task: FlowTask; sequence: string; body: FlowNode[];
    /** The `catch`'s steps, and the variable the error is named by in them. */
    handler: string; recovery: FlowNode[]; as: string;
  }
  | { kind: "unknown"; name: string; pointer: string; task: FlowTask; what: string };

export interface FlowPath {
  /** The path's task name, which its case of the switch names too. */
  name: string;
  /** What a person reads on the path: "Yes", "Over 1,000". */
  label: string;
  /** The condition, absent for the path taken otherwise. */
  when?: string;
  pointer: string;
  sequence: string;
  steps: FlowNode[];
}

const entryOf = (entry: Record<string, FlowTask>): [string, FlowTask] => {
  const keys = Object.keys(entry);
  return [keys[0], entry[keys[0]]];
};
type Case = { when?: string; then: string };
const caseOf = (rule: Record<string, Case>): [string, Case] => {
  const keys = Object.keys(rule);
  return [keys[0], rule[keys[0]]];
};

/** Which of the DSL's tasks a task is. */
export function kindOf(task: FlowTask): string {
  for (const kind of ["call", "switch", "for", "fork", "try", "wait", "listen", "emit", "run", "set", "raise", "do"]) if (kind in (task as object)) return kind;
  return "unknown";
}

/** The paths of a Check if block, or undefined when the `do` is not one. */
function pathsOf(sequence: FlowTasks, pointer: string): Omit<FlowPath, "steps">[] | undefined {
  if (sequence.length < 2) return undefined;
  const [switchName, switchTask] = entryOf(sequence[0]);
  const cases = (switchTask as { switch?: Record<string, { when?: string; then: string }>[] }).switch;
  if (!switchName || !Array.isArray(cases) || cases.length !== sequence.length - 1) return undefined;
  const paths: Omit<FlowPath, "steps">[] = [];
  for (const [index, entry] of sequence.slice(1).entries()) {
    const [name, task] = entryOf(entry);
    const [, rule] = caseOf(cases[index] as Record<string, Case>);
    const last = index === sequence.length - 2;
    if (kindOf(task) !== "do" || rule?.then !== name || (last ? task.then !== undefined : task.then !== "exit")) return undefined;
    if (last !== (rule.when === undefined)) return undefined;
    const metadata = (task as { metadata?: { label?: unknown } }).metadata;
    const sequencePointer = `${pointer}/do/${index + 1}/${escapePointer(name)}/do`;
    paths.push({ name, label: typeof metadata?.label === "string" ? metadata.label : name, ...(rule.when !== undefined ? { when: rule.when } : {}), pointer: taskPointer(`${pointer}/do`, index + 1, name), sequence: sequencePointer });
  }
  return paths;
}

/** The tasks of a sequence as the flowchart draws them. `sequence` is the pointer of the `do` array. */
export function readSequence(tasks: FlowTasks, sequence: string): FlowNode[] {
  return tasks.map((entry, index) => {
    const [name, task] = entryOf(entry);
    const pointer = taskPointer(sequence, index, name);
    const kind = kindOf(task);
    if (kind === "call") return { kind, name, pointer, task: task as FlowTask & { call: string }, function: (task as { call: string }).call };
    if (kind === "set" || kind === "raise") return { kind, name, pointer, task };
    if (kind === "for") {
      const body = (task as { do: FlowTasks }).do ?? [];
      return { kind: "loop", name, pointer, task: task as FlowTask & { for: { in: string } }, sequence: `${pointer}/do`, body: readSequence(body, `${pointer}/do`) };
    }
    if (kind === "wait") return { kind, name, pointer, task: task as FlowTask & { wait: unknown } };
    if (kind === "listen") {
      const type = (task as { listen?: { to?: { one?: { with?: { type?: unknown } } } } }).listen?.to?.one?.with?.type;
      return { kind, name, pointer, task, ...(typeof type === "string" ? { event: type } : {}) };
    }
    if (kind === "try") {
      const spec = task as { try?: FlowTasks; catch?: { as?: string; do?: FlowTasks } };
      return {
        kind, name, pointer, task, sequence: `${pointer}/try`, body: readSequence(Array.isArray(spec.try) ? spec.try : [], `${pointer}/try`),
        handler: `${pointer}/catch/do`, recovery: readSequence(Array.isArray(spec.catch?.do) ? spec.catch.do : [], `${pointer}/catch/do`), as: spec.catch?.as ?? "error",
      };
    }
    if (kind === "do") {
      const body = (task as { do: FlowTasks }).do ?? [];
      const paths = pathsOf(body, pointer);
      if (paths) {
        const [switchName] = entryOf(body[0]);
        return {
          kind: "branch", name, pointer, task, condition: switchName,
          paths: paths.map((path, index) => ({ ...path, steps: readSequence(((body[index + 1] as Record<string, { do: FlowTasks }>)[path.name].do) ?? [], path.sequence) })),
        };
      }
      return { kind: "group", name, pointer, task, sequence: `${pointer}/do`, body: readSequence(body, `${pointer}/do`) };
    }
    return { kind: "unknown", name, pointer, task, what: kind };
  });
}

export const readFlow = (document: FlowDocument) => readSequence(document.do ?? [], "/do");

/** Every node, depth first, with its sequence and index. */
export function* walk(nodes: FlowNode[]): Generator<FlowNode> {
  for (const node of nodes) {
    yield node;
    if (node.kind === "loop" || node.kind === "group") yield* walk(node.body);
    if (node.kind === "try") { yield* walk(node.body); yield* walk(node.recovery); }
    if (node.kind === "branch") for (const path of node.paths) yield* walk(path.steps);
  }
}

/** Saved organization templates and existing announcement steps run under an appointed service account. */
export function requiresOrganizationReview(document: FlowDocument) {
  return document.document.metadata?.meetingReportDelivery === true || [...walk(readFlow(document))].some(
    node => node.kind === "call" && node.function.split(":")[0] === announcementReviewStep,
  );
}

/** How many cards a flow has: what its limits on steps count. */
export const stepCount = (document: FlowDocument) => [...walk(readFlow(document))].length;

/** Every task name in use. Names are unique in the whole document, so that `$context.<name>` means one step. */
export function namesOf(document: FlowDocument): Set<string> {
  const names = new Set<string>();
  const visit = (tasks: FlowTasks | undefined) => {
    for (const entry of tasks ?? []) {
      const [name, task] = entryOf(entry);
      names.add(name);
      visit((task as { do?: FlowTasks }).do);
      const guarded = task as { try?: FlowTasks; catch?: { do?: FlowTasks } };
      if (Array.isArray(guarded.try)) visit(guarded.try);
      if (Array.isArray(guarded.catch?.do)) visit(guarded.catch.do);
    }
  };
  visit(document.do);
  return names;
}

/** A name from `base` that no task has yet: `addRow`, then `addRow2`. */
export function uniqueName(document: FlowDocument, base: string, taken: Set<string> = namesOf(document)) {
  const clean = (base.replace(/[^A-Za-z0-9]+(.)?/g, (_match, next: string | undefined) => next ? next.toUpperCase() : "").replace(/^[^A-Za-z]+/, "") || "step");
  const start = clean[0].toLowerCase() + clean.slice(1);
  let name = start;
  for (let count = 2; taken.has(name); count++) name = `${start}${count}`;
  return name;
}

/** The array a sequence pointer names, in a copy of the document that may be changed. */
function sequenceAt(document: FlowDocument, sequence: string): FlowTasks {
  const parts = sequence.split("/").slice(1).map(unescapePointer);
  let current: unknown = document;
  for (const part of parts) {
    if (current === null || typeof current !== "object") throw new Error(`There is nothing at ${sequence}.`);
    current = (current as Record<string, unknown>)[part];
  }
  if (!Array.isArray(current)) throw new Error(`${sequence} is not a sequence of steps.`);
  return current as FlowTasks;
}

/** The task a pointer names, and where it is. */
export function taskAt(document: FlowDocument, pointer: string): { sequence: string; index: number; name: string; task: FlowTask } | undefined {
  const match = /^(.*)\/(\d+)\/([^/]+)$/.exec(pointer);
  if (!match) return undefined;
  const [, sequence, index, escaped] = match;
  try {
    const entry = sequenceAt(document, sequence)[Number(index)];
    const name = unescapePointer(escaped);
    return entry && Object.hasOwn(entry, name) ? { sequence, index: Number(index), name, task: entry[name] } : undefined;
  } catch { return undefined; }
}

const copy = <T>(value: T): T => structuredClone(value);

/** The Check if block a sequence pointer is the path of, with the path's place in it: for keeping `then: exit` right. */
function blockOf(document: FlowDocument, sequence: string) {
  const match = /^(.*)\/do\/(\d+)\/([^/]+)\/do$/.exec(sequence);
  if (!match) return undefined;
  const block = taskAt(document, match[1]);
  if (!block || kindOf(block.task) !== "do") return undefined;
  return pathsOf((block.task as { do: FlowTasks }).do, match[1]) ? block : undefined;
}

/** Adds a task at a + point: `index` in the sequence `sequence`. Answers the new document and the task's pointer. */
export function insertTask(document: FlowDocument, sequence: string, index: number, name: string, task: FlowTask): { document: FlowDocument; pointer: string } {
  const next = copy(document);
  const tasks = sequenceAt(next, sequence);
  const at = Math.max(0, Math.min(index, tasks.length));
  tasks.splice(at, 0, { [name]: task });
  return { document: next, pointer: taskPointer(sequence, at, name) };
}

/** Removes a task and everything it holds. A Check if's path keeps its place, empty. */
export function removeTask(document: FlowDocument, pointer: string): FlowDocument {
  const found = taskAt(document, pointer);
  if (!found) return document;
  const next = copy(document);
  sequenceAt(next, found.sequence).splice(found.index, 1);
  return next;
}

/** Moves a task to a + point elsewhere: into another sequence or another place in its own. */
export function moveTask(document: FlowDocument, pointer: string, sequence: string, index: number): { document: FlowDocument; pointer: string } {
  const found = taskAt(document, pointer);
  if (!found) return { document, pointer };
  // A task cannot go inside itself.
  if (sequence === pointer || sequence.startsWith(`${pointer}/`)) return { document, pointer };
  const next = copy(document);
  const from = sequenceAt(next, found.sequence);
  // The destination is found before anything moves: taking the task out may change the pointers after it.
  const to = sequenceAt(next, sequence);
  const [entry] = from.splice(found.index, 1);
  // Taking a task out of the same sequence earlier moves the places after it up by one.
  const at = found.sequence === sequence && found.index < index ? index - 1 : index;
  const place = Math.max(0, Math.min(at, to.length));
  to.splice(place, 0, entry);
  return { document: next, pointer: pointerOf(next, entry) ?? pointer };
}

/** Where an entry of the document is now, found by what it is. */
function pointerOf(document: FlowDocument, wanted: Record<string, FlowTask>): string | undefined {
  const visit = (tasks: FlowTasks | undefined, sequence: string): string | undefined => {
    for (const [index, entry] of (tasks ?? []).entries()) {
      const [name, task] = entryOf(entry);
      const pointer = taskPointer(sequence, index, name);
      if (entry === wanted) return pointer;
      const inner = visit((task as { do?: FlowTasks }).do, `${pointer}/do`)
        ?? visit((task as { try?: FlowTasks }).try, `${pointer}/try`) ?? visit((task as { catch?: { do?: FlowTasks } }).catch?.do, `${pointer}/catch/do`);
      if (inner) return inner;
    }
    return undefined;
  };
  return visit(document.do, "/do");
}

/** Replaces a task's own fields, keeping its place. */
export function replaceTask(document: FlowDocument, pointer: string, task: FlowTask): FlowDocument {
  const found = taskAt(document, pointer);
  if (!found) return document;
  const next = copy(document);
  sequenceAt(next, found.sequence)[found.index] = { [found.name]: task };
  return next;
}

/** What a call task exports, so that the steps after it read its output as `$context.<name>`. */
export const exportAs = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });

/** A Check if block with two paths: one taken when `when` holds, the other otherwise. */
export function checkIfTask(document: FlowDocument, labels: { yes: string; no: string }, when = "${ true }"): { name: string; task: FlowTask } {
  const taken = namesOf(document);
  const name = uniqueName(document, "checkIf", taken);
  taken.add(name);
  const condition = uniqueName(document, `${name}Condition`, taken);
  taken.add(condition);
  const yes = uniqueName(document, `${name}Yes`, taken);
  taken.add(yes);
  const no = uniqueName(document, `${name}No`, taken);
  return {
    name,
    task: {
      do: [
        { [condition]: { switch: [{ [yes]: { when, then: yes } }, { [no]: { then: no } }] } },
        { [yes]: { do: [], then: "exit", metadata: { label: labels.yes } } as FlowTask },
        { [no]: { do: [], metadata: { label: labels.no } } as FlowTask },
      ],
    },
  };
}

/** Adds a path to a Check if, before the one taken otherwise. */
export function addPath(document: FlowDocument, blockPointer: string, label: string, when = "${ true }"): FlowDocument {
  const block = taskAt(document, blockPointer);
  if (!block) return document;
  const name = uniqueName(document, `${block.name}Path`);
  const next = copy(document);
  const tasks = sequenceAt(next, `${blockPointer}/do`);
  const [, switchTask] = entryOf(tasks[0]);
  const cases = (switchTask as { switch: Record<string, { when?: string; then: string }>[] }).switch;
  cases.splice(cases.length - 1, 0, { [name]: { when, then: name } });
  tasks.splice(tasks.length - 1, 0, { [name]: { do: [], then: "exit", metadata: { label } } as FlowTask });
  return next;
}

/** Removes a path of a Check if, with its steps; a block keeps two paths at least. */
export function removePath(document: FlowDocument, blockPointer: string, path: string): FlowDocument {
  const block = taskAt(document, blockPointer);
  if (!block) return document;
  const tasks = (block.task as { do: FlowTasks }).do;
  if (tasks.length <= 3) return document;
  const index = tasks.findIndex((entry) => entryOf(entry)[0] === path);
  if (index < 1) return document;
  const next = copy(document);
  const inner = sequenceAt(next, `${blockPointer}/do`);
  const [, switchTask] = entryOf(inner[0]);
  const cases = (switchTask as { switch: Record<string, { when?: string; then: string }>[] }).switch;
  const last = index === inner.length - 1;
  cases.splice(index - 1, 1);
  inner.splice(index, 1);
  // The path that is last now is the one taken otherwise, and falls through.
  if (last) {
    const [lastName, lastTask] = entryOf(inner[inner.length - 1]);
    delete (lastTask as { then?: string }).then;
    const [caseName] = caseOf(cases[cases.length - 1]);
    cases[cases.length - 1] = { [caseName]: { then: lastName } };
  }
  return next;
}

/** Sets the condition of a path. */
export function setPathCondition(document: FlowDocument, blockPointer: string, path: string, when: string): FlowDocument {
  const block = taskAt(document, blockPointer);
  if (!block) return document;
  const next = copy(document);
  const inner = sequenceAt(next, `${blockPointer}/do`);
  const [, switchTask] = entryOf(inner[0]);
  for (const rule of (switchTask as { switch: Record<string, Case>[] }).switch) {
    const [, value] = caseOf(rule);
    if (value.then === path && value.when !== undefined) value.when = when;
  }
  return next;
}

/** A loop over a list: its body runs once for each item, as `$item`. */
export function loopTask(document: FlowDocument, over = "${ [] }"): { name: string; task: FlowTask } {
  const name = uniqueName(document, "forEach");
  return { name, task: { for: { each: "item", in: over, at: "index" }, do: [] } };
}

export interface ListFilter { list: string; when: string }
const filterExpression = ({ list, when }: ListFilter) => `\${ (${expressionBody(list)}) | map(select(${expressionBody(when)})) }`;

/** The saved operation is an ordinary set with map/select. Metadata only lets the editor reopen its controls. */
export function withListFilter(task: FlowTask, { list, when }: ListFilter): FlowTask {
  return { ...task, set: { items: filterExpression({ list, when }) }, metadata: { ...task.metadata, listFilter: { list, when } } };
}

export function listFilterOf(task: FlowTask): ListFilter | undefined {
  const filter = task.metadata?.listFilter as Partial<ListFilter> | undefined;
  if (!filter || !isExpression(filter.list) || !isExpression(filter.when) || !("set" in task) || Object.keys(task.set).length !== 1) return undefined;
  const { list, when } = filter;
  return task.set.items === filterExpression({ list, when }) ? { list, when } : undefined;
}

export function listFilterTask(document: FlowDocument) {
  const name = uniqueName(document, "filter");
  return { name, task: withListFilter({ set: {}, export: exportAs(name) }, { list: "${ [] }", when: "${ true }" }) };
}

/** A wait for a length of time, an hour unless said (F3). */
export function waitTask(document: FlowDocument, duration = "PT1H"): { name: string; task: FlowTask } {
  return { name: uniqueName(document, "wait"), task: { wait: duration } };
}

/** A wait for one event of a type (F3); what came is the step's output. */
export function listenTask(document: FlowDocument, type: string): { name: string; task: FlowTask } {
  const name = uniqueName(document, "waitFor");
  return { name, task: { listen: { to: { one: { with: { type } } } }, export: exportAs(name) } };
}

/** A block whose steps, when one fails, give way to the steps of its catch, which read the error as `$error` (F3). */
export function tryTask(document: FlowDocument): { name: string; task: FlowTask } {
  return { name: uniqueName(document, "tryThis"), task: { try: [], catch: { as: "error", do: [] } } };
}

/** The variables the steps of a `catch` read: the error, and its fields. */
export const errorVariables = (as: string, label: string): Variable[] => [
  { reference: { variable: as, path: [] }, label, schema: { type: "object" } },
  ...(["title", "code", "type", "status", "detail"] as const).map((field): Variable => ({
    reference: { variable: as, path: [field] }, label: `${label} › ${field}`, schema: { type: field === "status" ? "integer" : "string" },
  })),
];

/** Whether a sequence is a path of a Check if: its block draws it beside the others. */
export const isPath = (document: FlowDocument, sequence: string) => Boolean(blockOf(document, sequence));

// ---------------------------------------------------------------------------------------------------------------
// Variables: what each step may read, by where it is (FLW-012, FLW-020).

/** What the checks and the step panel know about a function: its output's schema and its input's. */
export interface FunctionShape { name: string; input: Record<string, unknown>; output: Record<string, unknown>; title?: string }

export interface Variable {
  /** The path to read it, as a chip writes it. */
  reference: Reference;
  /** What a person reads on the chip: "Extract › amount". */
  label: string;
  schema: Record<string, unknown>;
}

/** What a flow's starter gives the steps: the event, or the values asked for when it is run. */
export function starterVariables(document: FlowDocument, eventData?: Record<string, unknown>): Variable[] {
  const found: Variable[] = [];
  const type = document.schedule && "on" in document.schedule ? document.schedule.on?.one?.with?.type : undefined;
  if (type === organizationGoalAddressed) {
    return [{ reference: { variable: "workflow", path: ["input", "goal"] }, label: "Starter › goal", schema: { type: "string" } }];
  }
  if (type) {
    const data = eventData ?? { type: "object" };
    found.push({ reference: { variable: "workflow", path: ["input", 0, "data"] }, label: "Starter", schema: data });
    for (const [field, schema] of Object.entries((data.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      found.push({ reference: { variable: "workflow", path: ["input", 0, "data", field] }, label: `Starter › ${field}`, schema });
    }
    found.push({ reference: { variable: "workflow", path: ["input", 0, "actorid"] }, label: "Starter › actor", schema: { type: "string" } });
    found.push({ reference: { variable: "workflow", path: ["input", 0, "subject"] }, label: "Starter › subject", schema: { type: "string" } });
    return found;
  }
  if (document.schedule && ("cron" in document.schedule || "every" in document.schedule || "after" in document.schedule)) {
    for (const day of ["yesterday", "today", "tomorrow"]) {
      for (const edge of ["start", "end"]) {
        found.push({ reference: { variable: "workflow", path: ["input", "schedule", day, edge] },
          label: `Starter › schedule › ${day} › ${edge}`, schema: { type: "string", format: "date-time" } });
      }
    }
  }
  const schema = (document as { input?: { schema?: { document?: Record<string, unknown> } } }).input?.schema?.document;
  if (startsOnIncomingWebhook(document)) {
    found.push({ reference: { variable: "workflow", path: ["input"] }, label: "Starter", schema: schema ?? { type: "object" } });
    const visitPayload = (current: Record<string, unknown> | undefined, path: string[], depth: number) => {
      if (!current || depth > 2) return;
      for (const [field, value] of Object.entries((current.properties ?? {}) as Record<string, Record<string, unknown>>)) {
        found.push({ reference: { variable: "workflow", path: ["input", ...path, field] }, label: ["Starter", ...path, field].join(" › "), schema: value });
        visitPayload(value, [...path, field], depth + 1);
      }
    };
    visitPayload(schema, [], 1);
    return found;
  }
  for (const [field, value] of Object.entries((schema?.properties ?? {}) as Record<string, Record<string, unknown>>)) {
    found.push({ reference: { variable: "workflow", path: ["input", field] }, label: `Starter › ${field}`, schema: value });
  }
  return found;
}

/**
 * What a call gives, by its function's output schema, or for an AI step whose output is declared in the step itself,
 * by that declaration: an Extract's fields, a Classify's categories, the records of an Ask's list (FLW-013, FLW-016).
 */
export function outputSchemaOf(task: { call: string; with?: Record<string, unknown> }, output: Record<string, unknown>): Record<string, unknown> {
  return declaredOutput(task.call.split(":")[0], task.with ?? {}, output);
}

/** The fields of an output, as chips: the output itself, and its fields one level and two down. */
function outputVariables(name: string, title: string, schema: Record<string, unknown>): Variable[] {
  const found: Variable[] = [{ reference: { variable: "context", path: [name] }, label: title, schema }];
  const visit = (current: Record<string, unknown>, path: string[], depth: number) => {
    if (depth > 2) return;
    for (const [field, value] of Object.entries((current.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      found.push({ reference: { variable: "context", path: [name, ...path, field] }, label: [title, ...path, field].join(" › "), schema: value });
      visit(value, [...path, field], depth + 1);
    }
  };
  visit(schema, [], 1);
  return found;
}

/** The pointer of the sequence a + point is in, and the index of the point. */
export interface Slot { sequence: string; index: number }

/**
 * The variables a step at a slot may read: the starter's, each earlier step's on every path to it, and a loop's item
 * inside the loop. A step inside a path of a Check if or a loop is not on every path to what comes after, so what it
 * gives stays inside.
 */
export function variablesAt(document: FlowDocument, slot: Slot, functions: (name: string) => FunctionShape | undefined, eventData?: Record<string, unknown>): Variable[] {
  const found = [...starterVariables(document, eventData)];
  const visit = (nodes: FlowNode[], sequence: string): boolean => {
    for (const [index, node] of nodes.entries()) {
      if (sequence === slot.sequence && index >= slot.index) return true;
      const inside = (body: FlowNode[], inner: string, extra: Variable[] = []) => {
        if (!slot.sequence.startsWith(inner)) return false;
        found.push(...extra);
        return visit(body, inner);
      };
      if (node.kind === "loop") {
        const each = node.task.for.each ?? "item";
        const at = node.task.for.at ?? "index";
        const listSchema = schemaOfValue(node.task.for.in, found);
        const itemSchema = ((listSchema?.items ?? {}) as Record<string, unknown>);
        const loopVariables: Variable[] = [
          { reference: { variable: each, path: [] }, label: `${node.name} › ${each}`, schema: itemSchema },
          ...Object.entries((itemSchema.properties ?? {}) as Record<string, Record<string, unknown>>).map(([field, schema]): Variable =>
            ({ reference: { variable: each, path: [field] }, label: `${node.name} › ${each} › ${field}`, schema })),
          { reference: { variable: at, path: [] }, label: `${node.name} › ${at}`, schema: { type: "integer" } },
        ];
        if (inside(node.body, node.sequence, loopVariables)) return true;
      } else if (node.kind === "group") {
        if (inside(node.body, node.sequence)) return true;
      } else if (node.kind === "try") {
        if (inside(node.body, node.sequence)) return true;
        if (inside(node.recovery, node.handler, errorVariables(node.as, node.name))) return true;
      } else if (node.kind === "listen" && node.task.export) {
        found.push({ reference: { variable: "context", path: [node.name] }, label: node.name, schema: { type: "array", items: { type: "object", properties: { data: { type: "object" }, subject: { type: "string" }, type: { type: "string" } } } } });
      } else if (node.kind === "branch") {
        for (const path of node.paths) if (inside(path.steps, path.sequence)) return true;
      } else if (node.kind === "call" && node.task.export) {
        const shape = functions(node.function);
        if (shape) found.push(...outputVariables(node.name, shape.title ?? node.name, outputSchemaOf(node.task, shape.output)));
        else found.push({ reference: { variable: "context", path: [node.name] }, label: node.name, schema: {} });
      } else if (node.kind === "set") {
        const filter = listFilterOf(node.task);
        const schema = filter ? { type: "object", properties: { items: schemaOfValue(filter.list, found) ?? { type: "array" } } } : { type: "object" };
        found.push(...outputVariables(node.name, node.name, schema));
      }
    }
    return sequence === slot.sequence;
  };
  visit(readFlow(document), "/do");
  return found;
}

/** The slot a task is at, for asking what it may read. */
export function slotOf(pointer: string): Slot {
  const match = /^(.*)\/(\d+)\/[^/]+$/.exec(pointer);
  return match ? { sequence: match[1], index: Number(match[2]) } : { sequence: "/do", index: 0 };
}

const samePath = (left: Reference, right: Reference) => left.variable === right.variable && left.path.length === right.path.length && left.path.every((part, index) => part === right.path[index]);

/** The schema a value has when it is one chip, from the variables that may be read where it is. */
export function schemaOfValue(value: unknown, variables: Variable[]): Record<string, unknown> | undefined {
  if (!isExpression(value)) return undefined;
  let node: Node;
  try { node = parse(expressionBody(value)); } catch { return undefined; }
  const reference = pathOf(node);
  return reference && variables.find((variable) => samePath(variable.reference, reference))?.schema;
}

/** Whether a reference is to something that may be read where it is: a variable, or a field below one. */
export function isAvailable(reference: Reference, variables: Variable[]) {
  if (["runtime", "task", "input", "output"].includes(reference.variable)) return true;
  if (reference.variable === "workflow" && reference.path[0] !== "input") return true;
  return variables.some((variable) => variable.reference.variable === reference.variable
    && variable.reference.path.length <= reference.path.length
    && variable.reference.path.every((part, index) => part === reference.path[index])
    && (variable.reference.variable !== "context" || variable.reference.path.length >= 1));
}

/** Evaluates a condition on sample values, for a test of the editor's own forms. */
export const holds = (condition: string, variables: Record<string, unknown>) => Boolean(evaluate(parse(expressionBody(condition)), { input: null, variables }));
