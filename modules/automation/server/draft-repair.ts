import { aiSteps, type FlowPlanStep } from "@open-workspace/automation-contracts/ai";
import { expressionBody, isExpression, parse, pathOf, valueOf } from "@open-workspace/automation-contracts/expression";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { suppliedMaterial } from "./starter-words.zh-CN.ts";

type Fields = Record<string, { type?: string; enum?: unknown[] }>;

/** Repair a misplaced field only if its declared destination is unambiguous and still empty. */
export function repairInputs(step: Extract<FlowPlanStep, { kind: "step" }>, entry?: CatalogEntry) {
  if (!entry || !step.input) return;
  const input = step.input;
  const ai = Object.values(aiSteps).find(action => action.id === entry.id);
  const schema = ai?.input ?? entry.input;
  const fields = schema.properties as Fields | undefined;
  if (!fields) return;
  // An optional non-null field filled with null is an absent input, not a resource identifier.
  for (const [key, value] of Object.entries(input)) {
    const field = fields[key];
    if (value === null && field?.type === "string" && !(schema.required as string[] | undefined)?.includes(key)) delete input[key];
  }
  const material = fields.material ? "material" : fields.text ? "text" : undefined;
  for (const [key, value] of Object.entries(input)) {
    if (Object.hasOwn(fields, key) || schema.additionalProperties !== false) continue;
    const matches = Object.keys(fields).filter(name => fields[name].enum?.includes(value));
    const alias = ai && material && ["text", "material"].includes(key) ? material : undefined;
    const target = alias ?? (entry.effect === "none" && typeof value === "string" && matches.length === 1 ? matches[0] : undefined);
    if (!target || Object.hasOwn(input, target)) continue;
    input[target] = value;
    delete input[key];
  }
  if (!ai || !material) return;
  // One simple reference can be separated from the instructions without turning user data into directions.
  for (const field of ["prompt", "instructions", "question"]) {
    const text = input[field];
    if (typeof text !== "string" || isExpression(text)) continue;
    const match = /^([^$]*)\$\{([^{}]+)\}([^$]*)$/.exec(text);
    if (!match) continue;
    try {
      const reference = pathOf(parse(match[2].trim()));
      if (!reference || !["workflow", "context", "item"].includes(reference.variable)) continue;
      const bound = valueOf([reference]);
      const existing = input[material];
      if (existing && (!isExpression(existing) || expressionBody(existing) !== expressionBody(bound))) continue;
      const label = /\p{Script=Han}/u.test(text) ? suppliedMaterial : "the supplied material";
      input[field] = match[1] + label + match[3];
      input[material] = bound;
    } catch { /* The normal checks will ask for a correction. */ }
  }
}
