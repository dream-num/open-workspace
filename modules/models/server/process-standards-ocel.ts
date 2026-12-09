import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ProcessStepDefinition } from "@open-workspace/core/process-ops";
import type {
  ImportedCaseOutcomeStatus,
  Ocel2AttributeDefinition,
  Ocel2AttributeType,
  Ocel2Event,
  Ocel2EventType,
  Ocel2Log,
  Ocel2Object,
  Ocel2ObjectType,
  ProcessImportedCaseEvent,
  ProcessImportedCaseObject,
} from "@open-workspace/core/process-standards";

/*
 * Y.8 & Z.17 E.13 — Pure-TypeScript OCEL 2.0 (JSON & SQLite) Writer, Reader & Ontology Mapper (`BP80`).
 *
 * ZERO Python, ZERO pm4py, ZERO GPL dependencies (ADR 0001, ADR 0019).
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) for real spec-compliant OCEL 2.0 `.sqlite` files:
 *   Tables: `event`, `object`, `event_map_type`, `object_map_type`, `event_object`, `object_object`,
 *           `event_<map>`, `object_<map>`.
 *
 * Security defenses:
 *   - Strict payload byte size, JSON depth, prototype-pollution key, table count, row count, and
 *     SQL identifier regex checks prevent zip/SQLite-bomb DoS and SQL injection.
 */

export const MAX_OCEL_JSON_BYTES = 10 * 1024 * 1024;
export const MAX_OCEL_SQLITE_BYTES = 10 * 1024 * 1024;
export const MAX_OCEL_EVENTS = 50_000;
export const MAX_OCEL_OBJECTS = 50_000;
export const MAX_OCEL_OBJECT_TYPE_ROWS = MAX_OCEL_OBJECTS * 4;
export const MAX_OCEL_RELATIONS = 200_000;
export const MAX_OCEL_ATTRIBUTES = 500_000;
export const MAX_OCEL_TYPE_TABLES = 200;
const VIRTUAL_TABLE_RE = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i;
const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const WORKSPACE_ONTOLOGY_ALIASES: Record<string, string> = {
  case: "Case",
  correlation: "Case",
  process_case: "Case",
  decision: "Decision",
  evidence: "EvidenceItem",
  evidenceitem: "EvidenceItem",
  evidence_item: "EvidenceItem",
  externalrecordreference: "ExternalRecordReference",
  external_record: "ExternalRecordReference",
  external_record_reference: "ExternalRecordReference",
  document: "Document",
  file: "Document",
  approval: "Approval",
  invoice: "Invoice",
  order: "Order",
  purchase_order: "Order",
  sales_order: "Order",
  customer: "Customer",
  account: "Customer",
  vendor: "Vendor",
  supplier: "Vendor",
  ticket: "Ticket",
  incident: "Incident",
  person: "Person",
  employee: "Person",
  user: "Person",
  department: "Department",
  team: "Department",
  flow: "Workflow",
  workflow: "Workflow",
  flow_run: "WorkflowRun",
  task: "Task",
  meeting: "Meeting",
  project: "Project",
};

const FAILED_OUTCOME_VALUES = new Set([
  "failed",
  "error",
  "rejected",
  "declined",
  "cancelled",
  "canceled",
  "aborted",
  "abandoned",
  "expired",
  "refused",
]);

export function sanitizeSqlTableSuffix(name: string, used: Set<string>): string {
  let base = name
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) base = "Item";
  if (/^[0-9]/.test(base)) base = `T_${base}`;
  base = base.slice(0, 48);
  let candidate = base;
  let seq = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base.slice(0, 42)}_${seq++}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function sanitizeSqlColumnName(name: string, used: Set<string>): string {
  let base = name
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base || base.toLowerCase().startsWith("ocel_")) base = `attr_${base || "val"}`;
  if (/^[0-9]/.test(base)) base = `a_${base}`;
  base = base.slice(0, 48);
  let candidate = base;
  let seq = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base.slice(0, 42)}_${seq++}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export function slugifyProcessName(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "imported-process";
}

export function pseudonymizeActor(actorId: string, salt: string): string {
  const digest = createHash("sha256").update(`${salt}:${actorId}`, "utf8").digest("hex").slice(0, 10);
  return `actor_${digest}`;
}

export function mapObjectTypeToOntology(
  sourceType: string,
  extraOntologyTypes?: ReadonlySet<string>,
): { ontologyType: string; matched: boolean } {
  const trimmed = sourceType.trim();
  const normalized = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  if (extraOntologyTypes) {
    for (const candidate of extraOntologyTypes) {
      if (candidate.toLowerCase().replace(/[\s-]+/g, "_") === normalized) {
        return { ontologyType: candidate, matched: true };
      }
    }
  }
  const alias = WORKSPACE_ONTOLOGY_ALIASES[normalized];
  if (alias) return { ontologyType: alias, matched: true };
  return { ontologyType: `custom:${trimmed || "Unknown"}`, matched: false };
}

/**
 * Y.9 strict outcome classification:
 * ONLY classifies an imported case as `completed_in_business_terms` when an explicit outcome attribute
 * equals `completed_in_business_terms`. Activity names (`decision.decided`, `approved`, `completed`, etc.)
 * and intermediate grades (`sent`, `accepted`, `stored`) NEVER promote a case to confirmed business success;
 * ambiguous or unconfirmed cases strictly default to `"unknown"`.
 */
