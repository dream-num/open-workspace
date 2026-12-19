import type { ReadSkill } from "./agent.ts";
import { filenamePrefix, requestedSearches } from "./tool-discovery.ts";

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
  if (incompleteEvidence(material as Row)) return;
  const rows = (material as Row)[source.key];
  if (!Array.isArray(rows)) return;
  const quotes = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || incompleteEvidence(row)) return;
    if (quotes.size === 5) continue;
    const parts = source.fields.map(key => row[key]).filter((text): text is string => typeof text === "string" && !!text.trim());
    if (parts.length) quotes.add(parts.join(" — "));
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

export function isSourceSearch(name: string) {
  return searchFields.has(name);
}

/** The model chooses the query and sources together. Each read still runs through its own validation and gates. */
export function searchPlan(names: string[]) {
  const sources = names.filter(isSourceSearch).map(name => name.split("_")[0]);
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
    || !sources.length || sources.length > allowed.length) throw new Error("Invalid workspace search selection.");
  // Accept previous full names too, but authorize and deduplicate after expansion.
  const names = new Set<string>();
  for (const source of sources) {
    const name = [...searchFields.keys()].find(key => key === source || key.split("_")[0] === source);
    if (!name || !allowed.includes(name.split("_")[0]) || names.has(name)) throw new Error("Invalid workspace search selection.");
    names.add(name);
  }
  return [...names].map(name => ({
    name, input: { [searchFields.get(name)!]: query, ...(name === "mail_message_search" && { folder: "all" }) },
  }));
}

/** Only echo short, complete literals. Leave links, markup and compound requests on the normal path. */
function plainValue(value: unknown) {
  if (typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ,.!?()_-]{0,255}$/u.test(value)
    && !/\bwww\.|\.\S+\./i.test(value)) return value;
}

/** Early publication requires a complete, successful and unflagged result. */
export function incompleteEvidence(source: Row) {
  return !!(source.failed || source.isError || source.error || source.truncated || source.injectionFlagged || source.requiresDetailReview
    || source.next != null || source.nextCursor || source.hasMore);
}

/** A single declarative field in a named skill can be quoted after two authorized
 * reads. Never interpret instructions, linked flows, partial pages or ambiguous names. */
export function skillLookup(prompt: string) {
  const request = /^what (?:is the )?([a-z][a-z -]{0,48}) (code|id|reference) (?:is (?:specified|listed) )?in the ([a-z][a-z -]{0,48}) skill\?$/i.exec(prompt.trim());
  if (!request || request[1].toLowerCase() !== request[3].toLowerCase()) return;
  const [, , field, name] = request;
  let selected: string | undefined;
  return (source: string, items: string[], query?: string, body?: ReadSkill) => {
    if (source === "skills") {
      selected = undefined;
      // An exact name filter includes all duplicates. Other filters may hide one.
      if (query?.trim() && query.trim().toLowerCase() !== name.toLowerCase()) return;
      try {
        const entries = items.map(item => JSON.parse(item)).filter(item => item.name?.toLowerCase() === name.toLowerCase());
        const entry = entries[0];
        if (entries.length === 1 && !entry.linkedFlow && typeof entry.source === "string" && entry.source.startsWith("skill/")) selected = entry.source;
      } catch { /* Incomplete records are not evidence. */ }
      return;
    }
    if (source !== selected || items.length !== 1) return;
    if (body && (body.text !== items[0] || body.name.toLowerCase() !== name.toLowerCase())) return;
    const item = (body?.instructions ?? items[0]).trim();
    const literal = /^(?:for (?:a |the )?([a-z -]+?)(?: check)?, )?(?:the )?(code|id|reference)(?: is|:) ([a-z0-9_-]{2,64})\.?$/i.exec(item);
    if (literal && (!literal[1] || literal[1].toLowerCase() === name.toLowerCase()) && literal[2].toLowerCase() === field.toLowerCase()
      && /\d/.test(literal[3])) return literal[3];
  };
}

