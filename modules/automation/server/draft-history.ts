import type { FlowDocument } from "@open-workspace/automation-contracts";
import { isExpression } from "@open-workspace/automation-contracts/expression";
import { readFlow, walk } from "@open-workspace/automation-contracts/tree";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { isPlainDate } from "@open-workspace/core/file-query";
import { knowledgeBitemporalCapabilities, knowledgeCapabilities, knowledgeGraphCapabilities } from "@open-workspace/core/knowledge";
import { clarify } from "./draft-clarification.ts";
import type { draftIntent } from "./draft-intent.ts";
import { factRequest, historyChange, knowledgeRequest, knownDate, outsideChange, quotedMaterial, validDate } from "./starter-words.zh-CN.ts";

const facts = knowledgeBitemporalCapabilities.listFacts.id;
const graph = knowledgeGraphCapabilities;
const reads = new Set<string>([facts, knowledgeCapabilities.search.id, graph.search.id, graph.entity.id, graph.related.id, graph.answer.id]);

function dateIn(text: string, ...patterns: RegExp[]) {
  const dates = new Set<string>();
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) {
    const day = match[1] ?? match[2];
    // Never silently turn a time of day into the end of that day.
    if (!isPlainDate(day) || /^(?:T\d|\d|\s+\d{1,2}:)/.test(text.slice(match.index + match[0].length))) clarify("history");
    dates.add(day);
  }
  if (dates.size > 1) clarify("history");
  return [...dates][0];
}

/** A single explicit knowledge window belongs to the request. The model neither selects the
 * observation cutoff nor fills in an omitted axis. Knowledge resolves defaults at run time. */
export function historicalRead(intent: ReturnType<typeof draftIntent>, entries: CatalogEntry[]) {
  const text = intent.description.replace(quotedMaterial, " ");
  if (!knowledgeRequest.test(text) && !/\b(?:knowledge|facts?|asOf|knownAt)\b/i.test(text)) return;
  const knownAt = dateIn(text, knownDate, /\b(?:knownAt|(?:as )?known (?:on|at|by))\s*[:=]?\s*(\d{4}-\d{1,2}-\d{1,2})/gi);
  const asOf = dateIn(text, validDate, /\b(?:as\s*of|valid (?:on|at))\s*[:=]?\s*(\d{4}-\d{1,2}-\d{1,2})/gi);
  if (!asOf && !knownAt) return;
  // A historical sample cannot establish that it is safe to act now. The outside
  // projection has current observations only. Never fall back to the live graph.
  if (outsideChange.test(text) || /\b(?:external|outside)\b/i.test(text) ||
      intent.approvalRequired || intent.required.size || intent.actions.some(part =>
        historyChange.test(part) || /\b(?:create|send|delete|update|publish|share|notify|modify)\b/i.test(part))) clarify("history");
  const quoted = Array.from(intent.description.matchAll(quotedMaterial), match => match[0].slice(1, -1).trim());
  // A single search phrase is evidence for a full-text lookup. Exact key,
  // type and property restrictions require separate evidence in the request.
  const phrase = quoted.length === 1 && quoted[0] ? quoted[0] : undefined;
  const needsFacts = factRequest.test(text) || /\bfacts?\b/i.test(text);
  const available = new Set<string>();
  for (const entry of entries) {
    if (!reads.has(entry.id) || entry.effect !== "none" || (needsFacts && entry.id !== facts)) continue;
    available.add(entry.id);
    intent.priority.set(entry.id, 500);
  }
  if (!available.size) clarify("action");
  intent.readOnly = true;
  const window = { ...(asOf && { asOf }), ...(knownAt && { knownAt }) };
  return {
    available,
    guidance: "Start with a historical knowledge read. Use search words for the subject, never a guessed ID. The server applies " +
      JSON.stringify(window) + " to every knowledge read. Use only that evidence for any requested summary.",
    bind(document: FlowDocument): string[] {
      const nodes = walk(readFlow(document));
      let first = true;
      for (const node of nodes) {
        const root = first;
        first = false;
        if (node.kind !== "call") {
          if (root) return ["Start with the historical knowledge lookup before branching."];
          continue;
        }
        const id = node.function.split(":")[0];
        if (!available.has(id)) {
          if (!root && id.startsWith("automation.ai.")) continue;
          return ["Use only the listed historical knowledge reads and requested text processing."];
        }
        if (!("with" in node.task)) return ["Provide inputs for the historical lookup."];
        const input = node.task.with ?? {};
        if (root && phrase && id === facts) {
          for (const field of ["factKey", "subjectId", "subjectType", "predicate"]) {
            const value = input[field];
            if (typeof value !== "string" || isExpression(value)) continue;
            if (text.includes(value) || (intent.description.includes(value) && text.includes(field))) continue;
            delete input[field];
          }
          if (!input.factKey && !input.subjectId && !text.includes("predicate") && !text.includes("subjectType")) input.query = phrase;
        }
        for (const field of ["id", "entity", "factKey", "subjectId", "principal"]) {
          const ref = input[field];
          if (typeof ref === "string" && !isExpression(ref) && (!intent.description.includes(ref) || (quoted.includes(ref) && !text.includes(field)))) {
            return ["Use search words for a named subject. Never invent or infer an ID from its name."];
          }
        }
        delete input.asOf;
        delete input.knownAt;
        node.task.with = { ...input, ...window };
      }
      return [];
    },
  };
}
