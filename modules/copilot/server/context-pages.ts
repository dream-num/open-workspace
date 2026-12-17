import { textCost, textParts, type Message } from "@open-workspace/server-core/models";

export const READ_CONTEXT = "read_workspace_context";

export interface ContextPage {
  source: string;
  query?: string;
  offset?: number;
  limit?: number;
  from?: number;
  until?: number;
}

export interface ContextRecord {
  text: string;
  at?: number;
}

export type ContextSources = Record<string, () => Promise<ContextRecord[]>>;

/** Page array-valued results by record. Retain envelope metadata separately, including upstream cursors. */
export function contextRecords(value: unknown): ContextRecord[] {
  function record(row: unknown) {
    const fields = row as Record<string, unknown> | null;
    const at = fields?.at ?? fields?.createdAt ?? fields?.sentAt ?? fields?.startedAt ?? fields?.timestamp;
    const time = typeof at === "string" ? Date.parse(at) : at;
    return { text: JSON.stringify(row), ...(typeof time === "number" && Number.isFinite(time) ? { at: time } : {}) };
  }
  if (Array.isArray(value)) return value.map(record);
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    for (const name of ["messages", "results", "rows", "items", "events", "segments"]) {
      const rows = fields[name];
      if (!Array.isArray(rows)) continue;
      const header = { ...fields, [name]: { count: rows.length } };
      return [record(header), ...rows.map(record)];
    }
  }
  return [record(value ?? null)];
}

/** Only run-local data. This never resolves arbitrary workspace IDs or executes a capability by name. */
export async function readPage(sources: ContextSources, input: ContextPage): Promise<{ items?: string[]; next?: number; error?: string }> {
  if (!Object.hasOwn(sources, input.source)) return { error: "Unknown context source." };
  const records = await sources[input.source]();
  // A selected skill is a single instruction document. Filtering its body could hide constraints.
  const query = input.source.startsWith("skill/") ? undefined : input.query?.trim().toLowerCase();
  const offset = input.offset ?? 0;
  const limit = Math.min(20, input.limit ?? 10);
  const items: string[] = [];
  let used = 0;
  let index = 0;
  for (const { text, at } of records) {
    if (input.from !== undefined && (at === undefined || at < input.from)) continue;
    if (input.until !== undefined && (at === undefined || at >= input.until)) continue;
    if (query && !text.toLowerCase().includes(query)) continue;
    for (const part of textCost(text) > 2000 ? textParts(text, 2000) : [text]) {
      if (index++ < offset) continue;
      const size = textCost(part);
      if (items.length >= limit || used + size > 2400) return { items, next: offset + items.length };
      items.push(part);
      used += size;
    }
  }
  // A small model may supply a task description as the keyword. It still needs the directory to choose a skill.
  if (input.source === "skills" && query && !offset && !items.length)
    return readPage(sources, { ...input, query: undefined });
  return { items };
}

/** Keep the latest evidence inline. Replace heavy older results without orphaning any tool calls. */
export function pageResults(messages: Message[], sources: ContextSources) {
  let remaining = 3500;
  for (const message of [...messages].reverse()) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.error || typeof part.output !== "string") continue;
      const text = part.output;
      const cost = textCost(text);
      if (cost <= remaining && cost <= 3000) {
        remaining -= cost;
        continue;
      }
      if (part.name === READ_CONTEXT) {
        part.output = { omitted: "Earlier page. Repeat the read if needed." };
        continue;
      }
      const source = "result/" + part.id;
      sources[source] = async () => [{ text }];
      part.output = { source, read: READ_CONTEXT, characters: text.length };
    }
  }
}
