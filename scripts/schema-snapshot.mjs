// Generates and verifies deterministic canonical database schema snapshots for BOTH SQLite and PostgreSQL,
// and enforces the destructive-change + `migration` PR label gate (BP45, STAB-BP-001, decision 0075).
//
// Usage:
//   node --experimental-strip-types scripts/schema-snapshot.mjs --write
//   node --experimental-strip-types scripts/schema-snapshot.mjs --check [--require-postgres]
//   node --experimental-strip-types scripts/schema-snapshot.mjs --check \
//     --base-ref <sha> --pr-labels <json-or-csv> --require-migration-label
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { workspaceMigrations } from "../platform/database/src/schema/index.ts";
import { openPostgres } from "../platform/database/src/postgres/database.ts";
import { openDatabase } from "../platform/database/src/sqlite/database.ts";
import { removeTestDirectory } from "../platform/database/src/testing/directory.ts";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";
import {
  DATA_MIGRATION_DESCRIPTION_FLOOR,
  DATA_MIGRATION_STRATEGIES,
  DEFAULT_BASELINE_PATH,
  detectDestructiveDdl,
  hashSql,
  normalizeSql,
  stripSqlCommentsAndLiterals,
} from "./migrations.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_SQLITE_SNAPSHOT_PATH = join(root, "platform", "database", "schema-snapshot.sqlite.json");
export const DEFAULT_POSTGRES_SNAPSHOT_PATH = join(root, "platform", "database", "schema-snapshot.postgres.json");

const PG_FK_ACTIONS = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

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

/** Recursively sorts object keys for deterministic canonical serialization. */
export function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = sortObjectKeys(value[key]);
    }
    return out;
  }
  return value;
}

/** Canonical compact JSON string with sorted keys for exact equality comparisons. */
export function canonicalStringify(value) {
  return JSON.stringify(sortObjectKeys(value));
}

/** Computes per-migration normalized SQL hashes and an aggregate hash for one engine. */
export function buildEngineMigrationHashes(migrations, engine) {
  const sorted = [...migrations].sort((a, b) => a.id - b.id);
  const map = {};
  const digestParts = [];
  for (const step of sorted) {
    const sql = engine === "postgres" ? step.postgres : step.sqlite;
    const sha256 = hashSql(sql);
    map[String(step.id)] = { name: step.name, sha256 };
    digestParts.push(`${step.id}:${step.name}:${sha256}`);
  }
  const migrationsHash = createHash("sha256").update(digestParts.join("\n"), "utf8").digest("hex");
  return {
    migrationCount: sorted.length,
    lastMigrationId: sorted.at(-1)?.id ?? 0,
    migrationsHash,
    migrations: map,
  };
}

function normalizeSqlWhitespace(sql) {
  return normalizeSql(sql).replace(/\s+/g, " ");
}

function normalizeSqliteType(rawType) {
  const cleaned = String(rawType ?? "").trim().replace(/\s+/g, " ").toUpperCase();
  return cleaned || "ANY";
}

function normalizeSqliteDefault(rawDefault) {
  if (rawDefault === null || rawDefault === undefined) return null;
  return String(rawDefault).trim();
}

function normalizePostgresDefault(rawDefault) {
  if (rawDefault === null || rawDefault === undefined) return null;
  return String(rawDefault).trim().replace(/\s+/g, " ");
}

/**
 * Applies `migrations` to a fresh temporary SQLite database and returns a canonical JSON snapshot
 * of every table, column, primary key, foreign key, unique constraint, and explicit index.
 */
export function introspectSqliteSchema(migrations, removeDirectory = removeTestDirectory) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-schema-sqlite-"));
  try {
    const db = openDatabase(dir, migrations);
    try {
      const rawTables = db.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all();

      const virtualNames = new Set();
      for (const row of rawTables) {
        if (row.sql && /\bCREATE\s+VIRTUAL\s+TABLE\b/i.test(row.sql)) {
          virtualNames.add(row.name);
        }
      }
      const isVirtualShadow = (name) => {
        for (const v of virtualNames) {
          if (name.startsWith(`${v}_`)) return true;
        }
        return false;
      };

      const tables = {};
      for (const row of rawTables) {
        if (row.name === "schema_migrations" || isVirtualShadow(row.name)) continue;

        if (virtualNames.has(row.name)) {
          const usingMatch = /\bUSING\s+([a-zA-Z0-9_]+)/i.exec(row.sql ?? "");
          tables[row.name] = {
            virtual: true,
            using: usingMatch ? usingMatch[1].toLowerCase() : "unknown",
            definition: normalizeSqlWhitespace(row.sql ?? ""),
          };
          continue;
        }

        const rawCols = db.prepare(`PRAGMA table_info("${row.name}")`).all();
        const columns = {};
        const pkEntries = [];
        for (const col of rawCols) {
          const pkOrder = Number(col.pk ?? 0);
          if (pkOrder > 0) pkEntries.push({ pk: pkOrder, name: col.name });
          columns[col.name] = {
            type: normalizeSqliteType(col.type),
            notNull: Boolean(col.notnull),
            default: normalizeSqliteDefault(col.dflt_value),
            generated: false,
            primaryKey: pkOrder,
          };
        }
        const primaryKey = pkEntries.sort((a, b) => a.pk - b.pk).map((entry) => entry.name);

        // Group multi-column foreign keys by `id` in `seq` order.
        const rawFks = db.prepare(`PRAGMA foreign_key_list("${row.name}")`).all();
        const fkById = new Map();
        for (const fk of rawFks) {
          let group = fkById.get(fk.id);
          if (!group) {
            group = {
              table: fk.table,
              onDelete: String(fk.on_delete ?? "NO ACTION").toUpperCase(),
              onUpdate: String(fk.on_update ?? "NO ACTION").toUpperCase(),
              pairs: [],
            };
            fkById.set(fk.id, group);
          }
          group.pairs.push({ seq: Number(fk.seq), from: fk.from, to: fk.to });
        }
        const foreignKeys = [...fkById.values()]
          .map((g) => {
            g.pairs.sort((a, b) => a.seq - b.seq);
            return {
              from: g.pairs.map((p) => p.from),
              table: g.table,
              to: g.pairs.map((p) => p.to),
              onDelete: g.onDelete,
              onUpdate: g.onUpdate,
            };
          })
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

        // Unique constraints declared inline on CREATE TABLE (origin = 'u').
        const indexList = db.prepare(`PRAGMA index_list("${row.name}")`).all();
        const uniqueConstraints = [];
        for (const idx of indexList) {
          if (idx.origin !== "u") continue;
          const idxCols = db.prepare(`PRAGMA index_info("${idx.name}")`).all()
            .sort((a, b) => Number(a.seqno) - Number(b.seqno))
            .map((c) => c.name);
          uniqueConstraints.push(idxCols);
        }
        uniqueConstraints.sort((a, b) => a.join(",").localeCompare(b.join(",")));

        // Explicit CREATE [UNIQUE] INDEX definitions.
        const rawIndexes = db.prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
        ).all(row.name);
        const indexes = {};
        for (const idx of rawIndexes) {
          const unique = /^CREATE\s+UNIQUE\s+INDEX\b/i.test(idx.sql);
          indexes[idx.name] = {
            unique,
            definition: normalizeSqlWhitespace(idx.sql),
          };
        }

        tables[row.name] = {
          columns: sortObjectKeys(columns),
          primaryKey,
          foreignKeys,
          uniqueConstraints,
          indexes: sortObjectKeys(indexes),
        };
      }

      const meta = buildEngineMigrationHashes(migrations, "sqlite");
      return sortObjectKeys({
        schemaVersion: 1,
        engine: "sqlite",
        ...meta,
        tables,
      });
    } finally {
      db.close();
    }
  } finally {
    removeDirectory(dir);
  }
}

