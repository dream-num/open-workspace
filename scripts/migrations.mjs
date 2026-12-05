// Checks database migration integrity, workspace cascade safety, and trial/release immutability (BP45, STB-001, STAB-BP-001).
//
// In `pre-release` mode (legacy pre-trial mode):
//   - enforces strictly unique, ascending positive integer migration IDs and paired SQLite/PostgreSQL SQL;
//   - enforces that every table with a `workspace_id` column cascades deletion via `ON DELETE CASCADE`
//     (directly or transitively to `workspaces`), unless explicitly allowlisted with a reason in
//     `platform/database/stability-baseline.json`.
//
// In `trial` mode (active from the first trial version onward; decision 0075, 2026-12-06):
//   - refuses removed migrations or modified SQLite/PostgreSQL checksums for any baselined migration ID;
//   - refuses back-inserting new migration IDs at or below `lastMigrationId`;
//   - refuses destructive DDL (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE TABLE`, `ALTER TABLE ... RENAME`) in
//     new migrations unless the step declares data-preservation metadata (`dataMigration: { strategy, description }`)
//     or a two-release deprecation marker (`removes: { since }`) and carries the `migration` PR label in CI.
//
// In `frozen` mode (once the owner runs `pnpm stability:freeze --release <version>` on v1.0 release day):
//   - enforces all `trial` immutability rules and requires `removes: { since }` on destructive DDL (cluster design s. 11).
//
// Usage:
//   node --experimental-strip-types scripts/migrations.mjs [--check] [--baseline <path>]
//   node --experimental-strip-types scripts/migrations.mjs --trial [--release <version>] [--baseline <path>] [--out <path>]
//   node --experimental-strip-types scripts/migrations.mjs --freeze [--release <version>] [--baseline <path>] [--out <path>]
//   node --experimental-strip-types scripts/migrations.mjs --init-pre-release [--baseline <path>] [--out <path>]
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { workspaceMigrations } from "../platform/database/src/schema/index.ts";
import { openDatabase } from "../platform/database/src/sqlite/database.ts";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_BASELINE_PATH = join(root, "platform", "database", "stability-baseline.json");
export const ALLOWLIST_REASON_FLOOR = 15;
export const DATA_MIGRATION_DESCRIPTION_FLOOR = 20;
export const DATA_MIGRATION_STRATEGIES = new Set(["backfill", "copy-table", "rename", "owner-approved-delete"]);

