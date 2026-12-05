import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  diffSchemaSnapshots,
  evaluatePrMigrationGate,
  introspectPostgresSchema,
  introspectSqliteSchema,
  isSafeTypeTransition,
  runSchemaSnapshotChecks,
  validateDataPreservingMigrations,
  writeSchemaSnapshots,
} from "./schema-snapshot.mjs";

const baseMigrations = () => [
  {
    id: 1,
    name: "workspaces",
    sqlite: "CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
    postgres: "CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  },
  {
    id: 2,
    name: "items",
    sqlite: `
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        notes TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        budget BIGINT
      );
      CREATE INDEX items_ws ON items (workspace_id);
    `,
    postgres: `
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        notes TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        budget BIGINT
      );
      CREATE INDEX items_ws ON items (workspace_id);
    `,
  },
];

test("committed live SQLite and PostgreSQL schema snapshots pass runSchemaSnapshotChecks (STAB-BP-001)", async () => {
  const result = await runSchemaSnapshotChecks({
    requirePostgres: Boolean(process.env.WORKSPACE_TEST_DATABASE_URL),
  });
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.ok(result.summary.sqliteTables >= 300);
  assert.ok(result.summary.postgresTables >= 300);
  assert.ok(result.summary.migrationCount >= 200);
  if (process.env.WORKSPACE_TEST_DATABASE_URL) {
    assert.equal(result.summary.postgresLiveChecked, true);
  }
});

test("detects unmigrated schema drift against committed SQLite and PostgreSQL snapshots", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-schema-drift-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqliteSnapPath = join(dir, "schema-snapshot.sqlite.json");
  const pgSnapPath = join(dir, "schema-snapshot.postgres.json");
  const baselinePath = join(dir, "stability-baseline.json");

  const base = baseMigrations();
  await writeSchemaSnapshots({
    migrations: base,
    sqliteSnapshotPath: sqliteSnapPath,
    postgresSnapshotPath: pgSnapPath,
    sqliteOnly: true,
  });
  // Create a matching fake PG snapshot for offline hash check.
  const sqliteSnap = JSON.parse(readFileSync(sqliteSnapPath, "utf8"));
  writeFileSync(pgSnapPath, JSON.stringify({ ...sqliteSnap, engine: "postgres" }, null, 2));
  writeFileSync(baselinePath, JSON.stringify({ schemaVersion: 1, mode: "pre-release", cascadeAllowlist: {} }));

  // Clean check passes (offline hash-check mode for PG).
  const ok = await runSchemaSnapshotChecks({
    migrations: base,
    sqliteSnapshotPath: sqliteSnapPath,
    postgresSnapshotPath: pgSnapPath,
    baselinePath,
    postgresUrl: null,
  });
  assert.equal(ok.ok, true, ok.problems.join("\n"));

  // Adding a migration without regenerating snapshots triggers drift failure on BOTH engines.
  const withAdditive = [
    ...base,
    {
      id: 3,
      name: "add summary column",
      sqlite: "ALTER TABLE items ADD COLUMN summary TEXT",
      postgres: "ALTER TABLE items ADD COLUMN summary TEXT",
    },
  ];
  const drifted = await runSchemaSnapshotChecks({
    migrations: withAdditive,
    sqliteSnapshotPath: sqliteSnapPath,
    postgresSnapshotPath: pgSnapPath,
    baselinePath,
    postgresUrl: null,
  });
  assert.equal(drifted.ok, false);
  const msg = drifted.problems.join("\n");
  assert.match(msg, /SQLite schema drift detected/);
  assert.match(msg, /PostgreSQL schema snapshot .* is out of sync/);
});

test("detects edited or removed baselined migrations as hard baseline mutations", () => {
  const base = baseMigrations();
  const before = introspectSqliteSchema(base);

  const edited = [
    base[0],
    { ...base[1], sqlite: `${base[1].sqlite}\n-- altered` },
  ];
  const afterEdited = introspectSqliteSchema(edited);
  const diffEdited = diffSchemaSnapshots(before, afterEdited, []);
  assert.equal(diffEdited.baselineMutations.length, 1);
  assert.equal(diffEdited.baselineMutations[0].kind, "migration_edited");

  // Even WITH the `migration` PR label, editing a baselined migration is unconditionally refused.
  const gate = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before },
    headSnapshots: { sqlite: afterEdited },
    migrations: edited,
    prLabels: ["migration"],
    requireMigrationLabel: true,
  });
  assert.equal(gate.ok, false);
  assert.match(gate.problems.join("\n"), /never edit or remove an existing migration/);

  // Removing a baselined migration is also caught.
  const removed = [base[0]];
  const diffRemoved = diffSchemaSnapshots(before, introspectSqliteSchema(removed), []);
  assert.equal(diffRemoved.baselineMutations.length, 1);
  assert.equal(diffRemoved.baselineMutations[0].kind, "migration_removed");
});

