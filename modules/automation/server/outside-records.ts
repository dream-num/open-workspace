import type { ExternalRecordReference } from "@open-workspace/core/resource";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function identifier(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value !== "string") return;
  const id = value.trim();
  return id && id.length <= 2048 ? id : undefined;
}

/** Only use an actual web location supplied by this read. Never turn a remote URI into an OWS network request. */
function webHref(value: unknown): string | undefined {
  const raw = identifier(value);
  if (!raw?.startsWith("https://")) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return;
    return url.href.length <= 2048 ? url.href : undefined;
  } catch { return; }
}

function label(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 300) || undefined : undefined;
}

/** Tool results can carry MCP resource links or ordinary records such as a CRM search result. */
export function outsideRecords(data: unknown, content: readonly unknown[] = []): ExternalRecordReference[] {
  const records = new Map<string, ExternalRecordReference>();
  function add(row: Record<string, unknown>, mcpResource: boolean) {
    if (records.size >= CONTEXT_MAX_RESOURCES) return;
    const href = webHref(mcpResource ? row.uri : row.recordUrl ?? row.webUrl ?? row.url);
    const id = identifier(mcpResource ? row.uri : row.id ?? row.Id ?? row.objectId);
    const recordId = id?.includes("://") && !href && id.startsWith("https:") ? undefined : id;
    if (!recordId && !href) return;
    const fields = object(row.properties);
    const name = label(row.title) ?? label(row.name) ?? label(row.Name) ?? label(fields?.dealname) ?? label(fields?.name) ?? label(recordId) ?? label(href);
    if (!name) return;
    const record = { label: name, ...(recordId && { recordId }), ...(href && { href }) };
    records.set(JSON.stringify([recordId, href]), record);
  }
  for (const item of content) {
    const block = object(item);
    if (block?.type === "resource_link") add(block, true);
    if (block?.type === "resource") {
      const resource = object(block.resource);
      if (resource) add(resource, true);
    }
  }
  const envelope = object(data);
  const page = Array.isArray(data) ? data : envelope?.records ?? envelope?.results ?? envelope?.items;
  const rows = Array.isArray(page) ? page : [data];
  for (const item of rows) {
    if (records.size >= CONTEXT_MAX_RESOURCES) break;
    const row = object(item);
    if (row) add(row, false);
  }
  return [...records.values()];
}
