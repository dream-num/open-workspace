import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { workspaceMigrations } from "@open-workspace/database/schema";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import {
  loadPostgresBaselineSql,
  openDrillServer,
  readBaselineSnapshot,
} from "./upgrade-drill-helpers.ts";

/*
 * Realistic multi-module upgrade drill on EVERY PR for BOTH SQLite and PostgreSQL
 * (BP45; STAB-BP-002, STAB-BP-AT-02, decision 0075).
 *
 * Loads the committed trial baseline databases (`platform/database/fixtures/upgrade-baseline/baseline.sqlite`
 * and `baseline.postgres.sql`), runs every current migration to HEAD, starts the real workspace API server
 * against each migrated database, opens EVERY saved item across EVERY major module via authenticated
 * HTTP/capability endpoints, and compares every field against `expected-baseline.json`:
 *   - Organization, Members, Departments tree, Groups (BP25), Settings, Retention rule
 *   - Drive folders/files + Office documents (Univer doc, sheet with formula, slide deck)
 *   - Chat space & messages
 *   - Calendar & events
 *   - Contacts & labels
 *   - Mail access/security policies, aliases & org rules
 *   - Flows (automation) definition
 *   - Sites project, draft HTML & published release
 *   - Models connection & policy
 */

const fixturesDir = fileURLToPath(new URL("../../../platform/database/fixtures/upgrade-baseline", import.meta.url));
const baselineSqlitePath = join(fixturesDir, "baseline.sqlite");
const baselineSqliteMatrixPath = join(fixturesDir, "baseline.matrix.sqlite.json");
const baselinePostgresPath = join(fixturesDir, "baseline.postgres.sql");
const baselinePostgresMatrixPath = join(fixturesDir, "baseline.matrix.postgres.json");
const expectedBaselinePath = join(fixturesDir, "expected-baseline.json");
const manifestPath = join(fixturesDir, "manifest.json");

const tempDirs: string[] = [];
let pgServer: TestPostgres | undefined;

after(async () => {
  await pgServer?.stop();
  for (const dir of tempDirs) removeTestDirectory(dir);
});

function loadExpected() {
  assert.ok(existsSync(expectedBaselinePath), `Missing ${expectedBaselinePath}; run pnpm stability:baseline`);
  assert.ok(existsSync(manifestPath), `Missing ${manifestPath}; run pnpm stability:baseline`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    lastMigrationId: number;
    migrationCount: number;
    modules: string[];
  };
  const expected = JSON.parse(readFileSync(expectedBaselinePath, "utf8")) as Record<string, unknown>;
  assert.ok(manifest.lastMigrationId > 0);
  assert.ok(manifest.modules.length >= 10);
  return { manifest, expected };
}

test("STAB-BP-AT-02 (SQLite): committed multi-module baseline upgrades cleanly through all current migrations and opens every item intact", async () => {
  assert.ok(existsSync(baselineSqlitePath), `Missing ${baselineSqlitePath}; run pnpm stability:baseline`);
  const { expected } = loadExpected();

  const workDir = mkdtempSync(join(tmpdir(), "workspace-upgrade-drill-sqlite-"));
  tempDirs.push(workDir);
  copyFileSync(baselineSqlitePath, join(workDir, "workspace.sqlite"));
  const matrixWork = join(workDir, "matrix.json");
  copyFileSync(baselineSqliteMatrixPath, matrixWork);

  // 1. Apply all current migrations in place and verify every migration is recorded.
  const migratedDb = openDatabase(workDir, workspaceMigrations);
  try {
    const applied = migratedDb.prepare("SELECT id, name FROM schema_migrations ORDER BY id ASC").all() as { id: number; name: string }[];
    assert.equal(applied.length, workspaceMigrations.length);
    assert.equal(applied.at(-1)?.id, workspaceMigrations.at(-1)?.id);
  } finally {
    migratedDb.close();
  }

  // 2. Start the real workspace API server against the migrated database and verify every saved item.
  const ctx = await openDrillServer({ engine: "sqlite", dataDir: workDir, matrixStateFile: matrixWork });
  try {
    const actual = await readBaselineSnapshot(ctx);
    assert.deepEqual(actual, expected);
  } finally {
    await ctx.close();
  }
});

test("STAB-BP-AT-02 (PostgreSQL): committed multi-module baseline upgrades cleanly through all current migrations and opens every item intact", async () => {
  assert.ok(existsSync(baselinePostgresPath), `Missing ${baselinePostgresPath}; run pnpm stability:baseline`);
  const { expected } = loadExpected();

  pgServer ??= await startTestPostgres();
  const dbUrl = await pgServer.database();
  const workDir = mkdtempSync(join(tmpdir(), "workspace-upgrade-drill-pg-"));
  tempDirs.push(workDir);
  const matrixWork = join(workDir, "matrix.json");
  copyFileSync(baselinePostgresMatrixPath, matrixWork);

  // 1. Load committed baseline PostgreSQL dump into the fresh empty test database.
  const sqlDump = readFileSync(baselinePostgresPath, "utf8");
  await loadPostgresBaselineSql(dbUrl, sqlDump);

  // 2. Apply all current migrations in place and verify every migration is recorded.
  const migratedDb = await openPostgres(dbUrl, workspaceMigrations);
  try {
    const applied = (await migratedDb.pool.query<{ id: number; name: string }>(
      "SELECT id, name FROM schema_migrations ORDER BY id ASC",
    )).rows;
    assert.equal(applied.length, workspaceMigrations.length);
    assert.equal(Number(applied.at(-1)?.id), workspaceMigrations.at(-1)?.id);
  } finally {
    await migratedDb.close();
  }

  // 3. Start the real workspace API server against the migrated PostgreSQL database and verify every saved item.
  const ctx = await openDrillServer({ engine: "postgres", dataDir: workDir, postgresUrl: dbUrl, matrixStateFile: matrixWork });
  try {
    const actual = await readBaselineSnapshot(ctx);
    assert.deepEqual(actual, expected);
  } finally {
    await ctx.close();
  }
});