/**
 * Applies `migrations` to a fresh temporary PostgreSQL database and returns a canonical JSON snapshot
 * normalized to be deterministic across PostgreSQL 15, 16, 17, and 18.
 */
export async function introspectPostgresSchema(migrations, postgresUrl = process.env.WORKSPACE_TEST_DATABASE_URL?.trim()) {
  const pg = await startTestPostgres(postgresUrl);
  try {
    const dbUrl = await pg.database();
    const db = await openPostgres(dbUrl, migrations);
    try {
      const tableRows = (await db.pool.query(`
        SELECT c.oid, c.relname AS name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relkind IN ('r', 'p')
          AND c.relname <> 'schema_migrations'
        ORDER BY c.relname
      `)).rows;

      const colRows = (await db.pool.query(`
        SELECT
          c.relname AS table_name,
          a.attnum,
          a.attname AS col_name,
          format_type(a.atttypid, a.atttypmod) AS col_type,
          a.attnotnull AS not_null,
          a.attgenerated AS generated,
          pg_get_expr(ad.adbin, ad.adrelid) AS col_default
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE n.nspname = current_schema()
          AND c.relkind IN ('r', 'p')
          AND c.relname <> 'schema_migrations'
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum
      `)).rows;

      const constraintRows = (await db.pool.query(`
        SELECT
          c.relname AS table_name,
          con.conname AS name,
          con.contype AS kind,
          con.confdeltype AS on_delete,
          con.confupdtype AS on_update,
          ref.relname AS ref_table,
          ARRAY(
            SELECT a.attname::text
            FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
            ORDER BY k.ord
          ) AS cols,
          ARRAY(
            SELECT a.attname::text
            FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
            ORDER BY k.ord
          ) AS ref_cols
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_class ref ON ref.oid = con.confrelid
        WHERE n.nspname = current_schema()
          AND c.relkind IN ('r', 'p')
          AND c.relname <> 'schema_migrations'
          AND con.contype IN ('p', 'f', 'u')
        ORDER BY c.relname, con.conname
      `)).rows;

      // Explicit indexes (excluding primary-key and UNIQUE constraint backing indexes).
      const indexRows = (await db.pool.query(`
        SELECT
          t.relname AS table_name,
          i.relname AS index_name,
          ix.indisunique AS is_unique,
          pg_get_indexdef(i.oid) AS definition
        FROM pg_index ix
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()
          AND t.relkind IN ('r', 'p')
          AND t.relname <> 'schema_migrations'
          AND NOT ix.indisprimary
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint con
            WHERE con.conindid = ix.indexrelid
          )
        ORDER BY t.relname, i.relname
      `)).rows;

      const tables = {};
      for (const t of tableRows) {
        tables[t.name] = {
          columns: {},
          primaryKey: [],
          foreignKeys: [],
          uniqueConstraints: [],
          indexes: {},
        };
      }

      const pkOrderByTable = new Map();
      for (const con of constraintRows) {
        const entry = tables[con.table_name];
        if (!entry) continue;
        if (con.kind === "p") {
          entry.primaryKey = [...con.cols];
          pkOrderByTable.set(con.table_name, new Map(con.cols.map((c, idx) => [c, idx + 1])));
        } else if (con.kind === "f") {
          entry.foreignKeys.push({
            from: [...con.cols],
            table: con.ref_table,
            to: [...con.ref_cols],
            onDelete: PG_FK_ACTIONS[con.on_delete] ?? "NO ACTION",
            onUpdate: PG_FK_ACTIONS[con.on_update] ?? "NO ACTION",
          });
        } else if (con.kind === "u") {
          entry.uniqueConstraints.push([...con.cols]);
        }
      }

      for (const col of colRows) {
        const entry = tables[col.table_name];
        if (!entry) continue;
        const pkMap = pkOrderByTable.get(col.table_name);
        const isGenerated = Boolean(col.generated && col.generated !== "");
        entry.columns[col.col_name] = {
          type: String(col.col_type).trim().toLowerCase(),
          notNull: Boolean(col.not_null),
          default: isGenerated ? null : normalizePostgresDefault(col.col_default),
          generated: isGenerated,
          primaryKey: pkMap?.get(col.col_name) ?? 0,
        };
      }

      for (const idx of indexRows) {
        const entry = tables[idx.table_name];
        if (!entry) continue;
        entry.indexes[idx.index_name] = {
          unique: Boolean(idx.is_unique),
          definition: normalizeSqlWhitespace(idx.definition),
        };
      }

      for (const entry of Object.values(tables)) {
        entry.columns = sortObjectKeys(entry.columns);
        entry.foreignKeys.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        entry.uniqueConstraints.sort((a, b) => a.join(",").localeCompare(b.join(",")));
        entry.indexes = sortObjectKeys(entry.indexes);
      }

      const meta = buildEngineMigrationHashes(migrations, "postgres");
      return sortObjectKeys({
        schemaVersion: 1,
        engine: "postgres",
        ...meta,
        tables,
      });
    } finally {
      await db.close();
    }
  } finally {
    await pg.stop();
  }
}

