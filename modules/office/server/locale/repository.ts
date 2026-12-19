import type { HiddenStarter, LibraryType, OrgTemplateKind, OrgTemplateSummary } from "@open-workspace/core/document-management";
import type { CsvImportRecord, ExportContext, SettingsOrigin } from "@open-workspace/core/office-locale";
import type { OrgStyleTemplateCandidate } from "@open-workspace/server-core/learning";
import { token } from "@open-workspace/server-core/module";
import type { ReviewRepository } from "../review/records.ts";

export type { DocumentReviewRecord, ReviewRepository, WorktreeRecord } from "../review/records.ts";

/*
 * What the Office module keeps beside the documents, in the workspace database (G6): a document's own locale and
 * the context each export was made with, and its "Agent changes need review" setting with the record of its worktrees
 * (AP5, review/records.ts). The documents themselves are the collaboration service's and Drive's.
 * The SQL is in platform/database/src/{sqlite,postgres}/office.ts.
 */

export interface DocumentLocaleRecord {
  workspace: string;
  file: string;
  contentLanguage: string;
  calculationLocale: string;
  calculationTimeZone: string;
  origin: SettingsOrigin;
  version: number;
  imported?: CsvImportRecord;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  updatedBy: string;
}

export interface ExportRecord extends ExportContext {
  workspace: string;
  /** The task's id, or a key of its own for an export that ran outside a task. */
  id: string;
}

/** One section read aloud in a spoken document (BP19; GEN-007). */
export interface SpokenSectionSummary {
  index: number;
  heading: string;
  characters: number;
}

/** Record of a spoken audio file generated for a document at one revision (BP19; GEN-007). */
export interface SpokenDocumentRecord {
  workspace: string;
  id: string;
  source: string;
  file: string;
  sourceRevision: number;
  mediaType: string;
  sections: SpokenSectionSummary[];
  task?: string;
  createdAt: number;
  createdBy: string;
}

/** Provenance of one `=AI()` cell or batch range evaluation on a spreadsheet (BP28; SAI-001). */
export interface AiCellProvenanceEntry {
  cell: string;
  prompt: string;
  contextRange?: string;
  value: string;
}

export interface AiCellProvenanceRecord {
  workspace: string;
  id: string;
  file: string;
  sheet: string;
  targetRange: string;
  capability: string;
  sourceRevision: number;
  resultRevision: number;
  cells: AiCellProvenanceEntry[];
  createdAt: number;
  createdBy: string;
}

/** The owning workspace is retained even for an entry shared across the deployment. */
export interface LibraryTypeRecord extends LibraryType {
  workspace: string;
}

/** Record of an organization template stored in the template gallery (BP30; DOCM-004). */
export interface OrgTemplateRecord extends OrgTemplateSummary {
  workspace: string;
  snapshot: unknown;
}

/** A template without its content, which carries its pictures and may be many megabytes: what a list reads. */
export type OrgTemplateEntry = Omit<OrgTemplateRecord, "snapshot">;

export interface OfficeRepository extends ReviewRepository {
  locale(workspace: string, file: string): Promise<DocumentLocaleRecord | undefined>;
  /** Keeps `record` when the document has no settings yet. Answers the settings that are kept, the first ones to arrive. */
  fixLocale(record: DocumentLocaleRecord): Promise<DocumentLocaleRecord>;
  /** Writes `record` when the kept settings are still at `expectedVersion`. Answers whether it did. */
  updateLocale(record: DocumentLocaleRecord, expectedVersion: number): Promise<boolean>;
  export(workspace: string, id: string): Promise<ExportRecord | undefined>;
  exportOf(workspace: string, file: string): Promise<ExportRecord | undefined>;
  /** Keeps an export's context unless one is kept under its id already, and answers the one that is kept. */
  fixExport(record: ExportRecord): Promise<ExportRecord>;
  /** Names the file an export made. */
  exported(workspace: string, id: string, file: string): Promise<void>;
  /** Keeps a spoken document record unless one exists under its id already, and returns the stored record. */
  saveSpokenDocument(record: SpokenDocumentRecord): Promise<SpokenDocumentRecord>;
  /** Latest spoken audio record created for a source document, or undefined. */
  latestSpokenDocument(workspace: string, source: string): Promise<SpokenDocumentRecord | undefined>;
  /** Spoken audio record by its id, or undefined. */
  spokenDocument(workspace: string, id: string): Promise<SpokenDocumentRecord | undefined>;
  /** Records provenance for an `=AI()` cell or range evaluation (idempotent by id). */
  saveAiProvenance(record: AiCellProvenanceRecord): Promise<AiCellProvenanceRecord>;
  /** Lists recent AI cell provenance records for a file, newest first. */
  listAiProvenance(workspace: string, file: string, limit?: number): Promise<AiCellProvenanceRecord[]>;
  /** Visibility overrides are separate from uploaded content. */
  hiddenStarters(workspace: string): Promise<HiddenStarter[]>;
  setStarterHidden(workspace: string, starter: HiddenStarter, hidden: boolean): Promise<boolean>;
  /** Types owned by this workspace and the types shared deployment-wide. */
  templateTypes(workspace: string): Promise<LibraryTypeRecord[]>;
  createTemplateType(record: LibraryTypeRecord): Promise<void>;
  updateTemplateType(record: LibraryTypeRecord, expectedVersion: number): Promise<boolean>;
  /** Organization template gallery records (BP30; DOCM-004). */
  orgTemplates(workspace: string, filter?: { id?: string; kind?: OrgTemplateKind; includeArchived?: boolean; includeDeployment?: boolean }): Promise<OrgTemplateEntry[]>;
  /** One template with its content. */
  orgTemplate(workspace: string, id: string, includeDeployment?: boolean): Promise<OrgTemplateRecord | undefined>;
  createOrgTemplate(record: OrgTemplateRecord): Promise<void>;
  updateOrgTemplate(record: OrgTemplateRecord, expectedVersion: number): Promise<boolean>;
  deleteOrgTemplate(workspace: string, id: string, expectedVersion: number): Promise<boolean>;
  atomically<T>(change: (store: OfficeRepository) => Promise<T>): Promise<T>;
}

export const OFFICE_REPOSITORY = token<OfficeRepository>("office.repository", "where a document's locale and the context of its exports are kept");

/** Learning can use only templates published by and for the whole organization. */
export async function organizationStyleTemplates(office: OfficeRepository, workspace: string): Promise<OrgStyleTemplateCandidate[]> {
  const [entries, types] = await Promise.all([office.orgTemplates(workspace), office.templateTypes(workspace)]);
  const available = new Map(types.filter(type => type.workspace === workspace && type.scope === "organization" && !type.archived)
    .map(type => [type.id, type]));
  const result: OrgStyleTemplateCandidate[] = [];
  for (const entry of entries) {
    const type = entry.typeId ? available.get(entry.typeId) : undefined;
    if (entry.typeId && type?.kind !== entry.kind) continue;
    const { id, title, description, kind, preview, sourceFileId, updatedAt } = entry;
    result.push({ id, title, description, kind, preview, ...(sourceFileId ? { sourceFileId } : {}), updatedAt, category: type?.name ?? entry.category });
  }
  return result;
}
