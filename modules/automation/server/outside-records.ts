import { externalRecordLocator, type ExternalRecordReference } from "@open-workspace/core/resource";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function label(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 300) || undefined : undefined;
}

/** Tool results can carry MCP resource links or ordinary records such as a CRM search result. */
export function outsideRecords(data: unknown, content: readonly unknown[] = []): ExternalRecordReference[] {
  const records = new Map<string, ExternalRecordReference>();
  function add(row: Record<string, unknown>, mcpResource: boolean) {
    if (records.size >= CONTEXT_MAX_RESOURCES) return;
    const href = externalRecordLocator(mcpResource ? row.uri : row.recordUrl ?? row.webUrl ?? row.url, true);
    const recordId = externalRecordLocator(mcpResource ? row.uri : row.id ?? row.Id ?? row.objectId);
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
  const outer = object(data);
  const envelope = object(outer?.data) ?? outer;
  const named = envelope?.records ?? envelope?.results ?? envelope?.items;
  const collections = Object.values(envelope ?? {}).filter(Array.isArray);
  const page = Array.isArray(data) ? data : Array.isArray(outer?.data) ? outer.data : named ?? (collections.length === 1 ? collections[0] : undefined);
  const rows = Array.isArray(page) ? page : [envelope];
  for (const item of rows) {
    if (records.size >= CONTEXT_MAX_RESOURCES) break;
    const row = object(item);
    if (row) add(row, false);
  }
  return [...records.values()];
}
