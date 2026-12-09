import type {
  ImportedCaseOutcomeStatus,
  ProcessImportedCaseEvent,
  ProcessImportedCaseObject,
  ProcessImportedCaseRecord,
  ProcessStandardsFormat,
  ProcessStandardsImportRecord,
} from "@open-workspace/core/process-standards";
import type { ProcessStandardsRepository } from "@open-workspace/server-core/process-standards";
import { repositoryOf as pgRepoOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepoOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP80 — Process Standards at the Edges (Part Y.8, Y.10, Z.17 E.13):
 *   - Migration 810: `process_standards_imports` (OCEL 2.0 JSON/SQLite, XES, BPMN 2.0 import receipts)
 *   - Migration 811: `process_imported_cases` (imported cases indexed on `(workspace_id, process_id, outcome_status)`)
 * Strictly additive, paired SQLite & PostgreSQL, ON DELETE CASCADE from `workspaces(id)`.
 */

const migration810 = (big: string) => `
  CREATE TABLE process_standards_imports (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    format TEXT NOT NULL CHECK (format IN ('ocel2_json', 'ocel2_sqlite', 'xes', 'bpmn2')),
    source_name TEXT NOT NULL,
    process_id TEXT NOT NULL,
    event_count INTEGER NOT NULL DEFAULT 0 CHECK (event_count >= 0),
    object_count INTEGER NOT NULL DEFAULT 0 CHECK (object_count >= 0),
    case_count INTEGER NOT NULL DEFAULT 0 CHECK (case_count >= 0),
    warnings_json TEXT NOT NULL DEFAULT '[]',
    imported_by TEXT NOT NULL,
    imported_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX process_standards_imports_ws_at ON process_standards_imports (workspace_id, imported_at DESC);
  CREATE INDEX process_standards_imports_process ON process_standards_imports (workspace_id, process_id, imported_at DESC);
`;

const migration811 = (big: string) => `
  CREATE TABLE process_imported_cases (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    import_id TEXT NOT NULL,
    process_id TEXT NOT NULL,
    case_key TEXT NOT NULL,
    events_json TEXT NOT NULL,
    objects_json TEXT NOT NULL,
    outcome_status TEXT NOT NULL CHECK (outcome_status IN ('completed_in_business_terms', 'failed', 'unknown')),
    started_at ${big},
    ended_at ${big},
    actors_json TEXT NOT NULL DEFAULT '[]',
    department_id TEXT,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, import_id) REFERENCES process_standards_imports (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX process_imported_cases_proc_outcome ON process_imported_cases (workspace_id, process_id, outcome_status);
  CREATE INDEX process_imported_cases_import ON process_imported_cases (workspace_id, import_id);
  CREATE INDEX process_imported_cases_dept ON process_imported_cases (workspace_id, department_id, outcome_status);
`;

export const processStandardsMigrations: readonly Migration[] = [
  {
    id: 810,
    name: "process_standards_imports_bp80",
    sqlite: migration810("INTEGER"),
    postgres: migration810("BIGINT"),
  },
  {
    id: 811,
    name: "process_imported_cases_bp80",
    sqlite: migration811("INTEGER"),
    postgres: migration811("BIGINT"),
  },
];

export const processStandardsTables = [
  "process_standards_imports",
  "process_imported_cases",
] as const;

// ---------------------------------------------------------------------------
// Row Types & Mappers
// ---------------------------------------------------------------------------

interface ImportRow {
  id: string;
  workspace_id: string;
  format: string;
  source_name: string;
  process_id: string;
  event_count: number | string;
  object_count: number | string;
  case_count: number | string;
  warnings_json: string;
  imported_by: string;
  imported_at: number | string;
}

interface ImportedCaseRow {
  id: string;
  workspace_id: string;
  import_id: string;
  process_id: string;
  case_key: string;
  events_json: string;
  objects_json: string;
  outcome_status: string;
  started_at: number | string | null;
  ended_at: number | string | null;
  actors_json: string;
  department_id: string | null;
  metadata_json: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function importFromRow(row: ImportRow): ProcessStandardsImportRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    format: row.format as ProcessStandardsFormat,
    sourceName: row.source_name,
    processId: row.process_id,
    eventCount: Number(row.event_count),
    objectCount: Number(row.object_count),
    caseCount: Number(row.case_count),
    warnings: parseJson<string[]>(row.warnings_json, []),
    importedBy: row.imported_by,
    importedAt: Number(row.imported_at),
  };
}

function importValues(r: ProcessStandardsImportRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.format,
    r.sourceName,
    r.processId,
    r.eventCount,
    r.objectCount,
    r.caseCount,
    JSON.stringify(r.warnings ?? []),
    r.importedBy,
    r.importedAt,
  ];
}

