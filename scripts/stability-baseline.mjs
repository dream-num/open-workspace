// Advances the BP45 trial stability baseline in one reproducible command (STAB-BP-004, decision 0075):
//   1. Regenerates `platform/database/schema-snapshot.sqlite.json` and `schema-snapshot.postgres.json`.
//   2. Rebuilds realistic multi-module baseline fixtures under `platform/database/fixtures/upgrade-baseline/`
//      (`baseline.sqlite`, `baseline.postgres.sql`, `expected-baseline.json`, `manifest.json`) and verifies
//      SQLite & PostgreSQL produce identical normalized snapshots.
//   3. Updates `platform/database/stability-baseline.json` (recording all migration checksums and preserving
//      existing `cascadeAllowlist` reasons; preserves `frozen` mode if already cut over, otherwise uses `trial`).
//
// Usage:
//   pnpm stability:baseline
//   pnpm stability:baseline -- --release 0.1.0-trial.2
//   WORKSPACE_TEST_DATABASE_URL="postgres://..." node --experimental-strip-types scripts/stability-baseline.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { workspaceMigrations } from "../platform/database/src/schema/index.ts";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";
import {
  compactSqliteBaseline,
  dumpPostgresBaselineSql,
  loadPostgresBaselineSql,
  openDrillServer,
  readBaselineSnapshot,
  seedBaselineWorkspace,
} from "../apps/api/src/upgrade-drill-helpers.ts";
import {
  buildMigrationBaseline,
  checkCascadePolicy,
  checkMigrationDefinitions,
  DEFAULT_BASELINE_PATH,
  inspectWorkspaceCascades,
} from "./migrations.mjs";
import {
  DEFAULT_POSTGRES_SNAPSHOT_PATH,
  DEFAULT_SQLITE_SNAPSHOT_PATH,
  writeSchemaSnapshots,
} from "./schema-snapshot.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
export const UPGRADE_BASELINE_DIR = join(root, "platform", "database", "fixtures", "upgrade-baseline");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function writeFileAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.${relative(dirname(filePath), filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmpPath, content, typeof content === "string" ? "utf8" : undefined);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

export async function advanceStabilityBaseline({
  release,
  outDir = UPGRADE_BASELINE_DIR,
  baselinePath = DEFAULT_BASELINE_PATH,
  sqliteSnapshotPath = DEFAULT_SQLITE_SNAPSHOT_PATH,
  postgresSnapshotPath = DEFAULT_POSTGRES_SNAPSHOT_PATH,
  postgresUrl = process.env.WORKSPACE_TEST_DATABASE_URL?.trim() || undefined,
} = {}) {
  // Validate migration registry and cascade policy first (never silently allowlist new violations).
  const defProblems = checkMigrationDefinitions(workspaceMigrations);
  if (defProblems.length) {
    throw new Error(`Invalid migration definitions:\n  ${defProblems.join("\n  ")}`);
  }
  const existingBaseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
  const cascadeInspection = inspectWorkspaceCascades(workspaceMigrations);
  const cascadeProblems = checkCascadePolicy(cascadeInspection, existingBaseline.cascadeAllowlist ?? {});
  if (cascadeProblems.length) {
    throw new Error(`Cannot advance stability baseline with un-allowlisted cascade violations:\n  ${cascadeProblems.join("\n  ")}`);
  }

  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const targetMode = existingBaseline.mode === "frozen" ? "frozen" : "trial";
  const resolvedRelease = release ?? (targetMode === "trial" ? `${pkg.version}-trial` : pkg.version);

  // 1. Regenerate SQLite & PostgreSQL canonical schema snapshots.
  console.log("1/4 Regenerating SQLite and PostgreSQL schema snapshots...");
  const { sqliteSnapshot, postgresSnapshot } = await writeSchemaSnapshots({
    migrations: workspaceMigrations,
    sqliteSnapshotPath,
    postgresSnapshotPath,
    postgresUrl,
  });
  console.log(
    `    SQLite: ${Object.keys(sqliteSnapshot.tables).length} tables; PostgreSQL: ${Object.keys(postgresSnapshot.tables).length} tables (${sqliteSnapshot.migrationCount} migrations through id ${sqliteSnapshot.lastMigrationId}).`,
  );

  mkdirSync(outDir, { recursive: true });

  // 2. Build realistic multi-module SQLite baseline + capture canonical expected-baseline.json.
  console.log("2/4 Building realistic multi-module SQLite upgrade baseline...");
  const sqliteWork = mkdtempSync(join(tmpdir(), "workspace-baseline-sqlite-"));
  let sqliteExpected;
  const sqliteDest = join(outDir, "baseline.sqlite");
  const sqliteMatrixDest = join(outDir, "baseline.matrix.sqlite.json");
  try {
    const sqliteMatrixWork = join(sqliteWork, "matrix.json");
    const sqliteCtx = await openDrillServer({ engine: "sqlite", dataDir: sqliteWork, matrixStateFile: sqliteMatrixWork });
    try {
      await seedBaselineWorkspace(sqliteCtx);
      sqliteExpected = await readBaselineSnapshot(sqliteCtx);
    } finally {
      await sqliteCtx.close();
    }
    const compactedPath = compactSqliteBaseline(sqliteWork);
    if (existsSync(sqliteDest)) unlinkSync(sqliteDest);
    copyFileSync(compactedPath, sqliteDest);
    copyFileSync(sqliteMatrixWork, sqliteMatrixDest);
  } finally {
    removeTestDirectory(sqliteWork);
  }

  // 3. Build realistic multi-module PostgreSQL baseline, verify identical readback, and export portable SQL dump.
  console.log("3/4 Building realistic multi-module PostgreSQL upgrade baseline...");
  const pgWork = mkdtempSync(join(tmpdir(), "workspace-baseline-pg-"));
  const pgServer = await startTestPostgres(postgresUrl);
  const postgresDest = join(outDir, "baseline.postgres.sql");
  const postgresMatrixDest = join(outDir, "baseline.matrix.postgres.json");
  try {
    const dbUrl = await pgServer.database();
    const pgMatrixWork = join(pgWork, "matrix.json");
    const pgCtx = await openDrillServer({ engine: "postgres", dataDir: pgWork, postgresUrl: dbUrl, matrixStateFile: pgMatrixWork });
    let pgExpected;
    try {
      await seedBaselineWorkspace(pgCtx);
      pgExpected = await readBaselineSnapshot(pgCtx);
    } finally {
      await pgCtx.close();
    }
    assert.deepEqual(pgExpected, sqliteExpected, "SQLite and PostgreSQL baseline snapshots must match identically");

    const sqlDump = await dumpPostgresBaselineSql(dbUrl);
    // Smoke-verify loading the generated SQL dump into a brand-new empty PostgreSQL database right away.
    const verifyDbUrl = await pgServer.database();
    await loadPostgresBaselineSql(verifyDbUrl, sqlDump);
    writeFileAtomic(postgresDest, sqlDump);
    copyFileSync(pgMatrixWork, postgresMatrixDest);
  } finally {
    await pgServer.stop();
    removeTestDirectory(pgWork);
  }

  // Write expected-baseline.json and manifest.json.
  const expectedPath = join(outDir, "expected-baseline.json");
  const expectedText = `${JSON.stringify(sqliteExpected, null, 2)}\n`;
  writeFileAtomic(expectedPath, expectedText);

  const sqliteBytes = readFileSync(sqliteDest);
  const pgBytes = readFileSync(postgresDest);
  const manifest = {
    schemaVersion: 1,
    release: resolvedRelease,
    builtAt: new Date().toISOString(),
    migrationCount: workspaceMigrations.length,
    lastMigrationId: workspaceMigrations.at(-1)?.id ?? 0,
    univerSdkVersion: pkg.dependencies["@univerjs/core"],
    modules: [
      "organization",
      "departments",
      "groups",
      "admin-settings",
      "retention",
      "drive",
      "office",
      "chat",
      "calendar",
      "contacts",
      "mail",
      "flows",
      "sites",
      "models",
    ],
    files: {
      sqlite: { path: "baseline.sqlite", bytes: sqliteBytes.length, sha256: sha256(sqliteBytes) },
      sqliteMatrix: { path: "baseline.matrix.sqlite.json", sha256: sha256(readFileSync(sqliteMatrixDest)) },
      postgres: { path: "baseline.postgres.sql", bytes: pgBytes.length, sha256: sha256(pgBytes) },
      postgresMatrix: { path: "baseline.matrix.postgres.json", sha256: sha256(readFileSync(postgresMatrixDest)) },
      expected: { path: "expected-baseline.json", sha256: sha256(expectedText) },
    },
  };
  writeFileAtomic(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // 4. Update stability-baseline.json.
  console.log("4/4 Updating platform/database/stability-baseline.json...");
  const nextBaseline = buildMigrationBaseline(workspaceMigrations, cascadeInspection, {
    mode: targetMode,
    release: resolvedRelease,
    existingAllowlist: existingBaseline.cascadeAllowlist,
  });
  writeFileAtomic(baselinePath, `${JSON.stringify(nextBaseline, null, 2)}\n`);

  console.log(
    `\nStability baseline advanced (${targetMode}: ${resolvedRelease}, ${workspaceMigrations.length} migrations through id ${manifest.lastMigrationId}):\n`
    + `  - ${relative(root, sqliteSnapshotPath)}\n`
    + `  - ${relative(root, postgresSnapshotPath)}\n`
    + `  - ${relative(root, sqliteDest)} (${(sqliteBytes.length / 1024).toFixed(1)} KB)\n`
    + `  - ${relative(root, postgresDest)} (${(pgBytes.length / 1024).toFixed(1)} KB)\n`
    + `  - ${relative(root, expectedPath)}\n`
    + `  - ${relative(root, baselinePath)}`,
  );
  return { manifest, baseline: nextBaseline };
}

function parseArgs(argv) {
  let release;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--release") {
      const value = argv[++i];
      if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
        throw new Error("--release requires a non-empty version string");
      }
      release = value.trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { release };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { release } = parseArgs(process.argv.slice(2));
  await advanceStabilityBaseline({ release });
}
