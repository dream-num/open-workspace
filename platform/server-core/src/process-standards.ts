import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ImportedCaseOutcomeStatus,
  ProcessContextRequest,
  ProcessContextResult,
  ProcessImportedCaseRecord,
  ProcessStandardsFormat,
  ProcessStandardsImportRecord,
} from "@open-workspace/core/process-standards";
import { token } from "./module.ts";

/*
 * Persistence contract & cross-module port for BP80 — Process Standards at the Edges (Y.8, Y.10, Z.17 E.13).
 *
 * - `PROCESS_STANDARDS_REPOSITORY`: persists `process_standards_imports` (migration 810) and
 *   `process_imported_cases` (migration 811) across SQLite, PostgreSQL, and in-memory test stores.
 * - `PROCESS_CONTEXT_PORT`: provided by `modules/models/server` and consumed optionally (`on-use`) by
 *   `modules/copilot/server` for `copilot.process.context` (zero module-to-module imports).
 */

export interface ProcessStandardsImportFilter {
  format?: ProcessStandardsFormat;
  processId?: string;
  limit?: number;
}

export interface ProcessImportedCaseFilter {
  importId?: string;
  processId?: string;
  outcomeStatus?: ImportedCaseOutcomeStatus;
  departmentId?: string;
  limit?: number;
}

export interface ProcessStandardsStore {
  putImport(record: ProcessStandardsImportRecord): Promise<void>;
  getImport(workspaceId: string, id: string): Promise<ProcessStandardsImportRecord | undefined>;
  listImports(workspaceId: string, filter?: ProcessStandardsImportFilter): Promise<ProcessStandardsImportRecord[]>;

  putImportedCase(record: ProcessImportedCaseRecord): Promise<void>;
  putImportedCases(records: readonly ProcessImportedCaseRecord[]): Promise<void>;
  getImportedCase(workspaceId: string, id: string): Promise<ProcessImportedCaseRecord | undefined>;
  listImportedCases(workspaceId: string, filter?: ProcessImportedCaseFilter): Promise<ProcessImportedCaseRecord[]>;
}

export interface ProcessStandardsRepository extends ProcessStandardsStore {
  atomically<T>(work: (store: ProcessStandardsStore) => Promise<T>): Promise<T>;
}

export const PROCESS_STANDARDS_REPOSITORY = token<ProcessStandardsRepository>(
  "workspace.process-standards-repository",
  "persistent storage for OCEL 2.0 / XES / BPMN 2.0 import receipts and imported process cases (migrations 810-811)",
);

export interface ProcessContextPort {
  getProcessContext(context: ExecutionContext, input: ProcessContextRequest): Promise<ProcessContextResult>;
}

export const PROCESS_CONTEXT_PORT = token<ProcessContextPort>(
  "models.process-context",
  "supplies usual process path, typical next steps, typical roles, and rights-filtered confirmed-success past cases for the Secretary (Y.10)",
  "on-use",
);

const clone = <T>(value: T): T => structuredClone(value);

export function memoryProcessStandards(): ProcessStandardsRepository {
  const imports = new Map<string, ProcessStandardsImportRecord>();
  const cases = new Map<string, ProcessImportedCaseRecord>();
  const key = (workspaceId: string, id: string) => `${workspaceId}\0${id}`;

  const store: ProcessStandardsStore = {
    async putImport(record) {
      imports.set(key(record.workspaceId, record.id), clone(record));
    },
    async getImport(workspaceId, id) {
      const found = imports.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listImports(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));
      return [...imports.values()]
        .filter((row) =>
          row.workspaceId === workspaceId
          && (!filter.format || row.format === filter.format)
          && (!filter.processId || row.processId === filter.processId))
        .sort((a, b) => b.importedAt - a.importedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async putImportedCase(record) {
      cases.set(key(record.workspaceId, record.id), clone(record));
    },
    async putImportedCases(records) {
      for (const record of records) {
        cases.set(key(record.workspaceId, record.id), clone(record));
      }
    },
    async getImportedCase(workspaceId, id) {
      const found = cases.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listImportedCases(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(filter.limit ?? 200, 2000));
      return [...cases.values()]
        .filter((row) =>
          row.workspaceId === workspaceId
          && (!filter.importId || row.importId === filter.importId)
          && (!filter.processId || row.processId === filter.processId)
          && (!filter.outcomeStatus || row.outcomeStatus === filter.outcomeStatus)
          && (!filter.departmentId || row.departmentId === filter.departmentId))
        .sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0) || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
  };

  return {
    ...store,
    atomically: (work) => work(store),
  };
}
