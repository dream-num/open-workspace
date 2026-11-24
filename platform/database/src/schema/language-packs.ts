import type { LanguagePackVersion } from "@open-workspace/core/language-packs";
import type { StoredPack } from "@open-workspace/server-core/language-packs";
import type { Migration } from "./migration.ts";

// Every version of an organization's pack for a language is a row that is never changed: a rollback adds a row.
const table = `
  CREATE TABLE language_packs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    locale TEXT NOT NULL,
    version INTEGER NOT NULL,
    kind TEXT NOT NULL,
    hash TEXT NOT NULL,
    entries TEXT NOT NULL,
    entry_count INTEGER NOT NULL,
    reviewed_count INTEGER NOT NULL,
    glossary TEXT,
    restores INTEGER,
    published_by TEXT NOT NULL,
    published_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, locale, version)
  );
`;
export const languagePackMigration: Migration = { id: 201, name: "the organizations' published language packs", sqlite: table, postgres: table };
export const languagePackTables = ["language_packs"] as const;

export interface LanguagePackRow {
  locale: string; version: number | string; kind: string; hash: string; entries?: string; entry_count: number | string; reviewed_count: number | string;
  glossary: string | null; restores: number | string | null; published_by: string; published_at: string;
}
export const versionColumns = "locale, version, kind, hash, entry_count, reviewed_count, glossary, restores, published_by, published_at";
export function versionOf(row: LanguagePackRow): LanguagePackVersion {
  return {
    locale: row.locale, version: Number(row.version), kind: row.kind as LanguagePackVersion["kind"], hash: row.hash,
    entries: Number(row.entry_count), reviewed: Number(row.reviewed_count), ...(row.glossary ? { glossary: row.glossary } : {}),
    ...(row.restores !== null ? { restores: Number(row.restores) } : {}), publishedBy: row.published_by, publishedAt: row.published_at,
  };
}
export const packOf = (row: LanguagePackRow): StoredPack => ({ version: versionOf(row), entries: JSON.parse(row.entries ?? "{}") });
export const packColumns = `workspace_id, ${versionColumns}, entries`;
export const packValues = (workspace: string, { version: pack, entries }: StoredPack) => [
  workspace, pack.locale, pack.version, pack.kind, pack.hash, pack.entries, pack.reviewed, pack.glossary ?? null, pack.restores ?? null,
  pack.publishedBy, pack.publishedAt, JSON.stringify(entries),
];
