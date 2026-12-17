import { WorkspaceError } from "@open-workspace/core/errors";
import type { GenerateInput } from "./models.ts";

// A working set for a 16K deployment, leaving space for instructions, schemas and the answer.
// Larger advertised windows still pay prefill latency. The broker checks the whole request again.
export const materialBudget = 6_000;

function tokenUnits(char: string) {
  const code = char.codePointAt(0)!;
  if (code > 0xffff) return 12;
  if (code > 127) return 5;
  return code <= 32 || /[a-zA-Z]/.test(char) ? 1 : 2;
}

/** Estimate mixed-language input without assuming four characters per token for non-English text. */
export function textCost(text: string) {
  let units = 0;
  for (const char of text) units += tokenUnits(char);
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
  let start = 0;
  let boundary = 0;
  let used = 0;
  let index = 0;
  const capacity = 3 * limit;
  for (const char of text) {
    const size = tokenUnits(char);
    if (used + size > capacity && index > start) {
      // Prefer the last complete sentence or paragraph in the second half of this window.
      const end = boundary > start ? boundary : index;
      parts.push(text.slice(start, end));
      start = end;
      used = textCost(text.slice(start, index)) * 3;
    }
    index += char.length;
    used += size;
    if (used >= capacity / 2 && /[\n.!?\u3002\uff01\uff1f]/u.test(char)) boundary = index;
  }
  if (start < text.length || !parts.length) parts.push(text.slice(start));
  return parts;
}

/**
 * Fold consecutive, byte-identical complete sentences for summaries. Keep the multiplicity
 * and the exact tail. Never use this representation for edits or verbatim reads.
 */
export function compactEvidence(text: string): string {
  return repeatedSentences(text, (sentence, copies) => {
    const folded = sentence + " [" + copies + " identical occurrences]";
    return copies > 1 && folded.length < sentence.length * copies ? folded : sentence.repeat(copies);
  });
}

/** Sample a long run of identical sentences without inserting counts into the document.
 * Validate every local suggestion against the complete, unmodified passage. */
export function proofreadingSample(text: string) {
  return repeatedSentences(text, (sentence, copies) =>
    copies > 3 ? sentence : sentence.repeat(copies));
}

function repeatedSentences(text: string, render: (sentence: string, copies: number) => string) {
  if (text.length < 80) return text;
  const pieces: string[] = [];
  let start = 0;
  let prior = "";
  let copies = 0;
  function flush() {
    if (copies) pieces.push(render(prior, copies));
  }
  for (const boundary of text.matchAll(/[.!?](?:\s+|$)|[\n\u3002\uff01\uff1f]\s*/gu)) {
    const end = boundary.index + boundary[0].length;
    const sentence = text.slice(start, end);
    if (prior !== sentence) {
      flush();
      prior = sentence;
      copies = 0;
    }
    copies++;
    start = end;
  }
  flush();
  return pieces.join("") + text.slice(start);
}

/** Copy editing must not silently introduce, remove, reorder or change quantities. */
export function preservesFigures(before: string, after: string) {
  const figures = (text: string) => text.normalize("NFKC").match(/[+\-\u2212]?\p{Nd}+(?:[.,:/-]\p{Nd}+)*(?:%|\u2030|\u4e07|\u4ebf)?/gu) ?? [];
  const original = figures(before);
  const edited = figures(after);
  return original.length === edited.length && original.every((value, index) => value === edited[index]);
}

/** For evidence-only uses, allocate space across sources before serializing. Preserve the source index. */
export function excerpts(values: readonly string[], query = "", limit = materialBudget) {
  if (values.reduce((total, value) => total + textCost(value), 0) <= limit) return values;
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}|[\u3400-\u9fff]{2}/g))].slice(0, 32);
  const size = Math.max(8, Math.floor(limit / values.length) - textCost("[excerpt] "));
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