/** Atomically writes text to `filePath` via a sibling temp file and rename. */
function writeFileAtomic(filePath, content) {
  const tmpPath = join(dirname(filePath), `.${relative(dirname(filePath), filePath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

/** Normalizes line endings and outer whitespace so formatting noise does not alter checksums. */
export function normalizeSql(sql) {
  return String(sql).replaceAll("\r\n", "\n").trim();
}

/** Deterministic SHA-256 digest of a normalized SQL migration statement. */
export function hashSql(sql) {
  return createHash("sha256").update(normalizeSql(sql), "utf8").digest("hex");
}

/** Strips SQL comments and single-quoted literals before scanning for destructive DDL keywords. */
export function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const text = String(sql);
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    // Line comment: -- ... \n
    if (ch === "-" && next === "-") {
      while (i < text.length && text[i] !== "\n") i++;
      out += " ";
      continue;
    }
    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    // Single-quoted SQL string literal: '...' (with '' escapes)
    if (ch === "'") {
      i++;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") { i += 2; continue; }
        if (text[i] === "'") { i++; break; }
        i++;
      }
      out += " '' ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const DESTRUCTIVE_PATTERNS = [
  { kind: "DROP TABLE", pattern: /\bDROP\s+TABLE\b(?:\s+IF\s+EXISTS)?\s+([`"\w.]+)/gi },
  { kind: "DROP COLUMN", pattern: /\bDROP\s+COLUMN\b(?:\s+IF\s+EXISTS)?\s+([`"\w.]+)/gi },
  { kind: "TRUNCATE TABLE", pattern: /\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([`"\w.]+)/gi },
  { kind: "RENAME COLUMN", pattern: /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"\w.]+)\s+RENAME\s+(?:COLUMN\s+)?(?!TO\b)([`"\w.]+)\s+TO\s+([`"\w.]+)/gi },
  { kind: "RENAME TABLE", pattern: /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"\w.]+)\s+RENAME\s+TO\s+([`"\w.]+)/gi },
];

/** Returns every destructive DDL operation detected in `sql`. */
export function detectDestructiveDdl(sql) {
  const cleaned = stripSqlCommentsAndLiterals(sql);
  const findings = [];
  for (const { kind, pattern } of DESTRUCTIVE_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of cleaned.matchAll(pattern)) {
      const cleanId = (v) => v.replaceAll('"', "").replaceAll("`", "");
      if (kind === "RENAME COLUMN") {
        findings.push({ kind, table: cleanId(match[1]), target: cleanId(match[2]), to: cleanId(match[3]) });
      } else if (kind === "RENAME TABLE") {
        findings.push({ kind, target: cleanId(match[1]), to: cleanId(match[2]) });
      } else if (kind === "DROP COLUMN") {
        const stmtStart = cleaned.lastIndexOf(";", match.index) + 1;
        const stmtPrefix = cleaned.slice(stmtStart, match.index);
        const alterMatch = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"\w.]+)/i.exec(stmtPrefix);
        const table = alterMatch ? cleanId(alterMatch[1]) : undefined;
        findings.push({ kind, ...(table ? { table } : {}), target: cleanId(match[1]) });
      } else {
        findings.push({ kind, target: cleanId(match[1]) });
      }
    }
  }
  return findings;
}

/** Validates migration IDs, ordering, names, paired SQLite/PostgreSQL statements, `removes`, and `dataMigration` metadata. */
export function checkMigrationDefinitions(migrations) {
  const problems = [];
  if (!Array.isArray(migrations) || migrations.length === 0) {
    return ["workspaceMigrations must be a non-empty array of migrations"];
  }
  const seen = new Map();
  let previousId = 0;
  for (let index = 0; index < migrations.length; index++) {
    const step = migrations[index];
    if (!step || typeof step !== "object") {
      problems.push(`migration at index ${index} is not an object`);
      continue;
    }
    if (!Number.isInteger(step.id) || step.id <= 0) {
      problems.push(`migration at index ${index} has invalid id ${JSON.stringify(step.id)}: must be a positive integer`);
    } else {
      if (seen.has(step.id)) {
        problems.push(`duplicate migration id ${step.id}: "${seen.get(step.id)}" and "${step.name}"`);
      } else {
        seen.set(step.id, step.name);
      }
      if (step.id <= previousId) {
        problems.push(`migration id ${step.id} ("${step.name}") is not strictly ascending after id ${previousId}`);
      }
      previousId = step.id;
    }
    if (typeof step.name !== "string" || !step.name.trim()) {
      problems.push(`migration ${step.id} is missing a non-empty name`);
    }
    if (typeof step.sqlite !== "string" || !step.sqlite.trim()) {
      problems.push(`migration ${step.id} ("${step.name}") is missing SQLite SQL`);
    }
    if (typeof step.postgres !== "string" || !step.postgres.trim()) {
      problems.push(`migration ${step.id} ("${step.name}") is missing PostgreSQL SQL`);
    }
    if (step.removes !== undefined) {
      if (!step.removes || typeof step.removes !== "object" || typeof step.removes.since !== "string" || !step.removes.since.trim()) {
        problems.push(`migration ${step.id} ("${step.name}") has invalid removes metadata: expected { since: "<release>" }`);
      }
    }
    if (step.dataMigration !== undefined) {
      const dm = step.dataMigration;
      if (!dm || typeof dm !== "object" || !DATA_MIGRATION_STRATEGIES.has(dm.strategy)
        || typeof dm.description !== "string" || dm.description.trim().length < DATA_MIGRATION_DESCRIPTION_FLOOR) {
        problems.push(
          `migration ${step.id} ("${step.name}") has invalid dataMigration metadata: expected { strategy: ${[...DATA_MIGRATION_STRATEGIES].join("|")}, description (>= ${DATA_MIGRATION_DESCRIPTION_FLOOR} chars) }`,
        );
      }
    }
  }
  return problems;
}

/**
 * Applies `migrations` to a temporary SQLite database and inspects every table's `workspace_id` column and
 * direct/transitive `ON DELETE CASCADE` chain to `workspaces`.
 */
export function inspectWorkspaceCascades(migrations, removeDirectory = removeTestDirectory) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-migrations-check-"));
  try {
    const db = openDatabase(dir, migrations);
    try {
      const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const colsByTable = new Map();
      const fksByTable = new Map();
      const allTables = new Set();
      for (const table of tables) {
        // Skip SQLite virtual tables (FTS5, vec0) which do not support foreign key constraints.
        if (!table.sql || /\bUSING\s+(?:fts5|vec0)\b/i.test(table.sql)) continue;
        allTables.add(table.name);
        colsByTable.set(table.name, db.prepare(`PRAGMA table_info("${table.name}")`).all().map((col) => col.name));
        fksByTable.set(table.name, db.prepare(`PRAGMA foreign_key_list("${table.name}")`).all());
      }
      // Compute transitive ON DELETE CASCADE closure rooted at `workspaces`.
      const cascading = new Set(["workspaces"]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [name, fks] of fksByTable) {
          if (cascading.has(name)) continue;
          if (fks.some((fk) => String(fk.on_delete).toUpperCase() === "CASCADE" && cascading.has(fk.table))) {
            cascading.add(name);
            changed = true;
          }
        }
      }
      const workspaceScoped = [];
      const covered = [];
      const uncovered = [];
      for (const [name, cols] of colsByTable) {
        if (!cols.includes("workspace_id")) continue;
        workspaceScoped.push(name);
        if (cascading.has(name)) {
          covered.push(name);
        } else {
          const fks = fksByTable.get(name) ?? [];
          const directWsFk = fks.find((fk) => fk.from === "workspace_id" && fk.table === "workspaces");
          const cascadingParent = fks.find((fk) => String(fk.on_delete).toUpperCase() === "CASCADE");
          const kind = directWsFk ? "direct-no-cascade" : cascadingParent ? "child-of-non-cascading" : "no-fk";
          uncovered.push({ table: name, kind, ...(cascadingParent ? { parent: cascadingParent.table } : {}) });
        }
      }
      return { allTables, workspaceScoped, covered, uncovered, cascading };
    } finally {
      db.close();
    }
  } finally {
    removeDirectory(dir);
  }
}

/** Verifies every workspace-scoped table either cascades deletion to `workspaces` or is explicitly allowlisted. */
export function checkCascadePolicy(inspection, cascadeAllowlist = {}) {
  const problems = [];
  if (!cascadeAllowlist || typeof cascadeAllowlist !== "object" || Array.isArray(cascadeAllowlist)) {
    return ["stability-baseline.json cascadeAllowlist must be an object mapping table names to reasons"];
  }
  for (const [table, reason] of Object.entries(cascadeAllowlist)) {
    if (typeof reason !== "string" || reason.trim().length < ALLOWLIST_REASON_FLOOR) {
      problems.push(`cascadeAllowlist.${table}: reason must be at least ${ALLOWLIST_REASON_FLOOR} characters explaining why ON DELETE CASCADE is omitted`);
    }
    if (!inspection.allTables.has(table)) {
      problems.push(`cascadeAllowlist.${table}: table no longer exists in migrated schema; remove the stale allowlist entry`);
    } else if (inspection.cascading.has(table)) {
      problems.push(`cascadeAllowlist.${table}: table now cascades to workspaces; remove the stale allowlist entry`);
    }
  }
  for (const item of inspection.uncovered) {
    if (!Object.hasOwn(cascadeAllowlist, item.table)) {
      const detail = item.kind === "direct-no-cascade"
        ? "references workspaces(id) without ON DELETE CASCADE"
        : item.kind === "child-of-non-cascading"
        ? `cascades only to non-cascading parent "${item.parent}"`
        : "has a workspace_id column without a cascading foreign key to workspaces(id)";
      problems.push(
        `table "${item.table}" ${detail}: add REFERENCES workspaces(id) ON DELETE CASCADE (or cascade via a cascading parent) or document an explicit exception in platform/database/stability-baseline.json`,
      );
    }
  }
  return problems;
}

/**
 * Checks `migrations` against `baseline`:
 *   - `mode: "pre-release"` validates metadata structure without blocking legacy pre-trial edits.
 *   - `mode: "trial"` (decision 0075) enforces immutable checksums, no removed migrations, no back-inserted IDs,
 *     and requires `dataMigration` (or `removes: { since }`) on any post-baseline migration with destructive DDL.
 *   - `mode: "frozen"` enforces immutable checksums, no removed migrations, no back-inserted IDs,
 *     and requires `removes: { since }` on any post-baseline migration with destructive DDL.
 */
export function checkBaselineCompatibility(migrations, baseline) {
  const problems = [];
  if (!baseline || typeof baseline !== "object") {
    return ["stability baseline must be a JSON object"];
  }
  if (baseline.schemaVersion !== 1) {
    problems.push(`unsupported stability baseline schemaVersion: ${JSON.stringify(baseline.schemaVersion)} (expected 1)`);
  }
  if (baseline.mode !== "pre-release" && baseline.mode !== "trial" && baseline.mode !== "frozen") {
    problems.push(`invalid stability baseline mode: ${JSON.stringify(baseline.mode)} (expected "pre-release", "trial", or "frozen")`);
    return problems;
  }
  if (baseline.mode === "pre-release") return problems;

  const modeLabel = baseline.mode === "frozen" ? `release ${baseline.release}` : `trial baseline ${baseline.release ?? "current"}`;
  if (baseline.mode === "frozen" && (typeof baseline.release !== "string" || !baseline.release.trim())) {
    problems.push('frozen stability baseline must declare a non-empty "release" version');
  }
  if (!Number.isInteger(baseline.lastMigrationId) || baseline.lastMigrationId <= 0) {
    problems.push(`${baseline.mode} stability baseline must declare a positive integer "lastMigrationId"`);
  }
  const recorded = baseline.migrations && typeof baseline.migrations === "object" ? baseline.migrations : {};
  const currentById = new Map(migrations.map((m) => [String(m.id), m]));

  for (const [idStr, expected] of Object.entries(recorded)) {
    const current = currentById.get(idStr);
    if (!current) {
      problems.push(`released migration ${idStr} ("${expected.name}") was removed after ${modeLabel}; shipped migrations are immutable`);
      continue;
    }
    const actualSqlite = hashSql(current.sqlite);
    const actualPostgres = hashSql(current.postgres);
    if (actualSqlite !== expected.sqliteSha256) {
      problems.push(`released migration ${idStr} ("${current.name}") SQLite SQL checksum drifted (expected ${expected.sqliteSha256.slice(0, 12)}, got ${actualSqlite.slice(0, 12)}); never edit a shipped migration — add a new forward migration instead`);
    }
    if (actualPostgres !== expected.postgresSha256) {
      problems.push(`released migration ${idStr} ("${current.name}") PostgreSQL SQL checksum drifted (expected ${expected.postgresSha256.slice(0, 12)}, got ${actualPostgres.slice(0, 12)}); never edit a shipped migration — add a new forward migration instead`);
    }
  }

  for (const step of migrations) {
    const idStr = String(step.id);
    if (Object.hasOwn(recorded, idStr)) continue;
    if (Number.isInteger(baseline.lastMigrationId) && step.id <= baseline.lastMigrationId) {
      const watermarkLabel = baseline.mode === "frozen" ? "frozen release" : "trial baseline";
      problems.push(`new migration ${step.id} ("${step.name}") is at or below ${watermarkLabel} watermark ${baseline.lastMigrationId}; new migrations must use an id > ${baseline.lastMigrationId}`);
    }
    const destructiveSqlite = detectDestructiveDdl(step.sqlite);
    const destructivePostgres = detectDestructiveDdl(step.postgres);
    if (destructiveSqlite.length || destructivePostgres.length) {
      const ops = [
        ...destructiveSqlite.map((f) => `sqlite:${f.kind} ${f.target}`),
        ...destructivePostgres.map((f) => `postgres:${f.kind} ${f.target}`),
      ].join(", ");
      if (baseline.mode === "frozen" && !step.removes?.since) {
        problems.push(`new migration ${step.id} ("${step.name}") executes destructive DDL (${ops}) without a two-release deprecation marker \`removes: { since: "<release>" }\` (docs/design/cluster.md section 11)`);
      } else if (baseline.mode === "trial" && !step.dataMigration && !step.removes?.since) {
        problems.push(`new migration ${step.id} ("${step.name}") executes destructive DDL (${ops}) without data-preservation metadata \`dataMigration: { strategy, description }\` (or \`removes: { since }\`) and the \`migration\` PR label (BP45, decision 0075)`);
      }
    }
  }
  return problems;
}

/** Default categorized reason for legacy tables created before BP45 cascade enforcement. */
export function defaultLegacyCascadeReason(item) {
  if (item.kind === "direct-no-cascade") {
    return "Legacy pre-release table (pre-BP45) with REFERENCES workspaces(id) without ON DELETE CASCADE; cleaned explicitly on workspace deletion.";
  }
  if (item.kind === "child-of-non-cascading") {
    return `Legacy pre-release child table (pre-BP45) cascading to non-cascading parent "${item.parent}"; cleaned explicitly on workspace deletion.`;
  }
  return "Legacy pre-release table (pre-BP45) carrying workspace_id without a foreign key to workspaces; cleaned explicitly on workspace deletion.";
}

/** Builds a deterministic baseline manifest from live migrations and cascade inspection. */
export function buildMigrationBaseline(migrations, inspection, options = {}) {
  const mode = options.mode === "frozen" ? "frozen" : options.mode === "trial" ? "trial" : "pre-release";
  const existingAllowlist = options.existingAllowlist ?? {};
  const cascadeAllowlist = {};
  for (const item of [...inspection.uncovered].sort((a, b) => a.table.localeCompare(b.table))) {
    cascadeAllowlist[item.table] = typeof existingAllowlist[item.table] === "string" && existingAllowlist[item.table].trim().length >= ALLOWLIST_REASON_FLOOR
      ? existingAllowlist[item.table]
      : defaultLegacyCascadeReason(item);
  }
  if (mode === "pre-release") {
    return {
      schemaVersion: 1,
      mode: "pre-release",
      release: null,
      frozenAt: null,
      lastMigrationId: null,
      migrations: {},
      cascadeAllowlist,
    };
  }
  const sorted = [...migrations].sort((a, b) => a.id - b.id);
  const recorded = {};
  for (const step of sorted) {
    recorded[String(step.id)] = {
      name: step.name,
      sqliteSha256: hashSql(step.sqlite),
      postgresSha256: hashSql(step.postgres),
      removes: step.removes ? { since: step.removes.since } : null,
    };
  }
  const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const release = options.release ?? (mode === "trial" ? `${pkgVersion}-trial` : pkgVersion);
  const timestamp = (options.now ?? new Date()).toISOString();
  return {
    schemaVersion: 1,
    mode,
    release,
    ...(mode === "trial" ? { baselineAt: timestamp, frozenAt: null } : { frozenAt: timestamp }),
    lastMigrationId: sorted[sorted.length - 1]?.id ?? 0,
    migrations: recorded,
    cascadeAllowlist,
  };
}

/** Runs all migration integrity checks against a baseline file. */
export function runMigrationChecks({ migrations = workspaceMigrations, baselinePath = DEFAULT_BASELINE_PATH } = {}) {
  const problems = [...checkMigrationDefinitions(migrations)];
  if (problems.length) return { ok: false, problems };

  let baseline;
  if (!existsSync(baselinePath)) {
    return { ok: false, problems: [`missing migration stability baseline at ${baselinePath}`] };
  }
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    return { ok: false, problems: [`could not parse ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`] };
  }

  const inspection = inspectWorkspaceCascades(migrations);
  problems.push(...checkCascadePolicy(inspection, baseline.cascadeAllowlist));
  problems.push(...checkBaselineCompatibility(migrations, baseline));
  return {
    ok: problems.length === 0,
    problems,
    summary: {
      mode: baseline.mode,
      release: baseline.release ?? null,
      migrationCount: migrations.length,
      lastMigrationId: migrations[migrations.length - 1]?.id ?? 0,
      cascadingTables: inspection.covered.length,
      allowlistedTables: inspection.uncovered.length,
    },
  };
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  return value.trim();
}

function parseArgs(argv) {
  const flags = { mode: "check", baselinePath: DEFAULT_BASELINE_PATH, sourceBaselinePath: DEFAULT_BASELINE_PATH, release: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--freeze") flags.mode = "freeze";
    else if (arg === "--trial") flags.mode = "trial";
    else if (arg === "--init-pre-release") flags.mode = "init-pre-release";
    else if (arg === "--check") flags.mode = "check";
    else if (arg === "--baseline") { flags.baselinePath = resolve(requireArgValue(argv, i, "--baseline")); flags.sourceBaselinePath = flags.baselinePath; i++; }
    else if (arg === "--out") { flags.baselinePath = resolve(requireArgValue(argv, i, "--out")); i++; }
    else if (arg === "--release") { flags.release = requireArgValue(argv, i, "--release"); i++; }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return flags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === "freeze" || args.mode === "trial" || args.mode === "init-pre-release") {
    const defProblems = checkMigrationDefinitions(workspaceMigrations);
    if (defProblems.length) {
      console.error(`Cannot write migration stability baseline:\n  ${defProblems.join("\n  ")}`);
      process.exit(1);
    }
    const existing = existsSync(args.sourceBaselinePath) ? JSON.parse(readFileSync(args.sourceBaselinePath, "utf8")) : {};
    const inspection = inspectWorkspaceCascades(workspaceMigrations);
    if (args.mode === "freeze" || args.mode === "trial") {
      // Never silently auto-allowlist a new non-cascading workspace_id table when recording a baseline.
      const cascadeProblems = checkCascadePolicy(inspection, existing.cascadeAllowlist ?? {});
      if (cascadeProblems.length) {
        console.error(`Cannot write ${args.mode} migration stability baseline with un-allowlisted cascade violations:\n  ${cascadeProblems.join("\n  ")}`);
        process.exit(1);
      }
    }
    const targetMode = args.mode === "freeze" ? "frozen" : args.mode === "trial" ? "trial" : "pre-release";
    const baseline = buildMigrationBaseline(workspaceMigrations, inspection, {
      mode: targetMode,
      release: args.release,
      existingAllowlist: existing.cascadeAllowlist,
    });
    writeFileAtomic(args.baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    const rel = args.baselinePath.startsWith(root) ? relative(root, args.baselinePath) : args.baselinePath;
    if (baseline.mode === "frozen") {
      console.log(`Frozen migration stability baseline written to ${rel} (release ${baseline.release}, ${Object.keys(baseline.migrations).length} migrations, last id ${baseline.lastMigrationId}).`);
    } else if (baseline.mode === "trial") {
      console.log(`Trial migration stability baseline written to ${rel} (${baseline.release}, ${Object.keys(baseline.migrations).length} migrations, last id ${baseline.lastMigrationId}).`);
    } else {
      console.log(`Pre-release migration stability baseline written to ${rel} (${inspection.covered.length} cascading tables, ${inspection.uncovered.length} allowlisted legacy tables).`);
    }
  } else {
    const result = runMigrationChecks({ baselinePath: args.baselinePath });
    if (!result.ok) {
      console.error(`${result.problems.length} migration stability rule${result.problems.length === 1 ? " is" : "s are"} broken (BP45, STB-001):\n  ${result.problems.join("\n  ")}`);
      process.exit(1);
    }
    const { mode, release, migrationCount, lastMigrationId, cascadingTables, allowlistedTables } = result.summary;
    const tag = mode === "frozen" ? `frozen release ${release}` : mode === "trial" ? `trial baseline ${release}` : "pre-release mode";
    console.log(`Migrations verified (${tag}): ${migrationCount} migrations (through id ${lastMigrationId}), ${cascadingTables} workspace tables cascade, ${allowlistedTables} allowlisted.`);
  }
}