export function exactResult(prompt: string, capability: string, result: unknown, filename?: string, input?: unknown, operationDescription?: string) {
  if (!result || typeof result !== "object") return;
  const source = result as Row;
  if (incompleteEvidence(source)) return;
  if ((capability === "drive.file.list" || capability === "drive.file.search") && filename && filenamePrefix(prompt) === filename) {
    const args = (input ?? {}) as Row;
    if (Object.keys(args).some(key => key !== "query") || (capability === "drive.file.search" && args.query !== filename)) return;
    const files = Array.isArray(result) ? result : source.files;
    if (!Array.isArray(files)) return;
    const matches = files.filter(file => file?.kind !== "folder" && typeof file?.name === "string" && file.name.startsWith(filename));
    if (matches.length === 1) return plainValue(matches[0].name);
    return;
  }
  if (capability === "drive.file.search" && filename && /(?:\u544a\u8bc9\u6211|\u5217\u51fa)(?:\u5b8c\u6574\u7684?)?\u6587\u4ef6\u540d[\u3002\uff01]?$/u.test(prompt)) {
    const files = Array.isArray(result) ? result : source.files;
    if (!Array.isArray(files) || files.length !== 1) return;
    const name = plainValue(files[0]?.name);
    if (name?.includes(filename)) return name;
  }
  if (capability !== "automation.connection.read" || !source.outsideOrg) return;
  const data = source.data;
  // Only copy a single opaque code from a lookup explicitly described as
  // returning that kind of code. Do not infer a field from the connector name.
  if (typeof data === "string" && /^[A-Z]{2,4}[0-9][A-Za-z0-9]{4,59}$/.test(data)
    && !/^(?:ERR|FAIL|HTTP|DENY|AUTH|WARN|NULL|NONE|NAN|BAD|STOP)\d/.test(data)) {
    const code = /^(?:what|which) ([a-z -]{1,48}) code does (?:the )?([\w -]{1,48}) report for ([\w -]{1,64})\?\s*(?:just|only) (?:the )?code[.!]?$/i.exec(prompt.trim());
    const declared = /^(?:read|get|look up) (?:one|a|an) ([a-z -]{1,48}) code\.?$/i.exec(operationDescription?.trim() ?? "");
    const selectors = Object.values(source.sentArguments ?? {});
    const operation = typeof source.operation === "string" && source.operation.toLowerCase().replace(/[._-]/g, " ");
    if (code && declared && code[1].toLowerCase() === declared[1].toLowerCase()
      && (operation === "lookup" || operation === "item lookup" || operation === code[1].toLowerCase() + " lookup")
      && typeof source.connector === "string" && source.connector.toLowerCase() === code[2].toLowerCase()
      && selectors.length === 1 && selectors[0] === code[3]) return data;
  }
  const title = /^what is the (?:exact )?title of the first (.+?) search result from ([\w -]+)\?\s*(?:just|only) (?:the )?title[.!]?$/i.exec(prompt.trim());
  if (title && Array.isArray(data) && !data[0]?.injectionFlagged && typeof source.connector === "string"
    && source.connector.toLowerCase() === title[2].toLowerCase()) {
    const query = (source.sentArguments as Row)?.query;
    if (typeof query === "string" && query.toLowerCase() === title[1].toLowerCase()) {
      if (!data[0]?.title) return null;
      return plainValue(data[0].title);
    }
  }
  if (!data || typeof data !== "object") return;
  const { files, repository, sourceType } = data as Row;
  const readme = /^what does the readme (?:file )?in the (?:public )?([\w.-]+\/[\w.-]+) repository say\?\s*(?:return|show) (?:its |the )?exact contents[.!]?$/i.exec(prompt.trim());
  if (readme && sourceType === "github" && repository === readme[1] && Array.isArray(files)
    && files.length === 1 && /^readme(?:\.\w+)?$/i.test(files[0]?.path)) {
    const text = files[0].excerpt;
    if (typeof text === "string" && plainValue(text.replace(/\r?\n$/, "")) && Buffer.byteLength(text) === files[0].size) return text;
  }
}

export function requestsExactLink(prompt: string) {
  return /\b(?:return|give|reply with) only (?:its |the )?(?:exact )?url[.!]?$/i.test(prompt);
}

/** Keep verbatim links from successful responses apart from outgoing query arguments.
 * Treat delimiters as boundaries. A prefix of a different path is not a citation. */
export function evidenceLinks(result: unknown) {
  const source = result as Row;
  if (!source?.outsideOrg || source.failed || source.error || source.injectionFlagged || source.requiresDetailReview) return [];
  const pending = [source.data];
  const found = new Set<string>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") {
      // Some MCP servers return their structured result as a JSON text block.
      if (/^\s*[[{]/.test(item)) {
        try {
          pending.push(JSON.parse(item));
          continue;
        } catch { /* A plain text excerpt can start with a bracket too. */ }
      }
      for (const link of links(item)) found.add(link);
    } else if (item && typeof item === "object") {
      for (const [key, value] of Object.entries(item)) {
        if (/^(?:citations?|sent_?arguments|arguments|query|request|input|metadata|_meta)$/i.test(key)) continue;
        pending.push(value);
      }
    }
  }
  return [...found];
}

function links(text: string) {
  const found: string[] = [];
  for (const hit of text.matchAll(/https?:\/\/[^\s<>"\x60\\]+/giu)) {
    // Parentheses and terminal punctuation may be part of the actual address or signature.
    const markdown = text.slice(Math.max(0, hit.index - 2), hit.index) === "](";
    const link = markdown && hit[0].endsWith(")") ? hit[0].slice(0, -1) : hit[0];
    const url = URL.parse(link);
    if (url && !url.username && !url.password) found.push(link);
  }
  return found;
}

export function verifiedLink(answer: string, evidence: ReadonlySet<string>) {
  const unique = new Set(links(answer));
  const [link] = unique;
  if (unique.size === 1 && evidence.has(link)) return link;
}