test("detects table drop, table rename, column drop, column rename, NOT NULL without default, type narrowing, and TRUNCATE", () => {
  const base = baseMigrations();
  const before = introspectSqliteSchema(base);

  // 1. Table drop.
  const dropTableMig = { id: 3, name: "drop items", sqlite: "DROP TABLE items;", postgres: "DROP TABLE items;" };
  const dropTableDiff = diffSchemaSnapshots(before, introspectSqliteSchema([...base, dropTableMig]), [dropTableMig]);
  assert.ok(dropTableDiff.destructive.some((d) => d.kind === "table_dropped" && d.table === "items"));

  // 2. Table rename.
  const renameTableMig = { id: 3, name: "rename items", sqlite: "ALTER TABLE items RENAME TO records;", postgres: "ALTER TABLE items RENAME TO records;" };
  const renameTableDiff = diffSchemaSnapshots(before, introspectSqliteSchema([...base, renameTableMig]), [renameTableMig]);
  assert.ok(renameTableDiff.destructive.some((d) => d.kind === "table_renamed" && d.table === "items" && d.to === "records"));

  // 3. Column drop.
  const dropColMig = { id: 3, name: "drop notes", sqlite: "ALTER TABLE items DROP COLUMN notes;", postgres: "ALTER TABLE items DROP COLUMN notes;" };
  const dropColDiff = diffSchemaSnapshots(before, introspectSqliteSchema([...base, dropColMig]), [dropColMig]);
  assert.ok(dropColDiff.destructive.some((d) => d.kind === "column_dropped" && d.table === "items" && d.column === "notes"));

  // 4. Column rename.
  const renameColMig = { id: 3, name: "rename title", sqlite: "ALTER TABLE items RENAME COLUMN title TO heading;", postgres: "ALTER TABLE items RENAME COLUMN title TO heading;" };
  const renameColDiff = diffSchemaSnapshots(before, introspectSqliteSchema([...base, renameColMig]), [renameColMig]);
  assert.ok(renameColDiff.destructive.some((d) => d.kind === "column_renamed" && d.table === "items" && d.column === "title" && d.to === "heading"));

  // 5. Adding NOT NULL column without DEFAULT on existing table (detected directly from schema snapshot diff).
  const afterNotNullNoDefault = structuredClone(before);
  afterNotNullNoDefault.tables.items.columns.required_code = {
    type: "TEXT",
    notNull: true,
    default: null,
    generated: false,
    primaryKey: 0,
  };
  const notNullDiff = diffSchemaSnapshots(before, afterNotNullNoDefault, []);
  assert.ok(notNullDiff.destructive.some((d) => d.kind === "not_null_without_default" && d.table === "items" && d.column === "required_code"));

  // 6. Narrowing a column type (e.g. BIGINT -> INTEGER, TEXT -> INTEGER) and tightening nullability.
  const afterNarrowed = structuredClone(before);
  afterNarrowed.tables.items.columns.budget.type = "INTEGER";
  afterNarrowed.tables.items.columns.title.type = "INTEGER";
  afterNarrowed.tables.items.columns.notes.notNull = true;
  const narrowedDiff = diffSchemaSnapshots(before, afterNarrowed, []);
  assert.ok(narrowedDiff.destructive.some((d) => d.kind === "column_type_narrowed" && d.column === "budget"));
  assert.ok(narrowedDiff.destructive.some((d) => d.kind === "column_type_narrowed" && d.column === "title"));
  assert.ok(narrowedDiff.destructive.some((d) => d.kind === "column_made_not_null" && d.column === "notes"));

  // 7. TRUNCATE TABLE & DROP+CREATE of an existing table.
  const truncateMig = { id: 3, name: "wipe items", sqlite: "DELETE FROM items;", postgres: "TRUNCATE TABLE items;" };
  const truncateDiff = diffSchemaSnapshots({ ...before, engine: "postgres" }, { ...before, engine: "postgres" }, [truncateMig]);
  assert.ok(truncateDiff.destructive.some((d) => d.kind === "table_truncated" && d.table === "items"));

  const recreateMig = {
    id: 3,
    name: "recreate items",
    sqlite: "DROP TABLE items; CREATE TABLE items (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL);",
    postgres: "DROP TABLE items; CREATE TABLE items (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL);",
  };
  const recreateDiff = diffSchemaSnapshots(before, introspectSqliteSchema([...base, recreateMig]), [recreateMig]);
  assert.ok(recreateDiff.destructive.some((d) => d.kind === "table_recreated" && d.table === "items"));
});