export function inferOutcomeStatus(
  explicitOutcome: unknown,
  _activities?: readonly string[],
): ImportedCaseOutcomeStatus {
  if (typeof explicitOutcome === "string" && explicitOutcome.trim()) {
    const norm = explicitOutcome.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (norm === "completed_in_business_terms") return "completed_in_business_terms";
    if (FAILED_OUTCOME_VALUES.has(norm)) return "failed";
  }
  return "unknown";
}

function checkJsonSafety(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 JSON exceeds maximum nesting depth.");
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) checkJsonSafety(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON contains forbidden property "${key}".`);
    }
    checkJsonSafety((value as Record<string, unknown>)[key], depth + 1);
  }
}

function normalizeAttrType(raw: unknown): Ocel2AttributeType {
  if (raw === "time" || raw === "integer" || raw === "float" || raw === "boolean") return raw;
  return "string";
}

function normalizeIsoTime(raw: unknown): string {
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Date.parse(raw))) {
    return new Date(Date.parse(raw)).toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  return new Date(0).toISOString();
}

// ---------------------------------------------------------------------------
// OCEL 2.0 JSON Serializer & Parser
// ---------------------------------------------------------------------------

export function serializeOcel2Json(log: Ocel2Log): string {
  return JSON.stringify(log, null, 2);
}

export function parseOcel2Json(rawText: string): { log: Ocel2Log; warnings: string[] } {
  const bytes = Buffer.byteLength(rawText, "utf8");
  if (bytes === 0) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 JSON payload is empty.");
  }
  if (bytes > MAX_OCEL_JSON_BYTES) {
    throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON payload exceeds the ${MAX_OCEL_JSON_BYTES}-byte limit.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new WorkspaceError("invalid_input", `Invalid OCEL 2.0 JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 JSON root must be an object with objectTypes, eventTypes, objects, and events.");
  }
  checkJsonSafety(parsed);
  const root = parsed as Record<string, unknown>;
  const warnings: string[] = [];

  if (!Array.isArray(root.events)) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 JSON must contain an \"events\" array.");
  }
  if (root.events.length > MAX_OCEL_EVENTS) {
    throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_EVENTS} events.`);
  }
  const rawObjects = Array.isArray(root.objects) ? root.objects : [];
  if (rawObjects.length > MAX_OCEL_OBJECTS) {
    throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_OBJECTS} objects.`);
  }

  const objectTypesMap = new Map<string, Ocel2ObjectType>();
  if (Array.isArray(root.objectTypes)) {
    for (const item of root.objectTypes) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      const attrs: Ocel2AttributeDefinition[] = Array.isArray(rec.attributes)
        ? rec.attributes
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string"))
            .map((a) => ({ name: String(a.name).trim(), type: normalizeAttrType(a.type) }))
            .filter((a) => Boolean(a.name))
        : [];
      objectTypesMap.set(name, { name, attributes: attrs });
    }
  }

  const eventTypesMap = new Map<string, Ocel2EventType>();
  if (Array.isArray(root.eventTypes)) {
    for (const item of root.eventTypes) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      const attrs: Ocel2AttributeDefinition[] = Array.isArray(rec.attributes)
        ? rec.attributes
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string"))
            .map((a) => ({ name: String(a.name).trim(), type: normalizeAttrType(a.type) }))
            .filter((a) => Boolean(a.name))
        : [];
      eventTypesMap.set(name, { name, attributes: attrs });
    }
  }

  let totalRelations = 0;
  let totalAttributes = 0;
  const objects: Ocel2Object[] = [];
  for (let i = 0; i < rawObjects.length; i++) {
    const raw = rawObjects[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const type = typeof rec.type === "string" ? rec.type.trim() : "";
    if (!id || !type) {
      warnings.push(`Skipped object at index ${i} missing required id or type.`);
      continue;
    }
    if (!objectTypesMap.has(type)) {
      objectTypesMap.set(type, { name: type, attributes: [] });
    }
    const attributes = Array.isArray(rec.attributes)
      ? rec.attributes
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string"))
          .map((a) => ({
            name: String(a.name),
            time: normalizeIsoTime(a.time),
            value: a.value === undefined || a.value === null ? "" : String(a.value),
          }))
      : undefined;
    const relationships = Array.isArray(rec.relationships)
      ? rec.relationships
          .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && typeof (r as Record<string, unknown>).objectId === "string"))
          .map((r) => ({
            objectId: String(r.objectId),
            qualifier: typeof r.qualifier === "string" && r.qualifier.trim() ? r.qualifier.trim() : "related",
          }))
      : undefined;
    totalAttributes += attributes?.length ?? 0;
    if (totalAttributes > MAX_OCEL_ATTRIBUTES) {
      throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_ATTRIBUTES} attributes.`);
    }
    totalRelations += relationships?.length ?? 0;
    if (totalRelations > MAX_OCEL_RELATIONS) {
      throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_RELATIONS} relationships.`);
    }
    objects.push({
      id,
      type,
      ...(attributes?.length ? { attributes } : {}),
      ...(relationships?.length ? { relationships } : {}),
    });
  }

  const events: Ocel2Event[] = [];
  for (let i = 0; i < root.events.length; i++) {
    const raw = root.events[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const type = typeof rec.type === "string" ? rec.type.trim() : "";
    const time = typeof rec.time === "string" ? rec.time.trim() : "";
    if (!id || !type || !time || !Number.isFinite(Date.parse(time))) {
      warnings.push(`Skipped event at index ${i} missing valid id, type, or RFC 3339 time.`);
      continue;
    }
    if (!eventTypesMap.has(type)) {
      eventTypesMap.set(type, { name: type, attributes: [] });
    }
    const attributes = Array.isArray(rec.attributes)
      ? rec.attributes
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string"))
          .map((a) => ({
            name: String(a.name),
            value: a.value === undefined || a.value === null ? "" : String(a.value),
          }))
      : undefined;
    const relationships = Array.isArray(rec.relationships)
      ? rec.relationships
          .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && typeof (r as Record<string, unknown>).objectId === "string"))
          .map((r) => ({
            objectId: String(r.objectId),
            qualifier: typeof r.qualifier === "string" && r.qualifier.trim() ? r.qualifier.trim() : "related",
          }))
      : undefined;
    totalAttributes += attributes?.length ?? 0;
    if (totalAttributes > MAX_OCEL_ATTRIBUTES) {
      throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_ATTRIBUTES} attributes.`);
    }
    totalRelations += relationships?.length ?? 0;
    if (totalRelations > MAX_OCEL_RELATIONS) {
      throw new WorkspaceError("invalid_input", `OCEL 2.0 JSON exceeds maximum of ${MAX_OCEL_RELATIONS} relationships.`);
    }
    events.push({
      id,
      type,
      time: new Date(Date.parse(time)).toISOString(),
      ...(attributes?.length ? { attributes } : {}),
      ...(relationships?.length ? { relationships } : {}),
    });
  }

  return {
    log: {
      objectTypes: [...objectTypesMap.values()],
      eventTypes: [...eventTypesMap.values()],
      objects,
      events,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// OCEL 2.0 SQLite Writer & Reader (Node built-in `node:sqlite` DatabaseSync)
// ---------------------------------------------------------------------------

/**
 * Exports an `Ocel2Log` into a real, spec-compliant OCEL 2.0 SQLite binary buffer
 * with standard tables: `event`, `object`, `event_map_type`, `object_map_type`,
 * `event_object`, `object_object`, `event_<map>`, and `object_<map>`.
 */
export function exportOcel2SqliteBuffer(log: Ocel2Log): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "ow-ocel2-export-"));
  const filePath = join(dir, "export.ocel.sqlite");
  try {
    const db = new DatabaseSync(filePath);
    try {
      db.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE event (
          ocel_id TEXT PRIMARY KEY,
          ocel_type TEXT NOT NULL
        );
        CREATE TABLE object (
          ocel_id TEXT PRIMARY KEY,
          ocel_type TEXT NOT NULL
        );
        CREATE TABLE event_map_type (
          ocel_type TEXT PRIMARY KEY,
          ocel_type_map TEXT NOT NULL
        );
        CREATE TABLE object_map_type (
          ocel_type TEXT PRIMARY KEY,
          ocel_type_map TEXT NOT NULL
        );
        CREATE TABLE event_object (
          ocel_event_id TEXT NOT NULL,
          ocel_object_id TEXT NOT NULL,
          ocel_qualifier TEXT NOT NULL
        );
        CREATE TABLE object_object (
          ocel_source_id TEXT NOT NULL,
          ocel_target_id TEXT NOT NULL,
          ocel_qualifier TEXT NOT NULL
        );
      `);

      // Build sanitized type -> map names and per-type attribute columns.
      const usedEventMaps = new Set<string>();
      const eventTypeMap = new Map<string, { mapName: string; colByAttr: Map<string, string> }>();
      const allEventTypes = new Map<string, Set<string>>();
      for (const et of log.eventTypes) {
        const attrs = allEventTypes.get(et.name) ?? new Set<string>();
        for (const a of et.attributes) attrs.add(a.name);
        allEventTypes.set(et.name, attrs);
      }
      for (const ev of log.events) {
        const attrs = allEventTypes.get(ev.type) ?? new Set<string>();
        for (const a of ev.attributes ?? []) attrs.add(a.name);
        allEventTypes.set(ev.type, attrs);
      }

      const usedObjectMaps = new Set<string>();
      const objectTypeMap = new Map<string, { mapName: string; colByAttr: Map<string, string> }>();
      const allObjectTypes = new Map<string, Set<string>>();
      for (const ot of log.objectTypes) {
        const attrs = allObjectTypes.get(ot.name) ?? new Set<string>();
        for (const a of ot.attributes) attrs.add(a.name);
        allObjectTypes.set(ot.name, attrs);
      }
      for (const obj of log.objects) {
        const attrs = allObjectTypes.get(obj.type) ?? new Set<string>();
        for (const a of obj.attributes ?? []) attrs.add(a.name);
        allObjectTypes.set(obj.type, attrs);
      }

      db.exec("BEGIN");
      try {
        const insEventMap = db.prepare("INSERT OR REPLACE INTO event_map_type (ocel_type, ocel_type_map) VALUES (?, ?)");
        const insObjectMap = db.prepare("INSERT OR REPLACE INTO object_map_type (ocel_type, ocel_type_map) VALUES (?, ?)");

        for (const [typeName, attrSet] of allEventTypes.entries()) {
          const mapName = sanitizeSqlTableSuffix(typeName, usedEventMaps);
          const usedCols = new Set<string>(["ocel_id", "ocel_time"]);
          const colByAttr = new Map<string, string>();
          for (const attr of attrSet) {
            colByAttr.set(attr, sanitizeSqlColumnName(attr, usedCols));
          }
          eventTypeMap.set(typeName, { mapName, colByAttr });
          insEventMap.run(typeName, mapName);
          const extraCols = [...colByAttr.values()].map((c) => `, "${c}" TEXT`).join("");
          db.exec(`CREATE TABLE "event_${mapName}" (ocel_id TEXT PRIMARY KEY, ocel_time TEXT NOT NULL${extraCols})`);
        }

        for (const [typeName, attrSet] of allObjectTypes.entries()) {
          const mapName = sanitizeSqlTableSuffix(typeName, usedObjectMaps);
          const usedCols = new Set<string>(["ocel_id", "ocel_time", "ocel_changed_field"]);
          const colByAttr = new Map<string, string>();
          for (const attr of attrSet) {
            colByAttr.set(attr, sanitizeSqlColumnName(attr, usedCols));
          }
          objectTypeMap.set(typeName, { mapName, colByAttr });
          insObjectMap.run(typeName, mapName);
          const extraCols = [...colByAttr.values()].map((c) => `, "${c}" TEXT`).join("");
          db.exec(`CREATE TABLE "object_${mapName}" (ocel_id TEXT NOT NULL, ocel_time TEXT NOT NULL, ocel_changed_field TEXT${extraCols})`);
        }

        const insObj = db.prepare("INSERT OR REPLACE INTO object (ocel_id, ocel_type) VALUES (?, ?)");
        const insObjObj = db.prepare("INSERT INTO object_object (ocel_source_id, ocel_target_id, ocel_qualifier) VALUES (?, ?, ?)");

        for (const obj of log.objects) {
          insObj.run(obj.id, obj.type);
          const meta = objectTypeMap.get(obj.type);
          if (meta) {
            const cols = [...meta.colByAttr.entries()];
            const colNames = cols.map(([, col]) => `"${col}"`);
            const placeholders = Array(3 + cols.length).fill("?").join(", ");
            const stmt = db.prepare(
              `INSERT INTO "object_${meta.mapName}" (ocel_id, ocel_time, ocel_changed_field${colNames.length ? `, ${colNames.join(", ")}` : ""}) VALUES (${placeholders})`,
            );
            const attrLookup = new Map<string, { value: string; time: string }>();
            for (const a of obj.attributes ?? []) {
              attrLookup.set(a.name, { value: a.value, time: a.time });
            }
            const firstTime = obj.attributes?.[0]?.time ?? "1970-01-01T00:00:00.000Z";
            const vals: (string | null)[] = [obj.id, firstTime, null];
            for (const [attrName] of cols) {
              vals.push(attrLookup.get(attrName)?.value ?? null);
            }
            stmt.run(...vals);
          }
          for (const rel of obj.relationships ?? []) {
            insObjObj.run(obj.id, rel.objectId, rel.qualifier);
          }
        }

        const insEv = db.prepare("INSERT OR REPLACE INTO event (ocel_id, ocel_type) VALUES (?, ?)");
        const insEvObj = db.prepare("INSERT INTO event_object (ocel_event_id, ocel_object_id, ocel_qualifier) VALUES (?, ?, ?)");

        for (const ev of log.events) {
          insEv.run(ev.id, ev.type);
          const meta = eventTypeMap.get(ev.type);
          if (meta) {
            const cols = [...meta.colByAttr.entries()];
            const colNames = cols.map(([, col]) => `"${col}"`);
            const placeholders = Array(2 + cols.length).fill("?").join(", ");
            const stmt = db.prepare(
              `INSERT OR REPLACE INTO "event_${meta.mapName}" (ocel_id, ocel_time${colNames.length ? `, ${colNames.join(", ")}` : ""}) VALUES (${placeholders})`,
            );
            const attrLookup = new Map<string, string>();
            for (const a of ev.attributes ?? []) attrLookup.set(a.name, a.value);
            const vals: (string | null)[] = [ev.id, ev.time];
            for (const [attrName] of cols) vals.push(attrLookup.get(attrName) ?? null);
            stmt.run(...vals);
          }
          for (const rel of ev.relationships ?? []) {
            insEvObj.run(ev.id, rel.objectId, rel.qualifier);
          }
        }

        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    } finally {
      db.close();
    }
    return readFileSync(filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Safely parses a base64-encoded (or raw Buffer) OCEL 2.0 SQLite file using read-only `node:sqlite`.
 * Enforces file size cap, SQLite magic header, table/row count ceilings, and strict identifier validation.
 */
export function parseOcel2SqliteBuffer(rawBuffer: Buffer): { log: Ocel2Log; warnings: string[] } {
  if (rawBuffer.length < 100) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 SQLite payload is too small to be a valid SQLite database.");
  }
  if (rawBuffer.length > MAX_OCEL_SQLITE_BYTES) {
    throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite payload exceeds the ${MAX_OCEL_SQLITE_BYTES}-byte limit.`);
  }
  if (!rawBuffer.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) {
    throw new WorkspaceError("invalid_input", "OCEL 2.0 SQLite payload does not carry a valid SQLite 3 file header.");
  }

  const dir = mkdtempSync(join(tmpdir(), "ow-ocel2-import-"));
  const filePath = join(dir, "import.ocel.sqlite");
  const warnings: string[] = [];

  try {
    writeFileSync(filePath, rawBuffer);
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(filePath, { readOnly: true });
    } catch (err) {
      throw new WorkspaceError("invalid_input", `Could not open OCEL 2.0 SQLite file: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      // Defense-in-depth against malicious SQLite schemas/views/triggers/virtual tables.
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;");

      const masterRows = db.prepare("SELECT name, type, sql FROM sqlite_master").all() as Array<{
        name: string;
        type: string;
        sql: string | null;
      }>;
      const existingTables = new Set<string>();
      for (const row of masterRows) {
        const objType = String(row.type ?? "").toLowerCase();
        const objName = String(row.name ?? "");
        const objSql = typeof row.sql === "string" ? row.sql : "";
        if (objType === "view" || objType === "trigger") {
          throw new WorkspaceError(
            "invalid_input",
            `OCEL 2.0 SQLite file rejected: ${objType} "${objName}" is forbidden for security.`,
          );
        }
        if (objType === "table") {
          if (VIRTUAL_TABLE_RE.test(objSql)) {
            throw new WorkspaceError(
              "invalid_input",
              `OCEL 2.0 SQLite file rejected: virtual table "${objName}" is forbidden for security.`,
            );
          }
          existingTables.add(objName);
        }
      }
      if (existingTables.size > MAX_OCEL_TYPE_TABLES + 16) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite file exceeds maximum table count (${MAX_OCEL_TYPE_TABLES}).`);
      }
      for (const req of ["event", "object", "event_map_type", "object_map_type", "event_object"]) {
        if (!existingTables.has(req)) {
          throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite file is missing required table "${req}".`);
        }
      }

      const eventCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM event").get() as { cnt: number };
      if (Number(eventCountRow?.cnt ?? 0) > MAX_OCEL_EVENTS) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite file exceeds maximum of ${MAX_OCEL_EVENTS} events.`);
      }
      const objectCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM object").get() as { cnt: number };
      if (Number(objectCountRow?.cnt ?? 0) > MAX_OCEL_OBJECTS) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite file exceeds maximum of ${MAX_OCEL_OBJECTS} objects.`);
      }
      const eoCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM event_object").get() as { cnt: number };
      const ooCount = existingTables.has("object_object")
        ? Number((db.prepare("SELECT COUNT(*) AS cnt FROM object_object").get() as { cnt: number })?.cnt ?? 0)
        : 0;
      if (Number(eoCountRow?.cnt ?? 0) + ooCount > MAX_OCEL_RELATIONS) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite file exceeds maximum of ${MAX_OCEL_RELATIONS} relationships.`);
      }

      const eventMapRows = db.prepare(
        `SELECT ocel_type, ocel_type_map FROM event_map_type LIMIT ${MAX_OCEL_TYPE_TABLES + 1}`,
      ).all() as Array<{ ocel_type: string; ocel_type_map: string }>;
      if (eventMapRows.length > MAX_OCEL_TYPE_TABLES) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite event_map_type exceeds maximum of ${MAX_OCEL_TYPE_TABLES} entries.`);
      }
      const objectMapRows = db.prepare(
        `SELECT ocel_type, ocel_type_map FROM object_map_type LIMIT ${MAX_OCEL_TYPE_TABLES + 1}`,
      ).all() as Array<{ ocel_type: string; ocel_type_map: string }>;
      if (objectMapRows.length > MAX_OCEL_TYPE_TABLES) {
        throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite object_map_type exceeds maximum of ${MAX_OCEL_TYPE_TABLES} entries.`);
      }

      const eventDetailsById = new Map<string, { time: string; attributes: Array<{ name: string; value: string }> }>();
      const eventTypes: Ocel2EventType[] = [];
      const visitedEventTables = new Set<string>();
      let totalEventTypeRows = 0;
      let totalAttributes = 0;

      for (const row of eventMapRows) {
        const typeName = String(row.ocel_type);
        const mapSuffix = String(row.ocel_type_map);
        const tableName = `event_${mapSuffix}`;
        if (!SAFE_SQL_IDENT_RE.test(mapSuffix) || !existingTables.has(tableName)) {
          warnings.push(`Skipped event type table "${tableName}" (missing or invalid identifier).`);
          eventTypes.push({ name: typeName, attributes: [] });
          continue;
        }
        const pragmaCols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
        const attrCols = pragmaCols
          .map((c) => String(c.name))
          .filter((c) => c !== "ocel_id" && c !== "ocel_time" && !FORBIDDEN_KEYS.has(c));
        eventTypes.push({
          name: typeName,
          attributes: attrCols.map((name) => ({ name, type: "string" })),
        });
        const tableKey = tableName.toLowerCase();
        if (visitedEventTables.has(tableKey)) {
          warnings.push(`Skipped duplicate event_map_type reference to table "${tableName}".`);
          continue;
        }
        visitedEventTables.add(tableKey);
        const remaining = MAX_OCEL_EVENTS - totalEventTypeRows;
        const rows = db.prepare(`SELECT * FROM "${tableName}" LIMIT ${remaining + 1}`).all() as Array<Record<string, unknown>>;
        totalEventTypeRows += rows.length;
        if (totalEventTypeRows > MAX_OCEL_EVENTS) {
          throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite event type tables exceed cumulative maximum of ${MAX_OCEL_EVENTS} rows.`);
        }
        for (const r of rows) {
          const id = String(r.ocel_id ?? "");
          if (!id) continue;
          const time = normalizeIsoTime(r.ocel_time);
          const attributes: Array<{ name: string; value: string }> = [];
          for (const col of attrCols) {
            if (r[col] !== null && r[col] !== undefined) {
              totalAttributes += 1;
              if (totalAttributes > MAX_OCEL_ATTRIBUTES) {
                throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite exceeds cumulative maximum of ${MAX_OCEL_ATTRIBUTES} attributes.`);
              }
              attributes.push({ name: col, value: String(r[col]) });
            }
          }
          eventDetailsById.set(id, { time, attributes });
        }
      }

      const objectDetailsById = new Map<string, Array<{ name: string; time: string; value: string }>>();
      const objectTypes: Ocel2ObjectType[] = [];
      const visitedObjectTables = new Set<string>();
      let totalObjectTypeRows = 0;

      for (const row of objectMapRows) {
        const typeName = String(row.ocel_type);
        const mapSuffix = String(row.ocel_type_map);
        const tableName = `object_${mapSuffix}`;
        if (!SAFE_SQL_IDENT_RE.test(mapSuffix) || !existingTables.has(tableName)) {
          warnings.push(`Skipped object type table "${tableName}" (missing or invalid identifier).`);
          objectTypes.push({ name: typeName, attributes: [] });
          continue;
        }
        const pragmaCols = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
        const attrCols = pragmaCols
          .map((c) => String(c.name))
          .filter((c) => c !== "ocel_id" && c !== "ocel_time" && c !== "ocel_changed_field" && !FORBIDDEN_KEYS.has(c));
        objectTypes.push({
          name: typeName,
          attributes: attrCols.map((name) => ({ name, type: "string" })),
        });
        const tableKey = tableName.toLowerCase();
        if (visitedObjectTables.has(tableKey)) {
          warnings.push(`Skipped duplicate object_map_type reference to table "${tableName}".`);
          continue;
        }
        visitedObjectTables.add(tableKey);
        const remaining = MAX_OCEL_OBJECT_TYPE_ROWS - totalObjectTypeRows;
        const rows = db.prepare(`SELECT * FROM "${tableName}" LIMIT ${remaining + 1}`).all() as Array<Record<string, unknown>>;
        totalObjectTypeRows += rows.length;
        if (totalObjectTypeRows > MAX_OCEL_OBJECT_TYPE_ROWS) {
          throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite object type tables exceed cumulative maximum of ${MAX_OCEL_OBJECT_TYPE_ROWS} rows.`);
        }
        for (const r of rows) {
          const id = String(r.ocel_id ?? "");
          if (!id) continue;
          const time = normalizeIsoTime(r.ocel_time);
          const list = objectDetailsById.get(id) ?? [];
          for (const col of attrCols) {
            if (r[col] !== null && r[col] !== undefined) {
              totalAttributes += 1;
              if (totalAttributes > MAX_OCEL_ATTRIBUTES) {
                throw new WorkspaceError("invalid_input", `OCEL 2.0 SQLite exceeds cumulative maximum of ${MAX_OCEL_ATTRIBUTES} attributes.`);
              }
              list.push({ name: col, time, value: String(r[col]) });
            }
          }
          objectDetailsById.set(id, list);
        }
      }

      const eventObjMap = new Map<string, Array<{ objectId: string; qualifier: string }>>();
      const eoRows = db.prepare("SELECT ocel_event_id, ocel_object_id, ocel_qualifier FROM event_object").all() as Array<{
        ocel_event_id: string;
        ocel_object_id: string;
        ocel_qualifier: string;
      }>;
      for (const r of eoRows) {
        const evId = String(r.ocel_event_id);
        const list = eventObjMap.get(evId) ?? [];
        list.push({ objectId: String(r.ocel_object_id), qualifier: String(r.ocel_qualifier || "related") });
        eventObjMap.set(evId, list);
      }

      const objObjMap = new Map<string, Array<{ objectId: string; qualifier: string }>>();
      if (existingTables.has("object_object")) {
        const ooRows = db.prepare("SELECT ocel_source_id, ocel_target_id, ocel_qualifier FROM object_object").all() as Array<{
          ocel_source_id: string;
          ocel_target_id: string;
          ocel_qualifier: string;
        }>;
        for (const r of ooRows) {
          const srcId = String(r.ocel_source_id);
          const list = objObjMap.get(srcId) ?? [];
          list.push({ objectId: String(r.ocel_target_id), qualifier: String(r.ocel_qualifier || "related") });
          objObjMap.set(srcId, list);
        }
      }

      const rawObjects = db.prepare("SELECT ocel_id, ocel_type FROM object").all() as Array<{ ocel_id: string; ocel_type: string }>;
      const objects: Ocel2Object[] = rawObjects.map((r) => {
        const id = String(r.ocel_id);
        const attrs = objectDetailsById.get(id);
        const rels = objObjMap.get(id);
        return {
          id,
          type: String(r.ocel_type),
          ...(attrs?.length ? { attributes: attrs } : {}),
          ...(rels?.length ? { relationships: rels } : {}),
        };
      });

      const rawEvents = db.prepare("SELECT ocel_id, ocel_type FROM event").all() as Array<{ ocel_id: string; ocel_type: string }>;
      const events: Ocel2Event[] = rawEvents.map((r) => {
        const id = String(r.ocel_id);
        const det = eventDetailsById.get(id);
        const rels = eventObjMap.get(id);
        return {
          id,
          type: String(r.ocel_type),
          time: det?.time ?? "1970-01-01T00:00:00.000Z",
          ...(det?.attributes.length ? { attributes: det.attributes } : {}),
          ...(rels?.length ? { relationships: rels } : {}),
        };
      });

      return {
        log: { objectTypes, eventTypes, objects, events },
        warnings,
      };
    } catch (err) {
      if (err instanceof WorkspaceError) throw err;
      throw new WorkspaceError(
        "invalid_input",
        `Malformed OCEL 2.0 SQLite database: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Derive Cases & Process Catalog Steps from OCEL 2.0
// ---------------------------------------------------------------------------

export interface DerivedImportedCase {
  caseKey: string;
  events: ProcessImportedCaseEvent[];
  objects: ProcessImportedCaseObject[];
  outcomeStatus: ImportedCaseOutcomeStatus;
  startedAt?: number;
  endedAt?: number;
  actors: string[];
  departmentId?: string;
  metadata?: Record<string, unknown>;
}

export function deriveCasesAndStepsFromOcel2(
  log: Ocel2Log,
  extraOntologyTypes?: ReadonlySet<string>,
): {
  cases: DerivedImportedCase[];
  steps: ProcessStepDefinition[];
  ontologyMappings: Array<{ sourceType: string; ontologyType: string; count: number }>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const objById = new Map<string, Ocel2Object>();
  const mappingCounts = new Map<string, { sourceType: string; ontologyType: string; count: number }>();

  for (const obj of log.objects) {
    objById.set(obj.id, obj);
    const mapped = mapObjectTypeToOntology(obj.type, extraOntologyTypes);
    const prev = mappingCounts.get(obj.type);
    if (prev) {
      prev.count += 1;
    } else {
      mappingCounts.set(obj.type, { sourceType: obj.type, ontologyType: mapped.ontologyType, count: 1 });
      if (!mapped.matched) {
        warnings.push(`Unrecognized OCEL object type "${obj.type}" mapped to ontology "${mapped.ontologyType}".`);
      }
    }
  }

  // Group events into cases: prefer linked Case object, then Decision/Order/Invoice/Ticket, then correlation attribute, then first linked object.
  const caseEventsMap = new Map<string, Ocel2Event[]>();
  const caseObjectsMap = new Map<string, Set<string>>();

  const priorityRank = (objType: string): number => {
    const norm = objType.toLowerCase();
    if (norm === "case" || norm === "correlation") return 0;
    if (norm === "decision") return 1;
    if (norm === "order" || norm === "invoice" || norm === "ticket" || norm === "approval") return 2;
    return 3;
  };

  for (const ev of log.events) {
    const attrMap = new Map<string, string>();
    for (const a of ev.attributes ?? []) attrMap.set(a.name.toLowerCase(), a.value);

    let caseKey = attrMap.get("correlation_id")
      ?? attrMap.get("correlationid")
      ?? attrMap.get("case_id")
      ?? attrMap.get("case");

    if (!caseKey && ev.relationships?.length) {
      const sortedRels = [...ev.relationships].sort((a, b) => {
        const oa = objById.get(a.objectId);
        const ob = objById.get(b.objectId);
        return priorityRank(oa?.type ?? "") - priorityRank(ob?.type ?? "");
      });
      caseKey = sortedRels[0]!.objectId;
    }
    if (!caseKey) caseKey = "case:default";

    const list = caseEventsMap.get(caseKey) ?? [];
    list.push(ev);
    caseEventsMap.set(caseKey, list);

    const objSet = caseObjectsMap.get(caseKey) ?? new Set<string>();
    for (const rel of ev.relationships ?? []) {
      objSet.add(rel.objectId);
      const linked = objById.get(rel.objectId);
      for (const nested of linked?.relationships ?? []) objSet.add(nested.objectId);
    }
    caseObjectsMap.set(caseKey, objSet);
  }

  const cases: DerivedImportedCase[] = [];
  const stepMap = new Map<string, {
    id: string;
    name: string;
    app: string;
    role?: string;
    transitions: Set<string>;
    durations: number[];
  }>();

  for (const [caseKey, rawEvs] of caseEventsMap.entries()) {
    const sorted = [...rawEvs].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));
    const actors = new Set<string>();
    let explicitOutcome: string | undefined;
    let departmentId: string | undefined;
    const decisionIds = new Set<string>();
    let restricted = false;

    const events: ProcessImportedCaseEvent[] = sorted.map((ev) => {
      const attrs: Record<string, unknown> = {};
      for (const a of ev.attributes ?? []) {
        if (!FORBIDDEN_KEYS.has(a.name)) attrs[a.name] = a.value;
      }
      const actor = typeof attrs["org:resource"] === "string"
        ? attrs["org:resource"]
        : typeof attrs.actor === "string"
          ? attrs.actor
          : typeof attrs.role === "string"
            ? attrs.role
            : undefined;
      if (actor) actors.add(actor);
      const outcomeAttr = attrs.outcome_status ?? attrs.outcome ?? attrs.graded_outcome ?? attrs["ow:outcome_status"];
      if (typeof outcomeAttr === "string" && outcomeAttr.trim()) explicitOutcome = outcomeAttr.trim();
      const deptAttr = attrs.department_id ?? attrs.departmentId ?? attrs.department;
      if (typeof deptAttr === "string" && deptAttr.trim()) departmentId = deptAttr.trim();
      const decAttr = attrs.decision_id ?? attrs.decisionId;
      if (typeof decAttr === "string" && decAttr.trim()) decisionIds.add(decAttr.trim());
      if (attrs.restricted === "true" || attrs.scope === "restricted") restricted = true;

      return {
        id: ev.id,
        activity: ev.type,
        time: ev.time,
        ...(actor ? { actor } : {}),
        ...(typeof attrs.resource === "string" ? { resource: attrs.resource } : {}),
        ...(typeof attrs["lifecycle:transition"] === "string" ? { lifecycle: attrs["lifecycle:transition"] } : {}),
        ...(Object.keys(attrs).length ? { attributes: attrs } : {}),
      };
    });

    const objIds = caseObjectsMap.get(caseKey) ?? new Set<string>();
    const objects: ProcessImportedCaseObject[] = [];
    for (const objId of objIds) {
      const obj = objById.get(objId);
      if (!obj) continue;
      const mapped = mapObjectTypeToOntology(obj.type, extraOntologyTypes);
      const objAttrs: Record<string, unknown> = {};
      for (const a of obj.attributes ?? []) {
        if (!FORBIDDEN_KEYS.has(a.name)) objAttrs[a.name] = a.value;
      }
      if (!explicitOutcome && typeof objAttrs.outcome_status === "string") explicitOutcome = objAttrs.outcome_status;
      if (!explicitOutcome && typeof objAttrs.gradedOutcome === "string") explicitOutcome = objAttrs.gradedOutcome;
      if (!explicitOutcome && typeof objAttrs.outcome === "string") explicitOutcome = objAttrs.outcome;
      if (!departmentId && typeof objAttrs.departmentId === "string") departmentId = objAttrs.departmentId;
      if (mapped.ontologyType === "Decision" || obj.type.toLowerCase() === "decision") {
        const extracted = typeof objAttrs.decisionId === "string" && objAttrs.decisionId.trim()
          ? objAttrs.decisionId.trim()
          : obj.id.replace(/^decision:/, "").trim();
        if (extracted) decisionIds.add(extracted);
      }
      if (objAttrs.scope === "restricted" || objAttrs.restricted === "true") restricted = true;
      objects.push({
        id: obj.id,
        type: obj.type,
        ontologyType: mapped.ontologyType,
        ...(Object.keys(objAttrs).length ? { attributes: objAttrs } : {}),
      });
    }

    const timestamps = events.map((e) => Date.parse(e.time)).filter((t) => Number.isFinite(t));
    const startedAt = timestamps.length ? Math.min(...timestamps) : undefined;
    const endedAt = timestamps.length ? Math.max(...timestamps) : undefined;
    const outcomeStatus = inferOutcomeStatus(explicitOutcome);

    // Update process step graph
    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      const stepId = slugifyProcessName(ev.activity);
      const explicitRole = typeof ev.attributes?.["org:role"] === "string"
        ? ev.attributes["org:role"]
        : typeof ev.attributes?.role === "string"
          ? ev.attributes.role
          : undefined;
      const existing = stepMap.get(stepId) ?? {
        id: stepId,
        name: ev.activity,
        app: typeof ev.attributes?.app === "string" ? ev.attributes.app : "imported",
        ...(explicitRole ? { role: explicitRole } : {}),
        transitions: new Set<string>(),
        durations: [],
      };
      if (!existing.role && explicitRole) existing.role = explicitRole;
      if (i + 1 < events.length) {
        const nextEv = events[i + 1]!;
        const nextId = slugifyProcessName(nextEv.activity);
        if (nextId !== stepId) existing.transitions.add(nextId);
        const dt = Date.parse(nextEv.time) - Date.parse(ev.time);
        if (Number.isFinite(dt) && dt >= 0) existing.durations.push(dt);
      }
      stepMap.set(stepId, existing);
    }

    const allDecisionIds = [...decisionIds];
    const metadata: Record<string, unknown> = {
      sourceFormat: "ocel2",
      ...(allDecisionIds.length ? { decisionId: allDecisionIds[0], decisionIds: allDecisionIds } : {}),
      ...(restricted ? { restricted: true } : {}),
    };

    cases.push({
      caseKey,
      events,
      objects,
      outcomeStatus,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      actors: [...actors],
      ...(departmentId ? { departmentId } : {}),
      metadata,
    });
  }

  const steps: ProcessStepDefinition[] = [...stepMap.values()].map((s) => ({
    id: s.id,
    name: s.name,
    app: s.app,
    ...(s.role ? { role: s.role } : {}),
    ...(s.durations.length
      ? { avgDurationMs: Math.round(s.durations.reduce((sum, v) => sum + v, 0) / s.durations.length) }
      : {}),
    transitionsTo: [...s.transitions],
  }));

  return {
    cases,
    steps,
    ontologyMappings: [...mappingCounts.values()],
    warnings,
  };
}