/** Parses normalized SQL column type into a comparable descriptor. */
function parseColumnType(rawType) {
  const t = String(rawType ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (t === "int" || t === "int4" || t === "integer") return { family: "int", rank: 2, raw: t };
  if (t === "smallint" || t === "int2") return { family: "int", rank: 1, raw: t };
  if (t === "bigint" || t === "int8") return { family: "int", rank: 3, raw: t };
  if (t === "real" || t === "float4") return { family: "float", rank: 1, raw: t };
  if (t === "double precision" || t === "float8" || t === "double") return { family: "float", rank: 2, raw: t };
  const numMatch = /^(?:numeric|decimal)(?:\((\d+)(?:,\s*(\d+))?\))?$/.exec(t);
  if (numMatch) {
    return {
      family: "numeric",
      precision: numMatch[1] ? Number(numMatch[1]) : Infinity,
      scale: numMatch[2] ? Number(numMatch[2]) : numMatch[1] ? 0 : Infinity,
      raw: t,
    };
  }
  const varcharMatch = /^(?:character varying|varchar)(?:\((\d+)\))?$/.exec(t);
  if (varcharMatch) {
    return { family: "text", maxLength: varcharMatch[1] ? Number(varcharMatch[1]) : Infinity, fixed: false, raw: t };
  }
  const charMatch = /^(?:character|char)(?:\((\d+)\))?$/.exec(t);
  if (charMatch) {
    return { family: "text", maxLength: charMatch[1] ? Number(charMatch[1]) : 1, fixed: true, raw: t };
  }
  if (t === "text" || t === "clob") return { family: "text", maxLength: Infinity, fixed: false, raw: t };
  if (t === "blob" || t === "bytea") return { family: "binary", raw: t };
  if (t === "boolean" || t === "bool") return { family: "boolean", raw: t };
  return { family: "other", raw: t };
}

/**
 * Returns `true` when changing a column from `fromType` to `toType` is safely widening or identical;
 * returns `false` when it narrows capacity, changes precision/scale lossily, or switches incompatible types.
 */
export function isSafeTypeTransition(fromType, toType) {
  const from = parseColumnType(fromType);
  const to = parseColumnType(toType);
  if (from.raw === to.raw) return true;

  // Same-family widening.
  if (from.family === "int" && to.family === "int") return to.rank >= from.rank;
  if (from.family === "float" && to.family === "float") return to.rank >= from.rank;
  if (from.family === "text" && to.family === "text") {
    if (from.fixed && !to.fixed) return to.maxLength >= from.maxLength;
    if (!from.fixed && to.fixed) return false;
    return to.maxLength >= from.maxLength;
  }
  if (from.family === "numeric" && to.family === "numeric") {
    if (to.precision === Infinity) return true;
    if (from.precision === Infinity) return false;
    return to.precision >= from.precision && to.scale >= from.scale && (to.precision - to.scale) >= (from.precision - from.scale);
  }

  // Safe cross-family widening: int -> unbounded numeric / lossless float / unbounded text; float/numeric -> unbounded text.
  if (from.family === "int" && to.family === "numeric" && to.precision === Infinity) {
    return true;
  }
  if (from.family === "int" && to.family === "float") {
    // SMALLINT (16-bit) fits losslessly in REAL (24-bit mantissa) and DOUBLE PRECISION (53-bit).
    // INTEGER (32-bit) fits losslessly only in DOUBLE PRECISION (53-bit), not REAL (24-bit).
    // BIGINT (64-bit) loses precision in both float types.
    return from.rank === 1 || (from.rank === 2 && to.rank >= 2);
  }
  if ((from.family === "int" || from.family === "float" || from.family === "numeric" || from.family === "boolean")
    && to.family === "text" && to.maxLength === Infinity && !to.fixed) {
    return true;
  }

  return false;
}

/** Strips an optional SQL schema qualifier (`public.items` -> `items`, `main.items` -> `items`). */
function stripSchemaQualifier(identifier) {
  const cleaned = String(identifier ?? "").replaceAll('"', "").replaceAll("`", "").trim();
  const dot = cleaned.lastIndexOf(".");
  return dot >= 0 ? cleaned.slice(dot + 1) : cleaned;
}

/** Resolves an unqualified/schema-qualified SQL identifier against keys in `mapObj`. */
function resolveSchemaKey(mapObj, rawName) {
  const bare = stripSchemaQualifier(rawName);
  if (!mapObj) return bare;
  if (Object.hasOwn(mapObj, bare)) return bare;
  const lower = bare.toLowerCase();
  if (Object.hasOwn(mapObj, lower)) return lower;
  const match = Object.keys(mapObj).find((k) => k.toLowerCase() === lower);
  return match ?? bare;
}

/**
 * Compares two canonical schema snapshots (`before` -> `after`) alongside any forward migrations (`newMigrations`)
 * and classifies every change into `baselineMutations` (always illegal), `destructive` (requires data-preserving
 * migration + `migration` PR label), and `additive` (safe).
 */
export function diffSchemaSnapshots(before, after, newMigrations = []) {
  const engine = after?.engine ?? before?.engine ?? "sqlite";
  const identical = canonicalStringify(before) === canonicalStringify(after);
  const baselineMutations = [];
  const destructive = [];
  const additive = [];

  // 1. Detect edited, removed, or back-inserted baselined migrations.
  const beforeMigs = before?.migrations ?? {};
  const afterMigs = after?.migrations ?? {};
  const beforeLastId = Number(before?.lastMigrationId ?? 0);
  for (const [idStr, expected] of Object.entries(beforeMigs)) {
    const current = afterMigs[idStr];
    if (!current) {
      baselineMutations.push({
        kind: "migration_removed",
        engine,
        migrationId: Number(idStr),
        message: `${engine}: baselined migration ${idStr} ("${expected.name}") was removed`,
      });
    } else if (current.sha256 !== expected.sha256) {
      baselineMutations.push({
        kind: "migration_edited",
        engine,
        migrationId: Number(idStr),
        message: `${engine}: baselined migration ${idStr} ("${expected.name}") SQL was modified (expected ${expected.sha256.slice(0, 12)}, got ${current.sha256.slice(0, 12)})`,
      });
    }
  }
  for (const [idStr, current] of Object.entries(afterMigs)) {
    if (Object.hasOwn(beforeMigs, idStr)) continue;
    const migId = Number(idStr);
    if (Number.isFinite(migId) && migId <= beforeLastId) {
      baselineMutations.push({
        kind: "migration_back_inserted",
        engine,
        migrationId: migId,
        message: `${engine}: migration ${idStr} ("${current.name}") was back-inserted at or below baseline watermark ${beforeLastId}`,
      });
    }
  }

  const beforeTables = before?.tables ?? {};
  const afterTables = after?.tables ?? {};

  // 2. Scan new migrations' DDL for explicit renames, drops, and truncates (catches TRUNCATE, DROP+CREATE, and DROP+ADD COLUMN too).
  const renamedTables = new Map(); // oldName -> newName
  const renamedCols = new Map(); // table -> Map(oldCol -> newCol)
  const ddlTableDrops = [];
  const ddlColumnDrops = [];
  for (const step of newMigrations) {
    const sql = engine === "postgres" ? step.postgres : step.sqlite;
    for (const finding of detectDestructiveDdl(sql)) {
      if (finding.kind === "RENAME TABLE" && finding.to) {
        const oldTable = resolveSchemaKey(beforeTables, finding.target);
        const newTable = resolveSchemaKey(afterTables, finding.to);
        renamedTables.set(oldTable, newTable);
      } else if (finding.kind === "RENAME COLUMN" && finding.table && finding.to) {
        const tableName = resolveSchemaKey(beforeTables, finding.table);
        const oldCol = resolveSchemaKey(beforeTables[tableName]?.columns, finding.target);
        const newCol = resolveSchemaKey(afterTables[tableName]?.columns, finding.to);
        if (!renamedCols.has(tableName)) renamedCols.set(tableName, new Map());
        renamedCols.get(tableName).set(oldCol, newCol);
      } else if (finding.kind === "TRUNCATE TABLE") {
        const tableName = resolveSchemaKey(beforeTables, finding.target);
        destructive.push({
          kind: "table_truncated",
          engine,
          table: tableName,
          migrationId: step.id,
          message: `${engine}: migration ${step.id} executes TRUNCATE TABLE "${tableName}"`,
        });
      } else if (finding.kind === "DROP TABLE") {
        ddlTableDrops.push({
          table: resolveSchemaKey(beforeTables, finding.target),
          migrationId: step.id,
        });
      } else if (finding.kind === "DROP COLUMN") {
        ddlColumnDrops.push({
          table: finding.table ? resolveSchemaKey(beforeTables, finding.table) : undefined,
          column: stripSchemaQualifier(finding.target),
          migrationId: step.id,
        });
      }
    }
  }

  const droppedTableNames = Object.keys(beforeTables).filter((name) => !Object.hasOwn(afterTables, name));
  const addedTableNames = Object.keys(afterTables).filter((name) => !Object.hasOwn(beforeTables, name));
  const matchedAddedTables = new Set();

  // 3. Table-level drops, renames, and additions.
  const colSignature = (tbl) => tbl?.columns ? Object.entries(tbl.columns).map(([k, v]) => `${k}:${v.type}:${v.notNull}`).sort().join("|") : "";

  for (const oldName of droppedTableNames) {
    const explicitTarget = renamedTables.get(oldName);
    if (explicitTarget && Object.hasOwn(afterTables, explicitTarget)) {
      matchedAddedTables.add(explicitTarget);
      destructive.push({
        kind: "table_renamed",
        engine,
        table: oldName,
        to: explicitTarget,
        message: `${engine}: table "${oldName}" was renamed to "${explicitTarget}"`,
      });
      continue;
    }
    // Heuristic rename detection (e.g. SQLite table rebuild under a new name with identical columns).
    const oldSig = colSignature(beforeTables[oldName]);
    const heuristicTarget = oldSig
      ? addedTableNames.find((cand) => !matchedAddedTables.has(cand) && colSignature(afterTables[cand]) === oldSig)
      : undefined;
    if (heuristicTarget) {
      matchedAddedTables.add(heuristicTarget);
      destructive.push({
        kind: "table_renamed",
        engine,
        table: oldName,
        to: heuristicTarget,
        message: `${engine}: table "${oldName}" appears renamed to "${heuristicTarget}"`,
      });
    } else {
      destructive.push({
        kind: "table_dropped",
        engine,
        table: oldName,
        message: `${engine}: table "${oldName}" was dropped`,
      });
    }
  }

  for (const newName of addedTableNames) {
    if (matchedAddedTables.has(newName)) continue;
    additive.push({
      kind: "table_added",
      engine,
      table: newName,
      message: `${engine}: table "${newName}" was added`,
    });
  }

  // Catch DROP TABLE on a table that still exists in `afterTables` (DROP + CREATE wipes all rows!).
  const reportedRecreatedTables = new Set();
  for (const drop of ddlTableDrops) {
    const dedupeKey = `${drop.table}\0${drop.migrationId}`;
    if (reportedRecreatedTables.has(dedupeKey)) continue;
    if (Object.hasOwn(beforeTables, drop.table) && Object.hasOwn(afterTables, drop.table)) {
      reportedRecreatedTables.add(dedupeKey);
      destructive.push({
        kind: "table_recreated",
        engine,
        table: drop.table,
        migrationId: drop.migrationId,
        message: `${engine}: migration ${drop.migrationId} drops and recreates existing table "${drop.table}"`,
      });
    }
  }

  // 4. Column-level diffs for tables present in both snapshots.
  const reportedDroppedCols = new Set();
  for (const tableName of Object.keys(beforeTables)) {
    if (!Object.hasOwn(afterTables, tableName)) continue;
    const beforeTbl = beforeTables[tableName];
    const afterTbl = afterTables[tableName];
    if (beforeTbl.virtual || afterTbl.virtual) {
      if (canonicalStringify(beforeTbl) !== canonicalStringify(afterTbl)) {
        destructive.push({
          kind: "virtual_table_changed",
          engine,
          table: tableName,
          message: `${engine}: virtual table "${tableName}" definition changed`,
        });
      }
      continue;
    }

    const beforeCols = beforeTbl.columns ?? {};
    const afterCols = afterTbl.columns ?? {};
    const tableRenames = renamedCols.get(tableName) ?? new Map();
    const droppedCols = Object.keys(beforeCols).filter((c) => !Object.hasOwn(afterCols, c));
    const addedCols = Object.keys(afterCols).filter((c) => !Object.hasOwn(beforeCols, c));
    const matchedAddedCols = new Set();

    for (const oldCol of droppedCols) {
      reportedDroppedCols.add(`${tableName}\0${oldCol}`);
      const explicitTarget = tableRenames.get(oldCol);
      if (explicitTarget && Object.hasOwn(afterCols, explicitTarget)) {
        matchedAddedCols.add(explicitTarget);
        destructive.push({
          kind: "column_renamed",
          engine,
          table: tableName,
          column: oldCol,
          to: explicitTarget,
          message: `${engine}: column "${tableName}.${oldCol}" was renamed to "${explicitTarget}"`,
        });
        continue;
      }
      // Heuristic column rename: single dropped + added column with identical type & nullability.
      const beforeDef = beforeCols[oldCol];
      const heuristicCol = droppedCols.length === 1 && addedCols.length === 1
        ? addedCols.find((cand) => !matchedAddedCols.has(cand) && afterCols[cand].type === beforeDef.type && afterCols[cand].notNull === beforeDef.notNull)
        : undefined;
      if (heuristicCol) {
        matchedAddedCols.add(heuristicCol);
        destructive.push({
          kind: "column_renamed",
          engine,
          table: tableName,
          column: oldCol,
          to: heuristicCol,
          message: `${engine}: column "${tableName}.${oldCol}" appears renamed to "${heuristicCol}"`,
        });
      } else {
        destructive.push({
          kind: "column_dropped",
          engine,
          table: tableName,
          column: oldCol,
          message: `${engine}: column "${tableName}.${oldCol}" was dropped`,
        });
      }
    }

    for (const newCol of addedCols) {
      if (matchedAddedCols.has(newCol)) continue;
      const colDef = afterCols[newCol];
      if (colDef.notNull && colDef.default === null && !colDef.generated) {
        destructive.push({
          kind: "not_null_without_default",
          engine,
          table: tableName,
          column: newCol,
          message: `${engine}: added required NOT NULL column "${tableName}.${newCol}" without a DEFAULT value`,
        });
      } else {
        additive.push({
          kind: "column_added",
          engine,
          table: tableName,
          column: newCol,
          message: `${engine}: added column "${tableName}.${newCol}" (${colDef.type}${colDef.notNull ? " NOT NULL" : ""})`,
        });
      }
    }

    for (const colName of Object.keys(beforeCols)) {
      if (!Object.hasOwn(afterCols, colName)) continue;
      const bCol = beforeCols[colName];
      const aCol = afterCols[colName];
      if (bCol.type !== aCol.type) {
        if (!isSafeTypeTransition(bCol.type, aCol.type)) {
          destructive.push({
            kind: "column_type_narrowed",
            engine,
            table: tableName,
            column: colName,
            from: bCol.type,
            to: aCol.type,
            message: `${engine}: column "${tableName}.${colName}" type narrowed/changed incompatibly (${bCol.type} -> ${aCol.type})`,
          });
        } else {
          additive.push({
            kind: "column_type_widened",
            engine,
            table: tableName,
            column: colName,
            from: bCol.type,
            to: aCol.type,
            message: `${engine}: column "${tableName}.${colName}" type widened (${bCol.type} -> ${aCol.type})`,
          });
        }
      }
      if (!bCol.notNull && aCol.notNull) {
        destructive.push({
          kind: "column_made_not_null",
          engine,
          table: tableName,
          column: colName,
          message: `${engine}: nullable column "${tableName}.${colName}" tightened to NOT NULL`,
        });
      } else if (bCol.notNull && !aCol.notNull) {
        additive.push({
          kind: "column_made_nullable",
          engine,
          table: tableName,
          column: colName,
          message: `${engine}: column "${tableName}.${colName}" relaxed to nullable`,
        });
      }
    }

    if (JSON.stringify(beforeTbl.primaryKey ?? []) !== JSON.stringify(afterTbl.primaryKey ?? [])) {
      destructive.push({
        kind: "primary_key_changed",
        engine,
        table: tableName,
        message: `${engine}: primary key of table "${tableName}" changed (${JSON.stringify(beforeTbl.primaryKey)} -> ${JSON.stringify(afterTbl.primaryKey)})`,
      });
    }
  }

  // 5. Catch DROP COLUMN + ADD COLUMN on an existing column (wipes all cell values while leaving the column in `afterTables`).
  const reportedRecreatedCols = new Set();
  for (const drop of ddlColumnDrops) {
    const candidateTables = drop.table
      ? [drop.table]
      : Object.keys(beforeTables).filter((t) => Object.hasOwn(afterTables, t));
    for (const tableName of candidateTables) {
      if (!Object.hasOwn(beforeTables, tableName) || !Object.hasOwn(afterTables, tableName)) continue;
      const beforeCols = beforeTables[tableName]?.columns ?? {};
      const afterCols = afterTables[tableName]?.columns ?? {};
      const colName = resolveSchemaKey(beforeCols, drop.column);
      if (!Object.hasOwn(beforeCols, colName) || !Object.hasOwn(afterCols, colName)) continue;
      if (reportedDroppedCols.has(`${tableName}\0${colName}`)) continue;
      const dedupeKey = `${tableName}\0${colName}\0${drop.migrationId}`;
      if (reportedRecreatedCols.has(dedupeKey)) continue;
      reportedRecreatedCols.add(dedupeKey);
      destructive.push({
        kind: "column_recreated",
        engine,
        table: tableName,
        column: colName,
        migrationId: drop.migrationId,
        message: `${engine}: migration ${drop.migrationId} drops and recreates existing column "${tableName}.${colName}"`,
      });
    }
  }

  return { identical, baselineMutations, destructive, additive };
}

/**
 * Verifies that destructive schema changes are backed by a forward migration carrying existing data over
 * (explicit `dataMigration` metadata or `removes: { since }`, plus data-carrying SQL when using backfill/copy-table).
 */
export function validateDataPreservingMigrations(destructiveFindings, newMigrations, engine) {
  if (!destructiveFindings.length) return [];
  const problems = [];
  if (!newMigrations.length) {
    problems.push(
      `${engine}: destructive schema change detected without a new forward migration: ${destructiveFindings.map((f) => f.message).join("; ")}`,
    );
    return problems;
  }

  const hasValidDeclaration = newMigrations.some((step) => {
    if (step.removes?.since) return true;
    const dm = step.dataMigration;
    if (!dm || !DATA_MIGRATION_STRATEGIES.has(dm.strategy) || typeof dm.description !== "string" || dm.description.trim().length < DATA_MIGRATION_DESCRIPTION_FLOOR) {
      return false;
    }
    const sql = stripSqlCommentsAndLiterals(engine === "postgres" ? step.postgres : step.sqlite);
    if (dm.strategy === "backfill") {
      return /\bUPDATE\b[\s\S]*\bSET\b|\bDEFAULT\b|\bUSING\b/i.test(sql);
    }
    if (dm.strategy === "copy-table") {
      return /\bINSERT\s+INTO\b[\s\S]*\bSELECT\b/i.test(sql);
    }
    if (dm.strategy === "rename") {
      return /\bRENAME\b|\bINSERT\s+INTO\b[\s\S]*\bSELECT\b/i.test(sql);
    }
    return dm.strategy === "owner-approved-delete";
  });

  if (!hasValidDeclaration) {
    problems.push(
      `${engine}: destructive schema change (${destructiveFindings.map((f) => `${f.kind}:${f.table}${f.column ? `.${f.column}` : ""}`).join(", ")}) requires a data-preserving forward migration carrying existing rows over (\`dataMigration: { strategy: "backfill" | "copy-table" | "rename" | "owner-approved-delete", description }\` with matching carryover SQL, or \`removes: { since }\` after v1.0).`,
    );
  }
  return problems;
}

/** Evaluates base-vs-head schema diffs and enforces the `migration` PR label gate on destructive diffs. */
export function evaluatePrMigrationGate({
  baseSnapshots,
  headSnapshots,
  migrations,
  prLabels = [],
  requireMigrationLabel = false,
}) {
  const problems = [];
  const normalizedLabels = new Set(prLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const allDestructive = [];

  for (const engine of ["sqlite", "postgres"]) {
    const before = baseSnapshots?.[engine];
    const after = headSnapshots?.[engine];
    if (!before) continue;
    if (!after) {
      problems.push(`${engine}: head schema snapshot is missing while base snapshot exists; cannot verify PR migration gate`);
      continue;
    }
    const baseLastId = Number(before.lastMigrationId ?? 0);
    const newMigrations = migrations.filter((m) => m.id > baseLastId);
    const diff = diffSchemaSnapshots(before, after, newMigrations);
    for (const mut of diff.baselineMutations) {
      problems.push(`${mut.message}; never edit or remove an existing migration — add a new forward migration instead`);
    }
    if (diff.destructive.length) {
      allDestructive.push(...diff.destructive);
      problems.push(...validateDataPreservingMigrations(diff.destructive, newMigrations, engine));
    }
  }

  if (allDestructive.length && requireMigrationLabel && !normalizedLabels.has("migration")) {
    const summary = allDestructive.map((d) => d.message).join("\n    - ");
    problems.push(
      `Destructive schema change detected without the \`migration\` pull request label (BP45, decision 0075):\n    - ${summary}\n  Add the \`migration\` label to this PR (reviewed by the lead; owner approval is required if stored data would be deleted), ensure a forward migration carries existing data over on both SQLite and PostgreSQL, and keep the upgrade drill green.`,
    );
  }

  return { ok: problems.length === 0, problems, destructive: allDestructive };
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** Returns true when `ref` resolves to a commit object in local git history. */
function gitCommitExists(ref) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER,
    });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
      return false;
    }
    throw error;
  }
}

