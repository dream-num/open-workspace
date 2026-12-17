import type { FlowDocument } from "@open-workspace/automation-contracts";
import { expressionBody, isExpression, parse, pathOf, references, valueOf, writePath, type Piece, type Reference } from "@open-workspace/automation-contracts/expression";
import { isAvailable, readFlow, slotOf, variablesAt, walk, type Variable } from "@open-workspace/automation-contracts/tree";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { knowledgeGraphCapabilities } from "@open-workspace/core/knowledge";
import type { BusinessIntent } from "./business-constraints.ts";
import type { EventDefinition } from "@open-workspace/core/event";
import type { draftIntent } from "./draft-intent.ts";

type Schema = Record<string, unknown>;

/** Follow the same scope as the editor. Open schemas and computed expressions are left to the flow verifier. */
function lookup(ref: Reference, variables: Variable[], problems: string[]): Schema | undefined {
  if (!isAvailable(ref, variables)) {
    problems.push(`${writePath(ref)} is unavailable on this path. Use a declared input or an earlier step in the same scope.`);
    return;
  }
  const base = variables.findLast(v => v.reference.variable === ref.variable &&
    v.reference.path.every((part, i) => ref.path[i] === part));
  if (!base) return;
  let schema = base.schema;
  for (const part of ref.path.slice(base.reference.path.length)) {
    if (!schema) return;
    if (["string", "number", "integer", "boolean", "null"].includes(String(schema.type))) {
      problems.push(`${writePath(ref)} reads a field of a scalar value. Use the value directly.`);
      return;
    }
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
export function validateDraft(document: FlowDocument, intent: ReturnType<typeof draftIntent>, entries: Map<string, CatalogEntry>, events: Map<string, EventDefinition>, offered: ReadonlySet<string>, business?: BusinessIntent, historical = false) {
  const problems: string[] = [];
  const effects: string[] = [];
  const hostPattern = /https?:\/\/[^\s"'\\/{}]+/gi;
  const hosts = new Set(Array.from(intent.description.matchAll(hostPattern), match => match[0].toLowerCase()));
  const pending = new Set(intent.required);
  if (intent.approvalRequired) pending.add("automation.decision.ask");
  const event = document.schedule?.on?.one?.with.type;
  const data = event ? events.get(event)?.data as Schema : undefined;
  const shape = (name: string) => {
    const entry = entries.get(name.split(":")[0]);
    if (entry) return { name, input: entry.input, output: entry.output as Schema };
  };
  // Build data dependencies from parsed references, never text matches. Carry the
  // source of loop items through nested actions but never grant scope through an edge.
  // Only the scoped root needs transitive reachability, not a copy of every ancestor at each step.
  const grounded = new Set<string>();
  const loops = new Map<string, boolean>();
  let root: string | undefined;
  for (const node of walk(readFlow(document))) {
    let usesEvidence = false;
    const variables = variablesAt(document, slotOf(node.pointer), shape, data);
    const check = (value: string) => {
      if (!isExpression(value)) return;
      try {
        const parsed = parse(expressionBody(value));
        const direct = pathOf(parsed);
        let schema: Schema | undefined;
        for (const ref of direct ? [direct] : references(parsed)) {
          schema = lookup(ref, variables, problems);
          if (ref.variable === "context" && typeof ref.path[0] === "string") {
            if (grounded.has(ref.path[0])) usesEvidence = true;
          } else if (ref.variable === "item") {
            const loop = [...loops.keys()].findLast(prefix => node.pointer.startsWith(prefix + "/"));
            if (loop && loops.get(loop)) usesEvidence = true;
          }
        }
        if (direct) return schema;
      } catch { /* verifyFlow diagnoses malformed expressions. */ }
    };
    if (node.kind === "loop") {
      const source = check(node.task.for.in);
      loops.set(node.sequence, usesEvidence);
      if (typeof source?.type === "string" && source.type !== "array") problems.push(`Loop ${node.name} needs an array. Choose an array field of the output.`);
    } else if (node.kind === "branch") {
      for (const path of node.paths) if (path.when) check(path.when);
    } else if (node.kind === "call") {
      const id = node.function.split(":")[0];
      const entry = entries.get(id);
      pending.delete(id);
      if (intent.required.size && id.endsWith(".create") && !intent.required.has(id)) {
        effects.push(`${id} creates an unrelated resource. Keep only the requested creation actions.`);
      }
      if (intent.forbidden.has(id)) effects.push(`Remove ${id}. The request explicitly excludes this operation.`);
      if (entry && entry.effect !== "none") {
        if (intent.readOnly) effects.push(`${id} has side effects. Keep the requested flow read-only.`);
        else if (!offered.has(id)) effects.push(`${id} changes state outside the proposed catalog. Use only listed actions.`);
      }
      const input = "with" in node.task ? node.task.with ?? {} : {};
      if (intent.requirePerson && id === "automation.decision.ask") input.requirePerson = true;
      if (id === knowledgeGraphCapabilities.context.id) {
        // A label occurring in a prompt is never sufficient evidence for a graph ID.
        for (const [key, resolved] of [["entity", business?.entity], ["type", business?.term?.id]] as const) {
          const value = input[key];
          if (value !== undefined && !isExpression(value) && value !== resolved) {
            problems.push("Use query for a display name. Only the server can resolve graph identifiers.");
          }
        }
      }
      function bind(value: unknown, field: string): unknown {
        if (Array.isArray(value)) return value.map((item, index) => bind(item, field + "." + index));
        if (value && typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bind(item, field + "." + key)]));
        }
        if (typeof value !== "string") return value;
        for (const match of value.matchAll(/\{\{[^{}]*\}\}/g)) {
          if (!intent.description.includes(match[0])) problems.push("Unbound template in " + field + ". Use declared fields for dynamic content.");
        }
        for (const match of value.matchAll(hostPattern)) {
          if (!hosts.has(match[0].toLowerCase())) {
            problems.push("Never construct a link with an invented host. Use the link returned by an earlier step.");
          }
        }
        if (!value.includes("${")) return value;
        if (id.startsWith("automation.ai.") && ["prompt", "instructions", "question"].includes(field)) {
          problems.push("Keep AI instructions static. Pass the referenced data separately as material or text.");
          return value;
        }
        let bound = value;
        if (!isExpression(value) || /^\s*\$\{[^{}]*\}[\s\S]*\$\{/.test(value)) {
          let compiled;
          try { compiled = composeText(value, variables); } catch { /* Ask for an unambiguous binding below. */ }
          if (!compiled) {
            problems.push(node.name + "." + field + " contains unresolved expressions. Use one whole-field expression and visible variables.");
            return value;
          }
          bound = compiled;
        }
        // Only repair a missing envelope for fields on this event, never a different event or a manual input.
        const shorthand = /^\$\{\s*\$workflow\.input(?:\[0\])?\.(?:data\.)?(\w+)\s*\}$/.exec(bound);
        if (shorthand && !["actorid", "subject"].includes(shorthand[1]) && data?.properties && Object.hasOwn(data.properties, shorthand[1]) &&
            variables.some(v => v.reference.variable === "workflow" && v.reference.path[2] === "data")) {
          bound = valueOf([{ variable: "workflow", path: ["input", 0, "data", shorthand[1]] }]);
        }
        const schema = check(bound);
        const material = id.startsWith("automation.ai.") && ["text", "material"].includes(field);
        if (schema && (material || (id === "automation.decision.ask" && field === "message")) &&
            ["object", "array", "number", "integer", "boolean"].includes(String(schema.type))) {
          return "${ " + expressionBody(bound) + " | tostring }";
        }
        return bound;
      }
      for (const [key, value] of Object.entries(input)) input[key] = bind(value, key);
      if (usesEvidence) grounded.add(node.name);
      if (!root && (historical || (business?.lookup && id === knowledgeGraphCapabilities.context.id))) {
        root = node.name;
        grounded.add(root);
      } else if (root && !usesEvidence) {
        if (id.startsWith("automation.ai.")) problems.push("Use the scoped lookup result as AI material. Do not supply unrelated evidence.");
        if (entry?.effect === "none" && (historical || /\.(list|search|list[A-Z]\w*)$/.test(id)) && !id.startsWith("automation.ai.")) {
          problems.push("Use the relations of the first graph read. Do not independently search or list unrelated records.");
        }
      }
    }
  }
  if (pending.delete("automation.decision.ask")) effects.unshift("Collect the requested human approval with automation.decision.ask. AI cannot approve for a person.");
  for (const id of pending) effects.unshift(`The requested creation is missing. Use ${id} for the requested resource and remove substitute actions.`);
  return { problems: [...effects, ...problems], reason: effects.length ? "effects" as const : "binding" as const };
}