test("isSafeTypeTransition permits widening and refuses narrowing or incompatible conversions", () => {
  // Safe widening.
  assert.equal(isSafeTypeTransition("smallint", "integer"), true);
  assert.equal(isSafeTypeTransition("integer", "bigint"), true);
  assert.equal(isSafeTypeTransition("integer", "text"), true);
  assert.equal(isSafeTypeTransition("character varying(50)", "character varying(200)"), true);
  assert.equal(isSafeTypeTransition("character varying(50)", "text"), true);
  assert.equal(isSafeTypeTransition("real", "double precision"), true);
  assert.equal(isSafeTypeTransition("numeric(10,2)", "numeric(14,4)"), true);

  // Destructive narrowing / incompatible.
  assert.equal(isSafeTypeTransition("bigint", "integer"), false);
  assert.equal(isSafeTypeTransition("integer", "smallint"), false);
  assert.equal(isSafeTypeTransition("text", "integer"), false);
  assert.equal(isSafeTypeTransition("text", "character varying(100)"), false);
  assert.equal(isSafeTypeTransition("character varying(200)", "character varying(50)"), false);
  assert.equal(isSafeTypeTransition("double precision", "integer"), false);
  assert.equal(isSafeTypeTransition("bytea", "text"), false);
  assert.equal(isSafeTypeTransition("numeric(10,2)", "numeric(8,2)"), false);
});

test("clean additive migrations pass without needing the migration PR label", () => {
  const base = baseMigrations();
  const before = introspectSqliteSchema(base);
  const additiveMig = {
    id: 3,
    name: "add tags table and optional/defaulted columns",
    sqlite: `
      CREATE TABLE item_tags (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag TEXT NOT NULL
      );
      ALTER TABLE items ADD COLUMN description TEXT;
      ALTER TABLE items ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX item_tags_item ON item_tags (item_id);
    `,
    postgres: `
      CREATE TABLE item_tags (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag TEXT NOT NULL
      );
      ALTER TABLE items ADD COLUMN description TEXT;
      ALTER TABLE items ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX item_tags_item ON item_tags (item_id);
    `,
  };
  const after = introspectSqliteSchema([...base, additiveMig]);
  const diff = diffSchemaSnapshots(before, after, [additiveMig]);
  assert.deepEqual(diff.baselineMutations, []);
  assert.deepEqual(diff.destructive, []);
  assert.ok(diff.additive.some((a) => a.kind === "table_added" && a.table === "item_tags"));
  assert.ok(diff.additive.some((a) => a.kind === "column_added" && a.column === "description"));
  assert.ok(diff.additive.some((a) => a.kind === "column_added" && a.column === "archived"));

  const gate = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before },
    headSnapshots: { sqlite: after },
    migrations: [...base, additiveMig],
    prLabels: ["wp", "area:database"],
    requireMigrationLabel: true,
  });
  assert.equal(gate.ok, true, gate.problems.join("\n"));
});

