/*
 * Rebinds a Univer snapshot's embedded unit IDs to the file's catalog ID.
 *
 * Imports, copies and organization templates arrive with the source or converter's own unit ID
 * inside `snapshot.id` and inside plugin resources such as `SHEET_DRAWING_PLUGIN`,
 * `SHEET_CHART_PLUGIN`, `SHEET_PIVOT_TABLE_PLUGIN` and `XLSX_RAW_LEGACY_DRAWING_RESOURCE`.
 * Overwriting only top-level `id` leaves drawings, charts and pivots bound to a nonexistent unit,
 * so the renderer drops them. Genuinely external unit references are left untouched because only
 * IDs owned by the snapshot itself are rewritten.
 */

interface SnapshotResource {
  name?: unknown;
  data?: unknown;
}

const OWNED_UNIT_RESOURCES = /^(?:SHEET|DOC|SLIDE|BOARD)_DRAWING_PLUGIN$|^SHEET_SHAPE_PLUGIN$/;
const PROTECTION_RESOURCES = /PROTECTION|OBJECT_PERMISSION/;

function parseJson(data: unknown): unknown {
  if (typeof data !== "string" || !data) return undefined;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

function collectUnitIds(value: unknown, targetUnitId: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectUnitIds(item, targetUnitId, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.unitId === "string" && record.unitId && record.unitId !== targetUnitId) {
    out.add(record.unitId);
  }
  for (const item of Object.values(record)) collectUnitIds(item, targetUnitId, out);
}

function collectObjectKeys(value: unknown, targetUnitId: string, out: Set<string>): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const key of Object.keys(value)) {
    if (key && key !== targetUnitId) out.add(key);
  }
}

function ownUnitIdsOf(snapshot: { id?: unknown; resources?: unknown }, targetUnitId: string): Set<string> {
  const own = new Set<string>();
  if (typeof snapshot.id === "string" && snapshot.id && snapshot.id !== targetUnitId) {
    own.add(snapshot.id);
  }
  if (!Array.isArray(snapshot.resources)) return own;
  for (const resource of snapshot.resources as SnapshotResource[]) {
    if (typeof resource?.name !== "string") continue;
    if (OWNED_UNIT_RESOURCES.test(resource.name) || (PROTECTION_RESOURCES.test(resource.name) && !resource.name.includes("AuthzIoMock"))) {
      const parsed = parseJson(resource.data);
      if (parsed !== undefined) collectUnitIds(parsed, targetUnitId, own);
    } else if (resource.name === "SHEET_PIVOT_TABLE_PLUGIN") {
      const parsed = parseJson(resource.data) as Record<string, unknown> | undefined;
      if (parsed && typeof parsed === "object") {
        collectObjectKeys(parsed.dataFieldManagerConfig, targetUnitId, own);
        collectObjectKeys(parsed.pivotCacheConfigs, targetUnitId, own);
      }
    } else if (resource.name === "XLSX_RAW_LEGACY_DRAWING_RESOURCE") {
      const parsed = parseJson(resource.data) as Record<string, unknown> | undefined;
      if (parsed && typeof parsed === "object") {
        collectObjectKeys(parsed.units, targetUnitId, own);
      }
    }
  }
  return own;
}

function rewriteValue(value: unknown, oldIds: Set<string>, targetUnitId: string): { value: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const rewritten = rewriteValue(item, oldIds, targetUnitId);
      if (rewritten.changed) changed = true;
      return rewritten.value;
    });
    return changed ? { value: next, changed: true } : { value, changed: false };
  }
  if (!value || typeof value !== "object") return { value, changed: false };
  let changed = false;
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) {
    const nextKey = oldIds.has(key) ? targetUnitId : key;
    if (nextKey !== key) changed = true;
    let nextItem = item;
    if (key === "unitId" && typeof item === "string" && oldIds.has(item)) {
      nextItem = targetUnitId;
      changed = true;
    } else {
      const rewritten = rewriteValue(item, oldIds, targetUnitId);
      if (rewritten.changed) {
        nextItem = rewritten.value;
        changed = true;
      }
    }
    out[nextKey] = nextItem;
  }
  return changed ? { value: out, changed: true } : { value, changed: false };
}

/**
 * Returns `snapshot` with its own unit ID and matching resource `unitId` references rebound to `targetUnitId`.
 * Returns the original object reference unchanged when nothing needed rebinding.
 */
export function rebindSnapshotUnitId<T>(snapshot: T, targetUnitId: string): T {
  if (!snapshot || typeof snapshot !== "object" || !targetUnitId) return snapshot;
  const record = snapshot as { id?: unknown; resources?: unknown };
  const oldIds = ownUnitIdsOf(record, targetUnitId);
  const idChanged = record.id !== targetUnitId;
  if (!idChanged && oldIds.size === 0) return snapshot;

  let resourcesChanged = false;
  let nextResources = record.resources;
  if (Array.isArray(record.resources) && oldIds.size > 0) {
    nextResources = (record.resources as SnapshotResource[]).map((resource) => {
      if (!resource || typeof resource !== "object") return resource;
      const parsed = parseJson(resource.data);
      if (parsed === undefined) return resource;
      const rewritten = rewriteValue(parsed, oldIds, targetUnitId);
      if (!rewritten.changed) return resource;
      resourcesChanged = true;
      return { ...resource, data: JSON.stringify(rewritten.value) };
    });
  }

  if (!idChanged && !resourcesChanged) return snapshot;
  return {
    ...(snapshot as Record<string, unknown>),
    id: targetUnitId,
    ...(resourcesChanged ? { resources: nextResources } : {}),
  } as T;
}
