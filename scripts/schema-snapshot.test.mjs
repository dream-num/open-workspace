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
  parsePrLabels,
  readGitFile,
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

  // Back-inserting a migration with id <= before.lastMigrationId is also caught unconditionally.
  const sparseBefore = introspectSqliteSchema([
    base[0],
    { ...base[1], id: 5 },
  ]);
  const backInserted = introspectSqliteSchema([
    base[0],
    { id: 3, name: "back inserted", sqlite: "SELECT 1;", postgres: "SELECT 1;" },
    { ...base[1], id: 5 },
  ]);
  const diffBackInserted = diffSchemaSnapshots(sparseBefore, backInserted, []);
  assert.equal(diffBackInserted.baselineMutations.length, 1);
  assert.equal(diffBackInserted.baselineMutations[0].kind, "migration_back_inserted");
  assert.equal(diffBackInserted.baselineMutations[0].migrationId, 3);
  const backGate = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: sparseBefore },
    headSnapshots: { sqlite: backInserted },
    migrations: [base[0], { id: 3, name: "back inserted", sqlite: "SELECT 1;", postgres: "SELECT 1;" }, { ...base[1], id: 5 }],
    prLabels: ["migration"],
    requireMigrationLabel: true,
  });
  assert.equal(backGate.ok, false);
  assert.match(backGate.problems.join("\n"), /back-inserted at or below baseline watermark 5/);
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
  assert.equal(isSafeTypeTransition("smallint", "real"), true);
  assert.equal(isSafeTypeTransition("smallint", "double precision"), true);
  assert.equal(isSafeTypeTransition("integer", "double precision"), true);
  assert.equal(isSafeTypeTransition("bigint", "numeric"), true);
  assert.equal(isSafeTypeTransition("character varying(50)", "character varying(200)"), true);
  assert.equal(isSafeTypeTransition("character varying(50)", "text"), true);
  assert.equal(isSafeTypeTransition("real", "double precision"), true);
  assert.equal(isSafeTypeTransition("numeric(10,2)", "numeric(14,4)"), true);

  // Destructive narrowing / incompatible.
  assert.equal(isSafeTypeTransition("bigint", "integer"), false);
  assert.equal(isSafeTypeTransition("integer", "smallint"), false);
  assert.equal(isSafeTypeTransition("integer", "real"), false);
  assert.equal(isSafeTypeTransition("bigint", "real"), false);
  assert.equal(isSafeTypeTransition("bigint", "double precision"), false);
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