/**
 * Reads a file from a validated git commit ref.
 * Returns `undefined` ONLY when the commit exists in git history AND `repoRelPath` genuinely did not exist at `ref`.
 * Fails closed (throws) when `ref` is missing/invalid or on any git I/O or maxBuffer error.
 */
export function readGitFile(ref, repoRelPath) {
  if (!gitCommitExists(ref)) {
    throw new Error(
      `Cannot read ${repoRelPath} from --base-ref "${ref}": commit does not exist in local git history (ensure checkout uses fetch-depth: 0).`,
    );
  }
  let pathExists = true;
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${repoRelPath}`], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (error) {
    if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
      pathExists = false;
    } else {
      throw error;
    }
  }
  if (!pathExists) return undefined;

  return execFileSync("git", ["show", `${ref}:${repoRelPath}`], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/**
 * Runs all Check 1 schema snapshot checks:
 *   1. Live SQLite introspection matches committed `schema-snapshot.sqlite.json`.
 *   2. Committed `schema-snapshot.postgres.json` migration hashes match `workspaceMigrations` AND
 *      (whenever `postgresUrl` is set or `requirePostgres` is true) live PostgreSQL introspection matches it.
 *   3. Post-baseline destructive changes against `stability-baseline.json` carry data-preservation migrations.
 *   4. When `baseRef` is supplied (PR CI), compares base snapshots against head snapshots and enforces the
 *      `migration` PR label whenever a destructive change is present.
 */
export async function runSchemaSnapshotChecks({
  migrations = workspaceMigrations,
  sqliteSnapshotPath = DEFAULT_SQLITE_SNAPSHOT_PATH,
  postgresSnapshotPath = DEFAULT_POSTGRES_SNAPSHOT_PATH,
  baselinePath = DEFAULT_BASELINE_PATH,
  postgresUrl = undefined,
  requirePostgres = false,
  baseRef = undefined,
  prLabels = [],
  requireMigrationLabel = false,
} = {}) {
  const problems = [];
  const resolvedPgUrl = postgresUrl === undefined ? (process.env.WORKSPACE_TEST_DATABASE_URL?.trim() || undefined) : (postgresUrl || undefined);
  const headSnapshots = {};

  // 1. Live SQLite schema vs committed SQLite snapshot.
  const liveSqlite = introspectSqliteSchema(migrations);
  headSnapshots.sqlite = liveSqlite;
  if (!existsSync(sqliteSnapshotPath)) {
    problems.push(`missing committed SQLite schema snapshot at ${relative(root, sqliteSnapshotPath)}; run \`pnpm stability:baseline\` or \`node --experimental-strip-types scripts/schema-snapshot.mjs --write\``);
  } else {
    const committedSqlite = JSON.parse(readFileSync(sqliteSnapshotPath, "utf8"));
    if (canonicalStringify(liveSqlite) !== canonicalStringify(committedSqlite)) {
      const diff = diffSchemaSnapshots(committedSqlite, liveSqlite, migrations.filter((m) => m.id > (committedSqlite.lastMigrationId ?? 0)));
      const details = [
        ...diff.baselineMutations.map((x) => x.message),
        ...diff.destructive.map((x) => x.message),
        ...diff.additive.map((x) => x.message),
      ];
      problems.push(
        `SQLite schema drift detected: live migrated schema differs from committed ${relative(root, sqliteSnapshotPath)}. Add a paired forward migration and update schema snapshots via \`pnpm stability:baseline\` or \`node --experimental-strip-types scripts/schema-snapshot.mjs --write\`${details.length ? ` (${details.slice(0, 8).join("; ")})` : ""}`,
      );
    }
  }

  // 2. PostgreSQL snapshot hash check + live PostgreSQL introspection when PG is available/required.
  let postgresLiveChecked = false;
  if (!existsSync(postgresSnapshotPath)) {
    problems.push(`missing committed PostgreSQL schema snapshot at ${relative(root, postgresSnapshotPath)}; run \`pnpm stability:baseline\` or \`node --experimental-strip-types scripts/schema-snapshot.mjs --write\``);
  } else {
    const committedPostgres = JSON.parse(readFileSync(postgresSnapshotPath, "utf8"));
    const expectedPgMeta = buildEngineMigrationHashes(migrations, "postgres");
    if (
      committedPostgres.migrationsHash !== expectedPgMeta.migrationsHash
      || committedPostgres.migrationCount !== expectedPgMeta.migrationCount
      || committedPostgres.lastMigrationId !== expectedPgMeta.lastMigrationId
    ) {
      problems.push(
        `PostgreSQL schema snapshot ${relative(root, postgresSnapshotPath)} is out of sync with workspaceMigrations (expected ${expectedPgMeta.migrationCount} migrations through id ${expectedPgMeta.lastMigrationId}, hash ${expectedPgMeta.migrationsHash.slice(0, 12)}). Regenerate snapshots via \`pnpm stability:baseline\` or \`node --experimental-strip-types scripts/schema-snapshot.mjs --write\``,
      );
    }
    if (resolvedPgUrl || requirePostgres) {
      const livePostgres = await introspectPostgresSchema(migrations, resolvedPgUrl);
      postgresLiveChecked = true;
      headSnapshots.postgres = livePostgres;
      if (canonicalStringify(livePostgres) !== canonicalStringify(committedPostgres)) {
        const diff = diffSchemaSnapshots(committedPostgres, livePostgres, migrations.filter((m) => m.id > (committedPostgres.lastMigrationId ?? 0)));
        const details = [
          ...diff.baselineMutations.map((x) => x.message),
          ...diff.destructive.map((x) => x.message),
          ...diff.additive.map((x) => x.message),
        ];
        problems.push(
          `PostgreSQL schema drift detected: live migrated schema differs from committed ${relative(root, postgresSnapshotPath)}. Regenerate snapshots via \`pnpm stability:baseline\` or \`node --experimental-strip-types scripts/schema-snapshot.mjs --write\`${details.length ? ` (${details.slice(0, 8).join("; ")})` : ""}`,
        );
      }
    } else {
      headSnapshots.postgres = committedPostgres;
    }
  }

  // 3. Check post-baseline migrations against stability-baseline.json watermark (catches destructive changes even locally).
  if (existsSync(baselinePath)) {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    if ((baseline.mode === "trial" || baseline.mode === "frozen") && Number.isInteger(baseline.lastMigrationId)) {
      const postBaseline = migrations.filter((m) => m.id > baseline.lastMigrationId);
      if (postBaseline.length > 0) {
        const baselineMigrations = migrations.filter((m) => m.id <= baseline.lastMigrationId);
        const baselineSqliteSchema = introspectSqliteSchema(baselineMigrations);
        const sqliteDiff = diffSchemaSnapshots(baselineSqliteSchema, liveSqlite, postBaseline);
        if (sqliteDiff.destructive.length) {
          problems.push(...validateDataPreservingMigrations(sqliteDiff.destructive, postBaseline, "sqlite"));
        }
        if (postgresLiveChecked && headSnapshots.postgres) {
          const baselinePgSchema = await introspectPostgresSchema(baselineMigrations, resolvedPgUrl);
          const pgDiff = diffSchemaSnapshots(baselinePgSchema, headSnapshots.postgres, postBaseline);
          if (pgDiff.destructive.length) {
            problems.push(...validateDataPreservingMigrations(pgDiff.destructive, postBaseline, "postgres"));
          }
        }
      }
    }
  }

  // 4. PR base-ref diff & `migration` label gate.
  let destructiveCount = 0;
  if (baseRef) {
    if (!gitCommitExists(baseRef)) {
      problems.push(
        `Invalid or unfetched --base-ref "${baseRef}": commit does not exist in local git history (BP45 PR migration gate refuses to fail open; ensure git checkout fetched the base commit with fetch-depth: 0).`,
      );
    } else {
      const baseSqliteText = readGitFile(baseRef, relative(root, sqliteSnapshotPath).replaceAll("\\", "/"));
      const basePostgresText = readGitFile(baseRef, relative(root, postgresSnapshotPath).replaceAll("\\", "/"));
      const baseSnapshots = {
        sqlite: baseSqliteText !== undefined ? JSON.parse(baseSqliteText) : undefined,
        postgres: basePostgresText !== undefined ? JSON.parse(basePostgresText) : undefined,
      };
      const prGate = evaluatePrMigrationGate({
        baseSnapshots,
        headSnapshots,
        migrations,
        prLabels,
        requireMigrationLabel,
      });
      destructiveCount = prGate.destructive.length;
      problems.push(...prGate.problems);
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    summary: {
      migrationCount: liveSqlite.migrationCount,
      lastMigrationId: liveSqlite.lastMigrationId,
      sqliteTables: Object.keys(liveSqlite.tables).length,
      postgresTables: headSnapshots.postgres ? Object.keys(headSnapshots.postgres.tables).length : 0,
      postgresLiveChecked,
      destructiveCount,
    },
  };
}

