import type { FlowDocument, FlowTask, FlowTasks } from "@open-workspace/automation-contracts";
import { connectionStepIds } from "@open-workspace/automation-contracts/connections";
import { TABLE_RECORD_ADDED, tableSteps } from "@open-workspace/automation-contracts/tables";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { expressionBody, isExpression, parse, references } from "@open-workspace/automation-contracts/expression";
import { taskPointer } from "@open-workspace/automation-contracts/tree";
import { parseFunction } from "./verify.ts";

/*
 * The kinds of data a step would send through an outside connection (X6; AGF-013, AGF-015). A kind is where the data
 * comes from, which a definition says without being run: every value a step sends is a literal the author wrote, or
 * an expression over earlier steps' outputs, the starter's event or input, and the items of the loops around it. So
 * the kinds are read from the expressions: the module of each step or event they read (`drive`, `mail`, `chat`),
 * `input` for what a person gave when starting a run, `outside` for what another connection answered, and
 * `workspace` where the origin cannot be told. What the author typed into the step is no kind: it is the flow's own.
 */

type Loop = { each: string; at: string; in: string };
const entryOf = (entry: Record<string, FlowTask>): [string, FlowTask] => { const [name] = Object.keys(entry); return [name, entry[name]]; };
/** Variables that carry nothing of the workspace's data. */
const PLAIN = new Set(["runtime", "secrets", "task", "env"]);
const DEPTH = 8;

export function dataKinds(definition: FlowDocument, pointer: string, value: unknown): string[] {
  const names = new Map<string, FlowTask>();
  let around: Loop[] = [];
  const index = (tasks: FlowTasks, sequence: string, loops: Loop[]) => {
    for (const [position, entry] of tasks.entries()) {
      if (!entry || typeof entry !== "object") continue;
      const [name, task] = entryOf(entry);
      if (!name || !task || typeof task !== "object") continue;
      names.set(name, task);
      const at = taskPointer(sequence, position, name);
      if (at === pointer) around = loops;
      const loop = "for" in task ? (task as { for: { in: string; each?: string; at?: string } }).for : undefined;
      const inner = loop ? [...loops, { each: loop.each ?? "item", at: loop.at ?? "index", in: loop.in }] : loops;
      if ("do" in task && Array.isArray((task as { do: FlowTasks }).do)) index((task as { do: FlowTasks }).do, `${at}/do`, inner);
    }
  };
  index(Array.isArray(definition.do) ? definition.do : [], "/do", []);

  const schedule = definition.schedule as { on?: { one?: { with?: { type?: unknown } } } } | undefined;
  const starterType = schedule?.on?.one?.with?.type;
  // A table's records are a spreadsheet's data (F4); incoming webhook payloads originate outside the workspace (BP52 Step C).
  const starter = startsOnIncomingWebhook(definition) ? "outside" : starterType === TABLE_RECORD_ADDED ? "office" : typeof starterType === "string" ? starterType.split(".")[0] : definition.schedule ? "workspace" : "input";
  const found = new Set<string>();

  const ofExpression = (source: string, loops: Loop[], depth: number) => {
    let read;
    try { read = references(parse(expressionBody(source))); } catch { found.add("workspace"); return; }
    for (const reference of read) {
      const { variable, path } = reference;
      if (PLAIN.has(variable)) continue;
      if (variable === "workflow") {
        if (path[0] === undefined || path[0] === "input") found.add(starter);
        continue;
      }
      if (variable === "input") { found.add(starter); continue; }
      if (variable === "context") {
        const task = typeof path[0] === "string" ? names.get(path[0]) : undefined;
        if (!task) { found.add("workspace"); continue; }
        if ("call" in task) {
          const parsed = parseFunction((task as { call: string }).call);
          found.add(!parsed ? "workspace" : connectionStepIds.includes(parsed.id) ? "outside" : parsed.id === tableSteps.find.id ? "office" : parsed.id.split(".")[0]);
        } else if ("set" in task && depth < DEPTH) ofValue((task as { set: unknown }).set, [], depth + 1);
        else found.add("workspace");
        continue;
      }
      const loop = [...loops].reverse().find((entry) => entry.each === variable || entry.at === variable);
      if (!loop) { found.add("workspace"); continue; }
      // A loop's index is a number of the flow's own; its item is of the list it goes through.
      if (loop.each === variable && depth < DEPTH) ofValue(loop.in, loops.slice(0, loops.indexOf(loop)), depth + 1);
    }
  };
  const ofValue = (current: unknown, loops: Loop[], depth: number) => {
    if (typeof current === "string") {
      if (isExpression(current)) ofExpression(current, loops, depth);
      // W7's placeholders read the event that started the run.
      else if (/\{\{\s*event[.\s}]/.test(current)) found.add(starter);
      return;
    }
    if (Array.isArray(current)) { for (const item of current) ofValue(item, loops, depth); return; }
    if (current !== null && typeof current === "object") for (const item of Object.values(current)) ofValue(item, loops, depth);
  };
  ofValue(value, around, 0);
  return [...found].sort();
}

/** The kinds among `kinds` that a list of allowed kinds does not take; `*` takes every kind. */
export const notAllowed = (kinds: readonly string[], allowed: readonly string[]) => allowed.includes("*") ? [] : kinds.filter((kind) => !allowed.includes(kind));
