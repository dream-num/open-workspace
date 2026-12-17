import type { EventDefinition } from "@open-workspace/core/event";
import { expressionBody, isExpression, parse, pathOf, valueOf, writePath, type Piece, type Reference } from "@open-workspace/automation-contracts/expression";

// This notation is confined to generation. Saved flows use the editor's ordinary
// variable chips and expressions, including inside nested paths and loops.
export const expressionInstructions = [
  'Bind dynamic values to real fields. For input named city use {"$path":"input.city"}. For event field code use {"$path":"event.code"}. For the result of a step named inspect use {"$path":"inspect"} or {"$path":"inspect.title"} for its title. Use {"$path":"item.field"} within a loop. Replace these identifiers with actual declared names.',
  'For a structured result going into a string use {"$path":"inspect","as":"text"}. Compose labels and fields as {"$text":["Label: ",{"$path":"inspect.title"}]}. Never place a reference inside quotation marks as plain text.',
  'Use {"left":{"$path":"inspect.title"},"op":"eq","right":"literal"} for checkIf.when. Operators: eq, ne, gt, gte, lt, lte, contains, notEmpty (omit right). For forEach.in use a reference to an array. Keep dynamic inputs distinct from static AI instructions.',
].join("\n");

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const operators = { eq: "==", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

/** Compile only reserved, whole-field objects. Literal objects and existing expressions remain compatible. */
export function compileReferences(plan: unknown, maxDepth: number, events: ReadonlyMap<string, EventDefinition>, description: string): string[] {
  if (!object(plan) || !object(plan.starter)) return [];
  const starter = plan.starter;
  const problems: string[] = [];
  const inputs = new Set(Array.isArray(starter.values) ? starter.values.filter(object).map(value => value.name) : []);

  const event = typeof starter.event === "string" ? events.get(starter.event) : undefined;
  const fields = event?.data?.properties;
  const declared = (key: string) => !fields || !Object.keys(fields).length || Object.hasOwn(fields, key);
  function visit(steps: unknown, prior: Map<string, number>, loop: boolean, depth: number) {
    if (!Array.isArray(steps)) return;
    if (depth > maxDepth) {
      problems.push("The plan nests too many paths.");
      return;
    }
    const visible = new Map(prior);
    function path(spec: unknown): Reference | undefined {
      if (!object(spec) || typeof spec.$path !== "string" || Object.keys(spec).some(key => key !== "$path")) return;
      // Some providers use the editor's full path inside a chip. Parse a path,
      // never a filter, interpolation, operator or expression supplied as a path.
      let route = spec.$path.trim();
      if (route.startsWith("$")) {
        try {
          const direct = pathOf(parse(isExpression(route) ? expressionBody(route) : route));
          if (!direct) return;
          const [first, index, data, ...rest] = direct.path;
          if (direct.variable === "workflow" && first === "input") {
            route = index === 0 && data === "data" ? ["event", ...rest].join(".") : direct.path.join(".");
          } else if (direct.variable === "context" || direct.variable === "item") {
            route = [direct.variable, ...direct.path].join(".");
          } else return;
        } catch { return; }
      }
      const [source, ...parts] = route.split(".");
      if (parts.some(key => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || ["__proto__", "constructor", "prototype"].includes(key))) return;
      if (source === "input" && starter.kind === "manual" && inputs.has(parts[0])) return { variable: "workflow", path: ["input", ...parts] };
      if (source === "event" && starter.kind === "event" && parts.length) {
        if (parts[0] === "data" && !declared("data")) parts.shift();
        if (!parts.length || !declared(parts[0])) return;
        return { variable: "workflow", path: ["input", 0, "data", ...parts] };
      }
      if (source === "item" && loop) return { variable: "item", path: parts };
      if (source === "step" || source === "context") {
        if (visible.get(parts[0]) === 1) return { variable: "context", path: parts };
        return;
      }
      if (source !== "input" && source !== "event" && source !== "item" && visible.get(source) === 1) {
        return { variable: "context", path: [source, ...parts] };
      }
    }
    // Some providers spell chips like template tags. Accept paths only, in the
    // same lexical scope as typed chips. Text supplied by the user stays literal.
    function template(value: string) {
      const pieces: Piece[] = [];
      let offset = 0;
      for (const match of value.matchAll(/\{\{([^{}]*)\}\}/g)) {
        if (description.includes(match[0])) continue;
        const ref = path({ $path: match[1].trim() });
        if (!ref || value.includes("${")) return;
        pieces.push(value.slice(offset, match.index), ref);
        offset = match.index + match[0].length;
      }
      if (!offset) return value;
      return valueOf([...pieces, value.slice(offset)].filter(Boolean));
    }
    function field(value: unknown, level = 0): unknown {
      if (level > maxDepth) return;
      if (Array.isArray(value)) {
        const items = value.map(item => field(item, level + 1));
        if (!items.includes(undefined)) return items;
        return;
      }
      if (typeof value === "string" && value.includes("{{")) return template(value);
      if (!object(value)) return value;
      if (Object.hasOwn(value, "$text")) {
        if (Object.keys(value).length !== 1 || !Array.isArray(value.$text)) return;
        const pieces = value.$text.map(piece => typeof piece === "string" ? piece : path(piece));
        if (pieces.some(piece => typeof piece === "object") && pieces.every(piece => piece !== undefined)) return valueOf(pieces);
        return;
      }
      if (!Object.hasOwn(value, "$path")) {
        const fields = Object.entries(value).map(([key, item]) => [key, field(item, level + 1)] as const);
        if (fields.every(([, item]) => item !== undefined)) return Object.fromEntries(fields);
        return;
      }
      const { as, ...spec } = value;
      const ref = path(spec);
      if (!ref) return;
      if (as === "text") return "${ " + writePath(ref) + " | tostring }";
      if (as === undefined) return valueOf([ref]);
    }
    function condition(spec: Fields) {
      if (Object.keys(spec).some(key => !["left", "op", "right"].includes(key))) return;
      const ref = path(spec.left);
      if (!ref || typeof spec.op !== "string") return;
      const left = writePath(ref);
      if (spec.op === "notEmpty" && !Object.hasOwn(spec, "right")) return left + " | length > 0";
      const other = path(spec.right);
      const right = other ? writePath(other) : ["number", "string", "boolean"].includes(typeof spec.right) ? JSON.stringify(spec.right) : undefined;
      if (right === undefined) return;
      if (spec.op === "contains") return left + " | contains(" + right + ")";
      if (Object.hasOwn(operators, spec.op)) return [left, operators[spec.op as keyof typeof operators], right].join(" ");
    }
    for (const step of steps) {
      if (!object(step)) continue;
      if (step.kind === "step") {
        if (object(step.input)) {
          for (const [key, value] of Object.entries(step.input)) {
            const compiled = field(value);
            if (compiled === undefined) {
              const sources = [...visible].filter(([, count]) => count === 1).map(([name]) => name);
              if (starter.kind === "event") sources.push("event");
              if (inputs.size) sources.push("input");
              if (loop) sources.push("item");
              problems.push("Invalid binding for " + key + ". Use only a declared field from these visible sources: " + (sources.join(", ") || "none") + ".");
            } else step.input[key] = compiled;
          }
        }
        if (typeof step.name === "string") visible.set(step.name, (visible.get(step.name) ?? 0) + 1);
      } else if (step.kind === "checkIf") {
        if (object(step.when)) {
          const expression = condition(step.when);
          if (!expression) problems.push("Use a supported comparison of a visible field and a literal or field.");
          else step.when = expression;
        }
        for (const branch of [step.yes, step.otherwise]) if (object(branch)) visit(branch.steps, visible, loop, depth + 1);
      } else if (step.kind === "forEach") {
        if (object(step.in)) {
          const ref = path(step.in);
          if (!ref) problems.push("A loop needs a visible array reference.");
          else step.in = valueOf([ref]);
        }
        visit(step.steps, visible, true, depth + 1);
      }
    }
  }
  visit(plan.steps, new Map(), false, 1);
  return problems;
}
