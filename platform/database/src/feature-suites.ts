import { isFeatureSuiteId, type FeatureSuiteOverride } from "@open-workspace/core/feature-suites";
import type { FeatureSuitesRepository } from "@open-workspace/server-core/feature-suites";
import { primaryBatch } from "./postgres/credential-reads.ts";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP93: Workspace Feature Suites (migration 801).
 *
 * Paired SQLite & PostgreSQL migration and repository implementation:
 *   - 801: `workspace_feature_suites` storing per-workspace Feature Suite ON/OFF overrides.
 *   - 864: migrate existing overrides and the suite constraint together on both engines.
 *
 * Carries `ON DELETE CASCADE` from `workspaces (id)`.
 */

const migration801 = (big: string, app: "decisions" | "projects" = "decisions") => `
  CREATE TABLE workspace_feature_suites (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    suite_id TEXT NOT NULL CHECK (suite_id IN (
      'workspace.core',
      'automation.flows',
      '${app}.core',
      '${app}.governance',
      'policies',
      'ai.assistant',
      'ai.operations',
      'ai.extraction'
    )),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, suite_id)
  );
  CREATE INDEX workspace_feature_suites_workspace
    ON workspace_feature_suites (workspace_id, updated_at DESC);
`;

const migration864 = (big: string) => `
  CREATE TEMP TABLE previous_feature_suites AS SELECT * FROM workspace_feature_suites;
  DROP TABLE workspace_feature_suites;
  ${migration801(big, "projects")}
  INSERT INTO workspace_feature_suites (workspace_id, suite_id, enabled, updated_by, updated_at)
    SELECT workspace_id, CASE suite_id
      WHEN 'decisions.core' THEN 'projects.core'
      WHEN 'decisions.governance' THEN 'projects.governance'
      ELSE suite_id END, enabled, updated_by, updated_at
    FROM previous_feature_suites;
  DROP TABLE previous_feature_suites;
`;

export const featureSuitesMigrations: Migration[] = [
  {
    id: 801,
    name: "workspace_feature_suites",
    sqlite: migration801("INTEGER"),
    postgres: migration801("BIGINT"),
  },
  {
    id: 864,
    name: "projects: preserve feature suite overrides",
    removes: { since: "0.1.0" },
    dataMigration: {
      strategy: "copy-table",
      description: "Rebuild the suite constraint and copy every override, translating both legacy suite identifiers.",
    },
    sqlite: migration864("INTEGER"),
    postgres: migration864("BIGINT"),
  },
];

export const featureSuitesTables = ["workspace_feature_suites"] as const;

interface SuiteRow {
  workspace_id: string;
  suite_id: string;
  enabled: number | boolean;
  updated_by: string;
  updated_at: number | string;
}

function mapRow(row: SuiteRow): FeatureSuiteOverride | undefined {
  if (!isFeatureSuiteId(row.suite_id)) return undefined;
  return {
    suiteId: row.suite_id,
    enabled: Boolean(Number(row.enabled)),
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

export function sqliteFeatureSuites(database: SqliteDatabase): FeatureSuitesRepository {
  const listStmt = database.prepare(
    "SELECT workspace_id, suite_id, enabled, updated_by, updated_at FROM workspace_feature_suites WHERE workspace_id = ? ORDER BY suite_id ASC",
  );
  const upsertStmt = database.prepare(`
    INSERT INTO workspace_feature_suites (workspace_id, suite_id, enabled, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, suite_id) DO UPDATE SET
      enabled = excluded.enabled,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `);

  return sqliteRepositoryOf<FeatureSuitesRepository>(database, {
    list: (workspace) =>
      (listStmt.all(workspace) as SuiteRow[])
        .map(mapRow)
        .filter((entry): entry is FeatureSuiteOverride => Boolean(entry)),
    putMany: (workspace, overrides) => {
      if (!overrides.length) return;
      const at = overrides[0]?.updatedAt ?? Date.now();
      for (const item of overrides) {
        upsertStmt.run(
          workspace,
          item.suiteId,
          item.enabled ? 1 : 0,
          item.updatedBy ?? "system",
          item.updatedAt ?? at,
        );
      }
    },
  }, { joins: true });
}

export function postgresFeatureSuites(database: PostgresDatabase): FeatureSuitesRepository {
  const suites = primaryBatch(database.primary, async (on, workspace, _keys: string[]) => {
    const result = await on.query<SuiteRow>(
      'SELECT workspace_id, suite_id, enabled, updated_by, updated_at FROM workspace_feature_suites WHERE workspace_id = $1 ORDER BY suite_id COLLATE "C" ASC',
      [workspace],
    );
    return result.rows;
  });
  return pgRepositoryOf<FeatureSuitesRepository>(database, {
    list: async (on, workspace) => {
      return (await suites(on, workspace, workspace)).map(mapRow).filter((entry): entry is FeatureSuiteOverride => Boolean(entry));
    },
    putMany: async (on, workspace, overrides) => {
      if (!overrides.length) return;
      const at = overrides[0]?.updatedAt ?? Date.now();
      for (const item of overrides) {
        await on.query(
          `INSERT INTO workspace_feature_suites (workspace_id, suite_id, enabled, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (workspace_id, suite_id) DO UPDATE SET
             enabled = EXCLUDED.enabled,
             updated_by = EXCLUDED.updated_by,
             updated_at = EXCLUDED.updated_at`,
          [
            workspace,
            item.suiteId,
            item.enabled ? 1 : 0,
            item.updatedBy ?? "system",
            item.updatedAt ?? at,
          ],
        );
      }
    },
  }, { joins: true });
}
