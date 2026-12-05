import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMigrationBaseline,
  checkBaselineCompatibility,
  checkCascadePolicy,
  checkMigrationDefinitions,
  detectDestructiveDdl,
  hashSql,
  inspectWorkspaceCascades,
  runMigrationChecks,
} from "./migrations.mjs";

const scriptPath = fileURLToPath(new URL("./migrations.mjs", import.meta.url));
const nodeArgs = process.execArgv.includes("--experimental-strip-types")
  ? [...process.execArgv, "--no-warnings=ExperimentalWarning"]
  : [...process.execArgv, "--experimental-strip-types", "--no-warnings=ExperimentalWarning"];

const baseMigrations = () => [
  {
    id: 1,
    name: "workspaces",
    sqlite: "CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
    postgres: "CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  },
  {
    id: 2,
    name: "projects with cascade",
    sqlite: "CREATE TABLE projects (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL)",
    postgres: "CREATE TABLE projects (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, name TEXT NOT NULL)",
  },
  {
    id: 3,
    name: "project items cascading through parent",
    sqlite: "CREATE TABLE project_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL, title TEXT NOT NULL)",
    postgres: "CREATE TABLE project_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, workspace_id TEXT NOT NULL, title TEXT NOT NULL)",
  },
];

test("live workspace migration registry passes all pre-release stability checks (STB-001)", () => {
  const result = runMigrationChecks();
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.equal(result.summary.mode, "pre-release");
  assert.ok(result.summary.migrationCount >= 190);
  assert.ok(result.summary.cascadingTables > 0);
});

test("checkMigrationDefinitions validates strictly unique ascending positive integer IDs and paired SQL", () => {
  const valid = baseMigrations();
  assert.deepEqual(checkMigrationDefinitions(valid), []);

  // Duplicate ID.
  const dupes = [...valid, { ...valid[1], name: "duplicate" }];
  assert.match(checkMigrationDefinitions(dupes).join("\n"), /duplicate migration id 2/);

  // Non-ascending order.
  const outOfOrder = [valid[0], valid[2], valid[1]];
  assert.match(checkMigrationDefinitions(outOfOrder).join("\n"), /not strictly ascending/);

  // Invalid ID and missing SQL.
  const broken = [
    { id: 0, name: "", sqlite: "   ", postgres: "" },
    { id: 5, name: "bad removes", sqlite: "SELECT 1", postgres: "SELECT 1", removes: { since: "" } },
  ];
  const problems = checkMigrationDefinitions(broken).join("\n");
  assert.match(problems, /invalid id 0/);
  assert.match(problems, /missing a non-empty name/);
  assert.match(problems, /missing SQLite SQL/);
  assert.match(problems, /missing PostgreSQL SQL/);
  assert.match(problems, /invalid removes metadata/);
});

test("cascade policy passes direct and transitive ON DELETE CASCADE and rejects un-allowlisted workspace_id tables", () => {
  const clean = inspectWorkspaceCascades(baseMigrations());
  assert.deepEqual(clean.uncovered, []);
  assert.deepEqual(checkCascadePolicy(clean, {}), []);

  // Table referencing workspaces(id) without ON DELETE CASCADE fails unless allowlisted.
  const missingCascade = [
    ...baseMigrations(),
    {
      id: 4,
      name: "broken notes without cascade",
      sqlite: "CREATE TABLE broken_notes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id))",
      postgres: "CREATE TABLE broken_notes (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id))",
    },
    {
      id: 5,
      name: "orphan logs without fk",
      sqlite: "CREATE TABLE orphan_logs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
      postgres: "CREATE TABLE orphan_logs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)",
    },
  ];
  const badInspection = inspectWorkspaceCascades(missingCascade);
  const failures = checkCascadePolicy(badInspection, {});
  assert.equal(failures.length, 2);
  assert.match(failures.join("\n"), /table "broken_notes" references workspaces\(id\) without ON DELETE CASCADE/);
  assert.match(failures.join("\n"), /table "orphan_logs" has a workspace_id column without a cascading foreign key/);

  // Explicit allowlist with descriptive reasons satisfies the policy.
  assert.deepEqual(checkCascadePolicy(badInspection, {
    broken_notes: "Explicitly retained until workspace purge runs its own cleanup step.",
    orphan_logs: "Immutable append-only operational log purged by retention schedule.",
  }), []);

  // Too-short allowlist reason and stale allowlist entry fail.
  const badAllowlist = checkCascadePolicy(clean, {
    projects: "Already cascades, stale entry should fail.",
    ghost_table: "Does not exist anymore, stale entry should fail.",
  });
  assert.match(badAllowlist.join("\n"), /cascadeAllowlist\.projects: table now cascades/);
  assert.match(badAllowlist.join("\n"), /cascadeAllowlist\.ghost_table: table no longer exists/);

  const shortReason = checkCascadePolicy(badInspection, {
    broken_notes: "too short",
    orphan_logs: "Immutable append-only operational log purged by retention schedule.",
  });
  assert.match(shortReason.join("\n"), /reason must be at least 15 characters/);
});

test("detectDestructiveDdl flags destructive operations and ignores comments and string literals", () => {
  const safeSql = `
    -- Do not DROP TABLE users here; comment only
    /* ALTER TABLE files DROP COLUMN legacy_col */
    CREATE TABLE notes (id TEXT PRIMARY KEY, hint TEXT NOT NULL DEFAULT 'DROP TABLE projects; DROP COLUMN name')
  `;
  assert.deepEqual(detectDestructiveDdl(safeSql), []);

  const destructiveSql = `
    ALTER TABLE projects DROP COLUMN old_flag;
    DROP TABLE IF EXISTS legacy_cache;
    TRUNCATE ONLY audit_scratch;
    ALTER TABLE IF EXISTS ONLY project_items RENAME COLUMN title TO heading;
    ALTER TABLE IF EXISTS project_items RENAME subtitle TO subheading;
    ALTER TABLE IF EXISTS ONLY legacy_items RENAME TO archived_items;
  `;
  const found = detectDestructiveDdl(destructiveSql);
  assert.deepEqual(found.map((item) => `${item.kind}:${item.target}`), [
    "DROP TABLE:legacy_cache",
    "DROP COLUMN:old_flag",
    "TRUNCATE TABLE:audit_scratch",
    "RENAME COLUMN:title",
    "RENAME COLUMN:subtitle",
    "RENAME TABLE:legacy_items",
  ]);
});

test("baseline compatibility enforces pre-release freedom and frozen post-release immutability & DDL guards", () => {
  const v1Migrations = baseMigrations();
  const inspection = inspectWorkspaceCascades(v1Migrations);

  // Pre-release baseline permits editing and removing migrations before v1.0 cutover (#1153).
  const preRelease = buildMigrationBaseline(v1Migrations, inspection, { mode: "pre-release" });
  assert.equal(preRelease.mode, "pre-release");
  const editedPre = [v1Migrations[0], { ...v1Migrations[1], sqlite: `${v1Migrations[1].sqlite} -- edited` }];
  assert.deepEqual(checkBaselineCompatibility(editedPre, preRelease), []);

  // Frozen v1.0 baseline.
  const frozen = buildMigrationBaseline(v1Migrations, inspection, { mode: "frozen", release: "1.0.0" });
  assert.equal(frozen.mode, "frozen");
  assert.equal(frozen.release, "1.0.0");
  assert.equal(frozen.lastMigrationId, 3);
  assert.equal(frozen.migrations["1"].sqliteSha256, hashSql(v1Migrations[0].sqlite));

  // Unchanged + new additive migration passes.
  const additive = [
    ...v1Migrations,
    {
      id: 4,
      name: "add project description",
      sqlite: "ALTER TABLE projects ADD COLUMN description TEXT",
      postgres: "ALTER TABLE projects ADD COLUMN description TEXT",
    },
  ];
  assert.deepEqual(checkBaselineCompatibility(additive, frozen), []);

  // Modified SQLite SQL checksum fails.
  const editedSqlite = v1Migrations.map((m) => (m.id === 2 ? { ...m, sqlite: `${m.sqlite}; CREATE INDEX idx_p ON projects(name)` } : m));
  assert.match(checkBaselineCompatibility(editedSqlite, frozen).join("\n"), /released migration 2.*SQLite SQL checksum drifted/);

  // Modified PostgreSQL SQL checksum fails.
  const editedPostgres = v1Migrations.map((m) => (m.id === 2 ? { ...m, postgres: `${m.postgres}; CREATE INDEX idx_p ON projects(name)` } : m));
  assert.match(checkBaselineCompatibility(editedPostgres, frozen).join("\n"), /released migration 2.*PostgreSQL SQL checksum drifted/);

  // Removed released migration fails.
  const removed = v1Migrations.filter((m) => m.id !== 3);
  assert.match(checkBaselineCompatibility(removed, frozen).join("\n"), /released migration 3 .* was removed after release 1\.0\.0/);

  // Back-inserted migration below frozen watermark fails.
  const frozenHigh = { ...frozen, lastMigrationId: 10 };
  const backInserted = [
    ...v1Migrations,
    { id: 5, name: "back inserted", sqlite: "SELECT 1", postgres: "SELECT 1" },
  ];
  assert.match(checkBaselineCompatibility(backInserted, frozenHigh).join("\n"), /at or below frozen release watermark 10/);

  // Unapproved destructive DDL in a new migration fails.
  const unapprovedDrop = [
    ...v1Migrations,
    {
      id: 4,
      name: "drop project items",
      sqlite: "DROP TABLE project_items",
      postgres: "DROP TABLE project_items",
    },
  ];
  assert.match(checkBaselineCompatibility(unapprovedDrop, frozen).join("\n"), /executes destructive DDL .* without a two-release deprecation marker/);

  // Approved two-release destructive DDL with `removes: { since }` passes.
  const approvedDrop = [
    ...v1Migrations,
    {
      id: 4,
      name: "drop deprecated project items",
      sqlite: "DROP TABLE project_items",
      postgres: "DROP TABLE project_items",
      removes: { since: "1.1.0" },
    },
  ];
  assert.deepEqual(checkBaselineCompatibility(approvedDrop, frozen), []);
});

test("CLI --freeze writes a verifiable frozen baseline, rejects blank --release, and refuses un-allowlisted cascade gaps", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-migrations-cli-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const outPath = join(dir, "frozen-baseline.json");

  const freezeOut = execFileSync(process.execPath, [...nodeArgs, scriptPath, "--freeze", "--release", "1.0.0", "--out", outPath], { encoding: "utf8" });
  assert.match(freezeOut, /Frozen migration stability baseline written/);

  const parsed = JSON.parse(readFileSync(outPath, "utf8"));
  assert.equal(parsed.mode, "frozen");
  assert.equal(parsed.release, "1.0.0");
  assert.ok(Object.keys(parsed.migrations).length >= 190);

  const checkOut = execFileSync(process.execPath, [...nodeArgs, scriptPath, "--check", "--baseline", outPath], { encoding: "utf8" });
  assert.match(checkOut, /Migrations verified \(frozen release 1\.0\.0\)/);

  // Blank or missing --release is rejected.
  assert.throws(() => execFileSync(process.execPath, [...nodeArgs, scriptPath, "--freeze", "--release", "   ", "--out", outPath], { stdio: "pipe" }));
  assert.throws(() => execFileSync(process.execPath, [...nodeArgs, scriptPath, "--freeze", "--release"], { stdio: "pipe" }));

  // Freezing against a baseline missing cascadeAllowlist fails rather than auto-allowlisting.
  const emptyBaseline = join(dir, "empty.json");
  assert.throws(() => execFileSync(process.execPath, [...nodeArgs, scriptPath, "--freeze", "--release", "1.0.0", "--baseline", emptyBaseline], { stdio: "pipe" }));
});