/** Generates and writes BOTH SQLite and PostgreSQL canonical schema snapshots. */
export async function writeSchemaSnapshots({
  migrations = workspaceMigrations,
  sqliteSnapshotPath = DEFAULT_SQLITE_SNAPSHOT_PATH,
  postgresSnapshotPath = DEFAULT_POSTGRES_SNAPSHOT_PATH,
  postgresUrl = process.env.WORKSPACE_TEST_DATABASE_URL?.trim() || undefined,
  sqliteOnly = false,
} = {}) {
  const sqliteSnapshot = introspectSqliteSchema(migrations);
  writeFileAtomic(sqliteSnapshotPath, `${JSON.stringify(sqliteSnapshot, null, 2)}\n`);
  let postgresSnapshot;
  if (!sqliteOnly) {
    postgresSnapshot = await introspectPostgresSchema(migrations, postgresUrl);
    writeFileAtomic(postgresSnapshotPath, `${JSON.stringify(postgresSnapshot, null, 2)}\n`);
  }
  return { sqliteSnapshot, postgresSnapshot };
}

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== "string" || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value.trim();
}

/** Parses `--pr-labels` from either a GitHub Actions `toJSON(...)` JSON array or a comma-separated list. */
export function parsePrLabels(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON array passed to --pr-labels: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error("Expected --pr-labels JSON value to be an array of label names");
    }
    return parsed.map((item) => String(item).trim()).filter(Boolean);
  }
  return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
}

