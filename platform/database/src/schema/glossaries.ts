import type { Glossary, GlossarySummary } from "@open-workspace/core/glossaries";
import type { Migration } from "./migration.ts";

const table = `
  CREATE TABLE organization_glossaries (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_language TEXT NOT NULL,
    target_language TEXT NOT NULL,
    terms TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
`;
export const glossaryMigration: Migration = { id: 163, name: "organization translation glossaries", sqlite: table, postgres: table };

export interface GlossaryRow { id: string; source_language: string; target_language: string; terms: string; version: number }
export function glossaryOf(row: GlossaryRow): Glossary {
  return { id: row.id, from: row.source_language, to: row.target_language, terms: JSON.parse(row.terms), version: row.version };
}
export function glossarySummaryOf(row: GlossaryRow): GlossarySummary {
  const parsed = JSON.parse(row.terms);
  return {
    id: row.id,
    from: row.source_language,
    to: row.target_language,
    termCount: Array.isArray(parsed) ? parsed.length : 0,
    version: row.version,
  };
}
export function filterGlossaryRows(rows: readonly GlossaryRow[], filter?: { to?: string; query?: string; limit?: number }): GlossarySummary[] {
  const target = filter?.to?.trim().toLowerCase();
  const query = filter?.query?.trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, filter?.limit ?? 50));
  const out: GlossarySummary[] = [];
  for (const row of rows) {
    if (target && row.target_language.toLowerCase() !== target) continue;
    if (query) {
      const hay = `${row.id} ${row.source_language} ${row.target_language}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }
    out.push(glossarySummaryOf(row));
    if (out.length >= limit) break;
  }
  return out;
}
export const glossaryColumns = "workspace_id, id, source_language, target_language, terms, version";
export const updateGlossary = " ON CONFLICT (workspace_id, id) DO UPDATE SET source_language=excluded.source_language, target_language=excluded.target_language, terms=excluded.terms, version=excluded.version";
export const glossaryValues = (workspace: string, { id, from, to, terms, version }: Glossary) => [workspace, id, from, to, JSON.stringify(terms), version];
