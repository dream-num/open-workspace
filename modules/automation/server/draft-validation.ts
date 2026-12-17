import type { FlowDocument } from "@open-workspace/automation-contracts";
import { expressionBody, isExpression, parse, pathOf, references, valueOf, writePath, type Piece, type Reference } from "@open-workspace/automation-contracts/expression";
import { readFlow, slotOf, variablesAt, walk, type Variable } from "@open-workspace/automation-contracts/tree";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { knowledgeGraphCapabilities } from "@open-workspace/core/knowledge";
import type { BusinessIntent } from "./business-constraints.ts";
import type { EventDefinition } from "@open-workspace/core/event";
import type { draftIntent } from "./draft-intent.ts";

type Schema = Record<string, unknown>;

/** Follow the same scope as the editor. Open schemas and computed expressions are left to the flow verifier. */
function lookup(ref: Reference, variables: Variable[], problems: string[]): Schema | undefined {
  const base = variables.find(v => v.reference.variable === ref.variable &&
    v.reference.path.every((part, i) => ref.path[i] === part));
  if (!base) return;
  let schema = base.schema;
  for (const part of ref.path.slice(base.reference.path.length)) {
    if (!schema) return;
    if (schema.type === "array") {
      if (typeof part !== "number") {
        problems.push(`${writePath(ref)} reads a property of an array. Loop over the array itself and read the property on $item.`);
        return;
      }
      schema = schema.items as Schema;
    } else {
      const fields = schema.properties as Record<string, Schema> | undefined;
      if (!fields || !Object.hasOwn(fields, part)) {
        if (schema.additionalProperties === false) problems.push(`${writePath(ref)} does not exist. Choose from ${Object.keys(fields ?? {}).join(", ")}.`);
        return;
      }
      schema = fields[part];
    }
  }
  return schema;
}

// The DSL evaluates whole fields only. Compile simple path chips, never executable fragments inside a literal.
function composeText(text: string, variables: Variable[]) {
  const pieces: Piece[] = [];
  let offset = 0;
  for (const match of text.matchAll(/\$\{([^{}]+)\}/g)) {
    const ref = pathOf(parse(match[1].trim()));
    if (!ref || !variables.some(v => v.reference.variable === ref.variable &&
      v.reference.path.every((part, i) => ref.path[i] === part))) return;
    pieces.push(text.slice(offset, match.index), ref);
    offset = match.index + match[0].length;
  }
  if (offset) return valueOf([...pieces, text.slice(offset)].filter(Boolean));
}

/** Check the built tree, including writes inside branches. A failure is feedback to the planner, never an action. */
export function validateDraft(document: FlowDocument, intent: ReturnType<typeof draftIntent>, entries: Map<string, CatalogEntry>, events: Map<string, EventDefinition>, offered: ReadonlySet<string>, business?: BusinessIntent) {
  const problems: string[] = [];
  const pending = new Set(intent.required);
  if (intent.approvalRequired) pending.add("automation.decision.ask");
  const event = document.schedule?.on?.one?.with.type;
  const data = event ? events.get(event)?.data as Schema : undefined;
  const shape = (name: string) => {
    const entry = entries.get(name.split(":")[0]);
    if (entry) return { name, input: entry.input, output: entry.output as Schema };
  };
  for (const node of walk(readFlow(document))) {
    const variables = variablesAt(document, slotOf(node.pointer), shape, data);
    const check = (value: string) => {
      if (!isExpression(value)) return;
      try {
        const parsed = parse(expressionBody(value));
        const direct = pathOf(parsed);
        if (direct) return lookup(direct, variables, problems);
        for (const ref of references(parsed)) lookup(ref, variables, problems);
      } catch { /* verifyFlow diagnoses malformed expressions. */ }
    };
    if (node.kind === "loop") {
      const source = check(node.task.for.in);
      if (typeof source?.type === "string" && source.type !== "array") problems.push(`Loop ${node.name} needs an array. Choose an array field of the output.`);
    } else if (node.kind === "branch") {
      for (const path of node.paths) if (path.when) check(path.when);
    } else if (node.kind === "call") {
      const id = node.function.split(":")[0];
      const entry = entries.get(id);
      pending.delete(id);
      if (intent.required.size && id.endsWith(".create") && !intent.required.has(id)) {
        problems.push(`${id} creates an unrelated resource. Keep only the requested creation actions.`);
      }
      if (intent.forbidden.has(id)) problems.push(`Remove ${id}. The request explicitly excludes this operation.`);
      if (entry && entry.effect !== "none") {
        if (intent.readOnly) problems.push(`${id} has side effects. Keep the requested flow read-only.`);
        else if (!offered.has(id)) problems.push(`${id} changes state outside the proposed catalog. Use only listed actions.`);
      }
      const input = "with" in node.task ? node.task.with ?? {} : {};
      if (id === knowledgeGraphCapabilities.context.id) {
        // A label occurring in a prompt is never sufficient evidence for a graph ID.
        for (const [key, resolved] of [["entity", business?.entity], ["type", business?.term?.id]] as const) {
          const value = input[key];
          if (value !== undefined && !isExpression(value) && value !== resolved) {
            problems.push("Use query for a display name. Only the server can resolve graph identifiers.");
          }
        }
      }
      for (const [field, value] of Object.entries(input)) {
        if (typeof value !== "string" || !value.includes("${")) continue;
        if (id.startsWith("automation.ai.") && ["prompt", "instructions", "question"].includes(field)) {
          problems.push(`Keep instructions in ${field} static. Pass the referenced data separately as material or text.`);
          continue;
        }
        if (!isExpression(value) || /^\s*\$\{[^{}]*\}[\s\S]*\$\{/.test(value)) {
          let compiled;
          try { compiled = composeText(value, variables); } catch { /* Ask for an unambiguous binding below. */ }
          if (!compiled) {
            problems.push(`${node.name}.${field} contains unresolved expressions. Use one whole-field expression and visible variables.`);
            continue;
          }
          input[field] = compiled;
        }
        const bound = input[field] as string;
        // Some plans omit the event envelope. Only bind a single field declared by this specific starter.
        const shorthand = /^\$\{\s*\$workflow\.input(?:\[0\])?\.(?:data\.)?(\w+)\s*\}$/.exec(bound);
        if (shorthand && !["actorid", "subject"].includes(shorthand[1]) && data?.properties && Object.hasOwn(data.properties, shorthand[1]) &&
            variables.some(v => v.reference.variable === "workflow" && v.reference.path[2] === "data")) {
          input[field] = valueOf([{ variable: "workflow", path: ["input", 0, "data", shorthand[1]] }]);
        }
        check(input[field] as string);
      }
    }
  }
  if (pending.delete("automation.decision.ask")) problems.unshift("Collect the requested human approval with automation.decision.ask. AI cannot approve for a person.");
  for (const id of pending) problems.unshift(`The requested creation is missing. Use ${id} for the requested resource and remove substitute actions.`);
  return problems;
}
