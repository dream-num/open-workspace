import { requestedSearches } from "./tool-discovery.ts";

type Row = Record<string, unknown>;
type Projection = { key: string; fields: string[] };
const projections: Record<string, Projection> = {
  "drive.file.search": { key: "files", fields: ["name"] },
  "mail.message.search": { key: "messages", fields: ["subject", "preview"] },
  "chat.message.search": { key: "results", fields: ["text"] },
  "knowledge.search": { key: "passages", fields: ["text"] },
};

/** Only a plain lookup can be answered with quotes. Keep analysis, changes and follow-ups on the normal path. */
export function lookupSources(prompt: string) {
  const searches = requestedSearches(prompt);
  if (searches.size < 2 || !/^(?:please\s+)?(?:find|search|locate|look\s+(?:up|for))\b|^(?:\u8bf7|\u5e2e\u6211)*(?:\u67e5\u627e|\u641c\u7d22|\u68c0\u7d22)/iu.test(prompt.trim())) return;
  if (/\b(?:then|summari[sz]e|compare|explain|analy[sz]e|draft|create|send|write|translate|count|all|every)\b|[?\uff1f]|\u603b\u7ed3|\u6bd4\u8f83|\u5206\u6790|\u5199|\u53d1\u9001|\u521b\u5efa|\u7ffb\u8bd1|\u6c47\u603b|\u6240\u6709|\u5168\u90e8/iu.test(prompt)) return;
  return searches;
}

/** Preserve source wording and keep untrusted links and formatting inert, even in fenced text. */
export function sourceQuotes(capability: string, material: unknown) {
  const source = projections[capability];
  if (!source || !material || typeof material !== "object") return;
  const rows = (material as Row)[source.key];
  if (!Array.isArray(rows)) return;
  const quotes = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const parts = source.fields.map(key => row[key]).filter((text): text is string => typeof text === "string" && !!text.trim());
    if (parts.length) quotes.add(parts.join(" — "));
    if (quotes.size === 5) break;
  }
  if (rows.length && !quotes.size) return;
  return [...quotes].map(text => {
    const line = [...text.replace(/\s+/g, " ").trim()];
    return "    " + line.slice(0, 320).join("") + (line.length > 320 ? "…" : "");
  }).join("\n");
}

const searchFields = new Map([
  ["drive_file_search", "query"],
  ["mail_message_search", "text"],
  ["chat_message_search", "query"],
  ["knowledge_search", "query"],
]);

/** The model chooses the query and sources together. Each read still runs through its own validation and gates. */
export function searchPlan(names: string[]) {
  const sources = names.filter(name => searchFields.has(name));
  if (sources.length < 2) return;
  return {
    name: "search_workspace_sources",
    description: "Find matching records across the requested sources. Select every relevant source and use the original topic.",
    input: {
      type: "object" as const, additionalProperties: false, required: ["query", "sources"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        sources: { type: "array", minItems: 1, maxItems: sources.length, uniqueItems: true, items: { enum: sources } },
      },
    },
  };
}

export function searchCalls(input: unknown, allowed: readonly string[]) {
  const { query, sources } = (input ?? {}) as Record<string, unknown>;
  if (typeof query !== "string" || !query.trim() || query.length > 200 || !Array.isArray(sources)
    || !sources.length || sources.length > allowed.length || new Set(sources).size !== sources.length
    || !sources.every(name => typeof name === "string" && allowed.includes(name) && searchFields.has(name))) {
    throw new Error("Invalid workspace search selection.");
  }
  return sources.map(name => ({
    name, input: { [searchFields.get(name)!]: query, ...(name === "mail_message_search" && { folder: "all" }) },
  }));
}