function caseFromRow(row: ImportedCaseRow): ProcessImportedCaseRecord {
  const metadata = row.metadata_json ? parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined) : undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    importId: row.import_id,
    processId: row.process_id,
    caseKey: row.case_key,
    events: parseJson<ProcessImportedCaseEvent[]>(row.events_json, []),
    objects: parseJson<ProcessImportedCaseObject[]>(row.objects_json, []),
    outcomeStatus: row.outcome_status as ImportedCaseOutcomeStatus,
    ...(row.started_at !== null && row.started_at !== undefined ? { startedAt: Number(row.started_at) } : {}),
    ...(row.ended_at !== null && row.ended_at !== undefined ? { endedAt: Number(row.ended_at) } : {}),
    actors: parseJson<string[]>(row.actors_json, []),
    ...(row.department_id ? { departmentId: row.department_id } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function caseValues(r: ProcessImportedCaseRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.importId,
    r.processId,
    r.caseKey,
    JSON.stringify(r.events ?? []),
    JSON.stringify(r.objects ?? []),
    r.outcomeStatus,
    r.startedAt ?? null,
    r.endedAt ?? null,
    JSON.stringify(r.actors ?? []),
    r.departmentId ?? null,
    r.metadata !== undefined ? JSON.stringify(r.metadata) : null,
  ];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

// ---------------------------------------------------------------------------
// SQLite Repository
// ---------------------------------------------------------------------------

export function sqliteProcessStandards(database: SqliteDatabase): ProcessStandardsRepository {
  const sql = (text: string) => database.prepare(text);

  const upsertImport = sql(`INSERT INTO process_standards_imports (
      id, workspace_id, format, source_name, process_id, event_count, object_count,
      case_count, warnings_json, imported_by, imported_at
    ) VALUES (${marks(11)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      format = excluded.format,
      source_name = excluded.source_name,
      process_id = excluded.process_id,
      event_count = excluded.event_count,
      object_count = excluded.object_count,
      case_count = excluded.case_count,
      warnings_json = excluded.warnings_json,
      imported_by = excluded.imported_by,
      imported_at = excluded.imported_at`);

  const getImportSql = sql("SELECT * FROM process_standards_imports WHERE workspace_id = ? AND id = ?");

  const upsertCase = sql(`INSERT INTO process_imported_cases (
      id, workspace_id, import_id, process_id, case_key, events_json, objects_json,
      outcome_status, started_at, ended_at, actors_json, department_id, metadata_json
    ) VALUES (${marks(13)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      import_id = excluded.import_id,
      process_id = excluded.process_id,
      case_key = excluded.case_key,
      events_json = excluded.events_json,
      objects_json = excluded.objects_json,
      outcome_status = excluded.outcome_status,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      actors_json = excluded.actors_json,
      department_id = excluded.department_id,
      metadata_json = excluded.metadata_json`);

  const getCaseSql = sql("SELECT * FROM process_imported_cases WHERE workspace_id = ? AND id = ?");

  return sqliteRepoOf<ProcessStandardsRepository>(database, {
    putImport: (record) => {
      upsertImport.run(...importValues(record));
    },
    getImport: (workspaceId, id) => {
      const row = getImportSql.get(workspaceId, id) as ImportRow | undefined;
      return row ? importFromRow(row) : undefined;
    },
    listImports: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.format) { where.push("format = ?"); params.push(filter.format); }
      if (filter.processId) { where.push("process_id = ?"); params.push(filter.processId); }
      const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
      params.push(limit);
      const rows = sql(
        `SELECT * FROM process_standards_imports WHERE ${where.join(" AND ")} ORDER BY imported_at DESC, id ASC LIMIT ?`,
      ).all(...params) as ImportRow[];
      return rows.map(importFromRow);
    },

    putImportedCase: (record) => {
      upsertCase.run(...caseValues(record));
    },
    putImportedCases: (records) => {
      for (const record of records) {
        upsertCase.run(...caseValues(record));
      }
    },
    getImportedCase: (workspaceId, id) => {
      const row = getCaseSql.get(workspaceId, id) as ImportedCaseRow | undefined;
      return row ? caseFromRow(row) : undefined;
    },
    listImportedCases: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.importId) { where.push("import_id = ?"); params.push(filter.importId); }
      if (filter.processId) { where.push("process_id = ?"); params.push(filter.processId); }
      if (filter.outcomeStatus) { where.push("outcome_status = ?"); params.push(filter.outcomeStatus); }
      if (filter.departmentId) { where.push("department_id = ?"); params.push(filter.departmentId); }
      const limit = Math.max(1, Math.min(filter.limit ?? 200, 2000));
      params.push(limit);
      const rows = sql(
        `SELECT * FROM process_imported_cases WHERE ${where.join(" AND ")} ORDER BY COALESCE(ended_at, started_at, 0) DESC, id ASC LIMIT ?`,
      ).all(...params) as ImportedCaseRow[];
      return rows.map(caseFromRow);
    },
  });
}

