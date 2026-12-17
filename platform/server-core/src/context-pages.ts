import { textCost, textParts } from "./model-context.ts";

export const pageBudget = 2400;
// Leave room for the source ticket, the next offset and directory guidance.
const contentBudget = pageBudget - 300;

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

interface SkillSummary {
  name: string;
  description: string;
  source?: string;
  tool?: string;
}

/** Keep the prerequisite visible even when many administrative runbooks sort ahead of it. */
export function skillRecords(entries: SkillSummary[]): ContextRecord[] {
  return [...entries].sort((a, b) => Number(b.name === "core") - Number(a.name === "core"))
    .map(entry => ({ text: JSON.stringify({ ...entry, description: [...entry.description].slice(0, 280).join("") }) }));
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
  if (typeof value === "string") return [{ text: value }];
  if (Array.isArray(value)) return value.map(record);
  if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    for (const name of ["messages", "results", "rows", "sampleRows", "items", "events", "segments", ...(typeof fields.range === "string" ? ["values"] : [])]) {
      const rows = fields[name];
      if (!Array.isArray(rows)) continue;
      const header = { ...fields, [name]: { count: rows.length } };
      if (name === "values" && typeof fields.range === "string") {
        const start = /^[A-Z]+([1-9]\d*)/i.exec(fields.range);
        if (start) return [record(header), ...rows.map((values, index) => record({ row: Number(start[1]) + index, values }))];
      }
      return [record(header), ...rows.map(record)];
    }
  }
  return [record(value ?? null)];
}

/** Escaping a page inside a JSON response can expand control characters and backslashes. */
function* chunks(text: string, limit = 2000): Generator<string> {
  for (const part of textParts(text, limit)) {
    if (textCost(JSON.stringify(part)) <= contentBudget - 1) yield part;
    else yield* chunks(part, Math.floor(limit / 2));
  }
}

/** Only explicitly provided sources. This never resolves arbitrary workspace IDs or executes a capability by name. */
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
    for (const part of chunks(text)) {
      if (index++ < offset) continue;
      const size = textCost(JSON.stringify(part)) + 1;
      if (items.length >= limit || used + size > contentBudget) return { items, next: offset + items.length };
      items.push(part);
      used += size;
    }
  }
  // A small model may supply a task description as the keyword. It still needs the directory to choose a skill.
  if (input.source === "skills" && query && !offset && !items.length)
    return readPage(sources, { ...input, query: undefined });
  return { items };
}
