import { WorkspaceError } from "@open-workspace/core/errors";
import type { GenerateInput } from "./models.ts";

// A working set for a 16K deployment, leaving space for instructions, schemas and the answer.
// Larger advertised windows still pay prefill latency. The broker checks the whole request again.
export const materialBudget = 6_000;

/** Estimate mixed-language input without assuming four characters per token for non-English text. */
export function textCost(text: string) {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    units += code > 0xffff ? 12 : code > 127 ? 5 : code <= 32 || /[a-zA-Z]/.test(char) ? 1 : 2;
  }
  return Math.ceil(units / 3);
}

export function requestCost(input: Pick<GenerateInput, "messages" | "tools" | "output">) {
  let cost = 128 + 32 * (input.messages.length + (input.tools?.length ?? 0));
  // Base64 is transported, not tokenized. Charge an image allowance separately.
  for (const message of input.messages) {
    if (typeof message.content === "string") cost += textCost(message.content);
    else for (const part of message.content) cost += part.type === "image" ? 1536 : textCost(JSON.stringify(part));
  }
  if (input.tools) cost += textCost(JSON.stringify(input.tools));
  if (input.output) cost += textCost(JSON.stringify(input.output));
  return cost;
}

/** Sequential consumers retain order and the identity of each complete record. */
export function modelBatches<T>(records: readonly T[], limit = materialBudget, describe: (record: T) => string = JSON.stringify): T[][] {
  const batches: T[][] = [];
  let group: T[] = [];
  let used = 0;
  for (const record of records) {
    const size = textCost(describe(record)) + 1;
    if (group.length && used + size > limit) {
      batches.push(group);
      group = [];
      used = 0;
    }
    if (size > limit) throw new WorkspaceError("invalid_input", "A single record exceeds the model input budget. Select a smaller range or excerpt.");
    group.push(record);
    used += size;
  }
  if (group.length) batches.push(group);
  return batches;
}

/** Split prose only, never serialized objects, addresses or tool call pairs. */
export function textParts(text: string, limit = materialBudget): string[] {
  const parts: string[] = [];
  let part = "";
  let used = 0;
  for (const char of text) {
    const size = textCost(char);
    if (used + size > limit && part) {
      parts.push(part);
      part = "";
      used = 0;
    }
    part += char;
    used += size;
  }
  if (part || !parts.length) parts.push(part);
  return parts;
}

/** For evidence-only uses, allocate space across sources before serializing. Preserve the source index. */
export function excerpts(values: readonly string[], query = "", limit = materialBudget) {
  if (values.reduce((total, value) => total + textCost(value), 0) <= limit) return values;
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}|[\u3400-\u9fff]{2}/g))].slice(0, 32);
  const size = Math.max(8, Math.floor(limit / values.length) - 6);
  return values.map(value => {
    if (textCost(value) <= size) return value;
    const parts = textParts(value, size);
    let best = parts[0];
    let score = 0;
    for (const part of parts) {
      const lower = part.toLowerCase();
      const matches = terms.filter(term => lower.includes(term)).length;
      if (matches > score) {
        best = part;
        score = matches;
      }
    }
    return "[excerpt] " + best;
  });
}