// ---------------------------------------------------------------------------
// PostgreSQL Repository
// ---------------------------------------------------------------------------

export function postgresProcessStandards(database: PostgresDatabase): ProcessStandardsRepository {
  return pgRepoOf<ProcessStandardsRepository>(database, {
    putImport: async (on, record) => {
      await on.query(
        `INSERT INTO process_standards_imports (
           id, workspace_id, format, source_name, process_id, event_count, object_count,
           case_count, warnings_json, imported_by, imported_at
         ) VALUES (${ph(11)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           format = EXCLUDED.format,
           source_name = EXCLUDED.source_name,
           process_id = EXCLUDED.process_id,
           event_count = EXCLUDED.event_count,
           object_count = EXCLUDED.object_count,
           case_count = EXCLUDED.case_count,
           warnings_json = EXCLUDED.warnings_json,
           imported_by = EXCLUDED.imported_by,
           imported_at = EXCLUDED.imported_at`,
        importValues(record),
      );
    },
    getImport: async (on, workspaceId, id) => {
      const row = (await on.query<ImportRow>(
        "SELECT * FROM process_standards_imports WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? importFromRow(row) : undefined;
    },
    listImports: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.format) { params.push(filter.format); where.push(`format = $${params.length}`); }
      if (filter.processId) { params.push(filter.processId); where.push(`process_id = $${params.length}`); }
      params.push(Math.max(1, Math.min(filter.limit ?? 100, 500)));
      return (await on.query<ImportRow>(
        `SELECT * FROM process_standards_imports WHERE ${where.join(" AND ")} ORDER BY imported_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(importFromRow);
    },

    putImportedCase: async (on, record) => {
      await on.query(
        `INSERT INTO process_imported_cases (
           id, workspace_id, import_id, process_id, case_key, events_json, objects_json,
           outcome_status, started_at, ended_at, actors_json, department_id, metadata_json
         ) VALUES (${ph(13)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           import_id = EXCLUDED.import_id,
           process_id = EXCLUDED.process_id,
           case_key = EXCLUDED.case_key,
           events_json = EXCLUDED.events_json,
           objects_json = EXCLUDED.objects_json,
           outcome_status = EXCLUDED.outcome_status,
           started_at = EXCLUDED.started_at,
           ended_at = EXCLUDED.ended_at,
           actors_json = EXCLUDED.actors_json,
           department_id = EXCLUDED.department_id,
           metadata_json = EXCLUDED.metadata_json`,
        caseValues(record),
      );
    },
    putImportedCases: async (on, records) => {
      for (const record of records) {
        await on.query(
          `INSERT INTO process_imported_cases (
             id, workspace_id, import_id, process_id, case_key, events_json, objects_json,
             outcome_status, started_at, ended_at, actors_json, department_id, metadata_json
           ) VALUES (${ph(13)})
           ON CONFLICT (workspace_id, id) DO UPDATE SET
             import_id = EXCLUDED.import_id,
             process_id = EXCLUDED.process_id,
             case_key = EXCLUDED.case_key,
             events_json = EXCLUDED.events_json,
             objects_json = EXCLUDED.objects_json,
             outcome_status = EXCLUDED.outcome_status,
             started_at = EXCLUDED.started_at,
             ended_at = EXCLUDED.ended_at,
             actors_json = EXCLUDED.actors_json,
             department_id = EXCLUDED.department_id,
             metadata_json = EXCLUDED.metadata_json`,
          caseValues(record),
        );
      }
    },
    getImportedCase: async (on, workspaceId, id) => {
      const row = (await on.query<ImportedCaseRow>(
        "SELECT * FROM process_imported_cases WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? caseFromRow(row) : undefined;
    },
    listImportedCases: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.importId) { params.push(filter.importId); where.push(`import_id = $${params.length}`); }
      if (filter.processId) { params.push(filter.processId); where.push(`process_id = $${params.length}`); }
      if (filter.outcomeStatus) { params.push(filter.outcomeStatus); where.push(`outcome_status = $${params.length}`); }
      if (filter.departmentId) { params.push(filter.departmentId); where.push(`department_id = $${params.length}`); }
      params.push(Math.max(1, Math.min(filter.limit ?? 200, 2000)));
      return (await on.query<ImportedCaseRow>(
        `SELECT * FROM process_imported_cases WHERE ${where.join(" AND ")} ORDER BY COALESCE(ended_at, started_at, 0) DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(caseFromRow);
    },
  });
}