function parseArgs(argv) {
  const flags = {
    mode: "check",
    sqliteSnapshotPath: DEFAULT_SQLITE_SNAPSHOT_PATH,
    postgresSnapshotPath: DEFAULT_POSTGRES_SNAPSHOT_PATH,
    baselinePath: DEFAULT_BASELINE_PATH,
    sqliteOnly: false,
    requirePostgres: false,
    baseRef: undefined,
    prLabels: [],
    requireMigrationLabel: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--write") flags.mode = "write";
    else if (arg === "--check") flags.mode = "check";
    else if (arg === "--sqlite-only") flags.sqliteOnly = true;
    else if (arg === "--require-postgres") flags.requirePostgres = true;
    else if (arg === "--require-migration-label") flags.requireMigrationLabel = true;
    else if (arg === "--base-ref") { flags.baseRef = requireArgValue(argv, i, "--base-ref") || undefined; i++; }
    else if (arg === "--pr-labels") {
      flags.prLabels = parsePrLabels(argv[i + 1] ?? "");
      i++;
    } else if (arg === "--sqlite-snapshot") { flags.sqliteSnapshotPath = resolve(requireArgValue(argv, i, "--sqlite-snapshot")); i++; }
    else if (arg === "--postgres-snapshot") { flags.postgresSnapshotPath = resolve(requireArgValue(argv, i, "--postgres-snapshot")); i++; }
    else if (arg === "--baseline") { flags.baselinePath = resolve(requireArgValue(argv, i, "--baseline")); i++; }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return flags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === "write") {
    const { sqliteSnapshot, postgresSnapshot } = await writeSchemaSnapshots({
      sqliteSnapshotPath: args.sqliteSnapshotPath,
      postgresSnapshotPath: args.postgresSnapshotPath,
      sqliteOnly: args.sqliteOnly,
    });
    console.log(
      `Schema snapshots written: SQLite (${Object.keys(sqliteSnapshot.tables).length} tables, ${sqliteSnapshot.migrationCount} migrations through id ${sqliteSnapshot.lastMigrationId})${
        postgresSnapshot ? `, PostgreSQL (${Object.keys(postgresSnapshot.tables).length} tables)` : ""
      }.`,
    );
  } else {
    const result = await runSchemaSnapshotChecks({
      sqliteSnapshotPath: args.sqliteSnapshotPath,
      postgresSnapshotPath: args.postgresSnapshotPath,
      baselinePath: args.baselinePath,
      requirePostgres: args.requirePostgres,
      baseRef: args.baseRef,
      prLabels: args.prLabels,
      requireMigrationLabel: args.requireMigrationLabel,
    });
    if (!result.ok) {
      console.error(`${result.problems.length} schema snapshot rule${result.problems.length === 1 ? " is" : "s are"} broken (BP45, STAB-BP-001):\n  ${result.problems.join("\n  ")}`);
      process.exit(1);
    }
    const { migrationCount, lastMigrationId, sqliteTables, postgresTables, postgresLiveChecked, destructiveCount } = result.summary;
    console.log(
      `Schema snapshots verified: SQLite (${sqliteTables} tables, live) & PostgreSQL (${postgresTables} tables, ${postgresLiveChecked ? "live" : "hash-verified"}), ${migrationCount} migrations through id ${lastMigrationId}${destructiveCount ? `, ${destructiveCount} destructive change(s) approved with migration label` : ""}.`,
    );
  }
}