test("PR migration gate requires BOTH a data-preserving migration AND the `migration` label on destructive changes", () => {
  const base = baseMigrations();
  const before = introspectSqliteSchema(base);

  // Case A: Destructive rename WITHOUT dataMigration metadata fails even if `migration` label is present.
  const bareRename = {
    id: 3,
    name: "bare rename title",
    sqlite: "ALTER TABLE items RENAME COLUMN title TO heading;",
    postgres: "ALTER TABLE items RENAME COLUMN title TO heading;",
  };
  const afterBare = introspectSqliteSchema([...base, bareRename]);
  const noPreserveProblems = validateDataPreservingMigrations(
    diffSchemaSnapshots(before, afterBare, [bareRename]).destructive,
    [bareRename],
    "sqlite",
  );
  assert.equal(noPreserveProblems.length, 1);
  assert.match(noPreserveProblems[0], /requires a data-preserving forward migration/);

  // Case B: Data-preserving copy-table migration WITHOUT `migration` PR label fails with clear instructions.
  const copyMig = {
    id: 3,
    name: "copy items to items_v2",
    sqlite: `
      CREATE TABLE items_v2 (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        heading TEXT NOT NULL
      );
      INSERT INTO items_v2 (id, workspace_id, heading) SELECT id, workspace_id, title FROM items;
      DROP TABLE items;
      ALTER TABLE items_v2 RENAME TO items;
    `,
    postgres: `
      CREATE TABLE items_v2 (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        heading TEXT NOT NULL
      );
      INSERT INTO items_v2 (id, workspace_id, heading) SELECT id, workspace_id, title FROM items;
      DROP TABLE items;
      ALTER TABLE items_v2 RENAME TO items;
    `,
    dataMigration: {
      strategy: "copy-table",
      description: "Copies all existing items rows into items_v2 mapping title -> heading before replacing items.",
    },
  };
  const afterCopy = introspectSqliteSchema([...base, copyMig]);
  const missingLabel = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before },
    headSnapshots: { sqlite: afterCopy },
    migrations: [...base, copyMig],
    prLabels: ["wp", "area:database"],
    requireMigrationLabel: true,
  });
  assert.equal(missingLabel.ok, false);
  assert.match(missingLabel.problems.join("\n"), /without the `migration` pull request label/);

  // Case C: Same data-preserving migration WITH the `migration` PR label passes cleanly.
  const withLabel = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before },
    headSnapshots: { sqlite: afterCopy },
    migrations: [...base, copyMig],
    prLabels: ["wp", "area:database", "migration"],
    requireMigrationLabel: true,
  });
  assert.equal(withLabel.ok, true, withLabel.problems.join("\n"));
  assert.ok(withLabel.destructive.length > 0);
});

test("live PostgreSQL introspection detects NOT NULL without default, type narrowing, column drop, and passes additive migrations", async () => {
  const base = baseMigrations();
  const beforePg = await introspectPostgresSchema(base);
  assert.equal(beforePg.engine, "postgres");
  assert.equal(beforePg.tables.items.columns.budget.type, "bigint");

  // Additive migration on PostgreSQL.
  const additive = {
    id: 3,
    name: "pg additive",
    sqlite: "ALTER TABLE items ADD COLUMN tag TEXT DEFAULT 'general' NOT NULL;",
    postgres: "ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT 'general'; ALTER TABLE items ALTER COLUMN priority TYPE BIGINT;",
  };
  const afterAdditive = await introspectPostgresSchema([...base, additive]);
  const addDiff = diffSchemaSnapshots(beforePg, afterAdditive, [additive]);
  assert.deepEqual(addDiff.destructive, []);
  assert.ok(addDiff.additive.some((a) => a.kind === "column_added" && a.column === "tag"));
  assert.ok(addDiff.additive.some((a) => a.kind === "column_type_widened" && a.column === "priority"));

  // Destructive migration on PostgreSQL: NOT NULL without default + type narrowing (BIGINT -> INTEGER) + column drop.
  const destructive = {
    id: 3,
    name: "pg destructive",
    sqlite: "SELECT 1;",
    postgres: `
      ALTER TABLE items ADD COLUMN required_code TEXT NOT NULL;
      ALTER TABLE items ALTER COLUMN budget TYPE INTEGER;
      ALTER TABLE items DROP COLUMN notes;
    `,
  };
  const afterDestructive = await introspectPostgresSchema([...base, destructive]);
  const destDiff = diffSchemaSnapshots(beforePg, afterDestructive, [destructive]);
  assert.ok(destDiff.destructive.some((d) => d.kind === "not_null_without_default" && d.column === "required_code"));
  assert.ok(destDiff.destructive.some((d) => d.kind === "column_type_narrowed" && d.column === "budget"));
  assert.ok(destDiff.destructive.some((d) => d.kind === "column_dropped" && d.column === "notes"));
});