test("DROP COLUMN + ADD COLUMN (column recreate) and schema-qualified DROP TABLE require the migration PR label", () => {
  const base = baseMigrations();
  const before = introspectSqliteSchema(base);

  // 1. DROP COLUMN + ADD COLUMN with the exact same name and type leaves schema columns identical,
  //    yet wipes every existing cell — must be flagged as `column_recreated` and require `migration` label.
  const recreateColMig = {
    id: 3,
    name: "recreate notes column",
    sqlite: `
      ALTER TABLE items DROP COLUMN notes;
      ALTER TABLE items ADD COLUMN notes TEXT;
    `,
    postgres: `
      ALTER TABLE public.items
        DROP COLUMN notes,
        ADD COLUMN notes TEXT;
    `,
    dataMigration: {
      strategy: "owner-approved-delete",
      description: "Owner approved clearing deprecated notes column values before recreating the column.",
    },
  };
  const afterSqlite = introspectSqliteSchema([...base, recreateColMig]);
  const sqliteDiff = diffSchemaSnapshots(before, afterSqlite, [recreateColMig]);
  assert.ok(
    sqliteDiff.destructive.some((d) => d.kind === "column_recreated" && d.table === "items" && d.column === "notes"),
    `expected column_recreated in SQLite diff, got ${JSON.stringify(sqliteDiff.destructive)}`,
  );

  // Also test PostgreSQL schema-qualified multi-action ALTER TABLE public.items DROP COLUMN notes, ADD COLUMN notes TEXT.
  const beforePgSim = { ...before, engine: "postgres" };
  const afterPgSim = { ...afterSqlite, engine: "postgres" };
  const pgDiff = diffSchemaSnapshots(beforePgSim, afterPgSim, [recreateColMig]);
  assert.ok(
    pgDiff.destructive.some((d) => d.kind === "column_recreated" && d.table === "items" && d.column === "notes"),
    `expected column_recreated in Postgres diff, got ${JSON.stringify(pgDiff.destructive)}`,
  );

  const missingLabelCol = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before, postgres: beforePgSim },
    headSnapshots: { sqlite: afterSqlite, postgres: afterPgSim },
    migrations: [...base, recreateColMig],
    prLabels: ["wp", "area:database"],
    requireMigrationLabel: true,
  });
  assert.equal(missingLabelCol.ok, false);
  assert.match(missingLabelCol.problems.join("\n"), /without the `migration` pull request label/);
  assert.match(missingLabelCol.problems.join("\n"), /drops and recreates existing column "items\.notes"/);

  const withLabelCol = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before, postgres: beforePgSim },
    headSnapshots: { sqlite: afterSqlite, postgres: afterPgSim },
    migrations: [...base, recreateColMig],
    prLabels: ["wp", "migration"],
    requireMigrationLabel: true,
  });
  assert.equal(withLabelCol.ok, true, withLabelCol.problems.join("\n"));

  // 2. Schema-qualified DROP TABLE public.items + CREATE TABLE public.items must be flagged as `table_recreated`.
  const qualifiedDropMig = {
    id: 3,
    name: "recreate qualified items table",
    sqlite: `
      DROP TABLE main.items;
      CREATE TABLE main.items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        notes TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        budget BIGINT
      );
    `,
    postgres: `
      DROP TABLE public.items;
      CREATE TABLE public.items (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        notes TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        budget BIGINT
      );
    `,
    dataMigration: {
      strategy: "owner-approved-delete",
      description: "Owner approved dropping and recreating items table from scratch during schema rebuild.",
    },
  };
  const afterQualifiedSqlite = introspectSqliteSchema([...base, qualifiedDropMig]);
  const qualSqliteDiff = diffSchemaSnapshots(before, afterQualifiedSqlite, [qualifiedDropMig]);
  assert.ok(
    qualSqliteDiff.destructive.some((d) => d.kind === "table_recreated" && d.table === "items"),
    `expected table_recreated for main.items, got ${JSON.stringify(qualSqliteDiff.destructive)}`,
  );
  const qualPgDiff = diffSchemaSnapshots(beforePgSim, { ...afterQualifiedSqlite, engine: "postgres" }, [qualifiedDropMig]);
  assert.ok(
    qualPgDiff.destructive.some((d) => d.kind === "table_recreated" && d.table === "items"),
    `expected table_recreated for public.items, got ${JSON.stringify(qualPgDiff.destructive)}`,
  );

  const missingLabelTbl = evaluatePrMigrationGate({
    baseSnapshots: { postgres: beforePgSim },
    headSnapshots: { postgres: { ...afterQualifiedSqlite, engine: "postgres" } },
    migrations: [...base, qualifiedDropMig],
    prLabels: ["area:database"],
    requireMigrationLabel: true,
  });
  assert.equal(missingLabelTbl.ok, false);
  assert.match(missingLabelTbl.problems.join("\n"), /without the `migration` pull request label/);
  assert.match(missingLabelTbl.problems.join("\n"), /drops and recreates existing table "items"/);
});

test("invalid or unfetched --base-ref and missing head snapshots fail closed", async () => {
  const bogusRef = "0000000000000000000000000000000000000000";
  assert.throws(
    () => readGitFile(bogusRef, "platform/database/schema-snapshot.sqlite.json"),
    /commit does not exist in local git history/,
  );

  // Valid commit (`HEAD`) with a nonexistent file genuinely returns `undefined`.
  assert.equal(readGitFile("HEAD", "path/that/does/not/exist/in/repo.json"), undefined);

  // Valid commit (`HEAD`) with an existing snapshot file reads its content cleanly.
  const headSnap = readGitFile("HEAD", "platform/database/schema-snapshot.sqlite.json");
  assert.ok(typeof headSnap === "string" && headSnap.length > 1000);

  // runSchemaSnapshotChecks fails closed when --base-ref does not exist in git history.
  const res = await runSchemaSnapshotChecks({
    postgresUrl: null,
    baseRef: bogusRef,
    prLabels: [],
    requireMigrationLabel: true,
  });
  assert.equal(res.ok, false);
  assert.match(res.problems.join("\n"), /Invalid or unfetched --base-ref/);

  // evaluatePrMigrationGate fails closed if base snapshot exists but head snapshot is missing.
  const before = introspectSqliteSchema(baseMigrations());
  const missingHead = evaluatePrMigrationGate({
    baseSnapshots: { sqlite: before },
    headSnapshots: {},
    migrations: baseMigrations(),
    prLabels: ["migration"],
    requireMigrationLabel: true,
  });
  assert.equal(missingHead.ok, false);
  assert.match(missingHead.problems.join("\n"), /head schema snapshot is missing while base snapshot exists/);
});

test("parsePrLabels handles GitHub Actions JSON arrays (including commas in labels) and CSV fallback", () => {
  assert.deepEqual(parsePrLabels('[\n  "wp",\n  "area:database, core",\n  "migration"\n]'), [
    "wp",
    "area:database, core",
    "migration",
  ]);
  assert.deepEqual(parsePrLabels("[]"), []);
  assert.deepEqual(parsePrLabels(""), []);
  assert.deepEqual(parsePrLabels("wp, area:database, migration"), ["wp", "area:database", "migration"]);
  assert.throws(() => parsePrLabels("[invalid json"), /Invalid JSON array/);
});
