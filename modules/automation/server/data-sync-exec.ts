import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { resolve as resolvePath } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import pg from "pg";
import {
  DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT,
  type AllowedRunWindow, type DataNodeHttpSpec, type DataNodeQuerySpec, type DataSyncColumnSchema, type SchemaDriftDiff, type SchemaDriftTypeChange,
} from "@open-workspace/automation-contracts/data-sync";
import { WorkspaceError } from "@open-workspace/core/errors";
import { addressForm, refusedAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { answerBody, send as outsideSend, type OutsideTransport } from "./outside.ts";
import type { StoredDataConnection } from "./repository.ts";

/*
 * Query & HTTP execution engine for BP52 Data Sync in Flows (section 4.1 & 4.2):
 * - Strict parameterized SQL compilation (:param or $1..$N -> bound parameters, NEVER string interpolation)
 * - Read-only SQL enforcement, single-statement check, allowedTables/allowedColumns enforcement, rowLimit wrapper
 * - SQLite via Node built-in `node:sqlite` (DatabaseSync) and PostgreSQL via existing `pg` dependency
 * - HTTP via guarded `outside.ts` transport obeying deployment SSRF / private-network rules
 * - Per-connection `maxConcurrentQueries` concurrency cap and `allowedRunWindow` timezone guard
 * - Deterministic schema inference & drift comparison
 */

const FORBIDDEN_READ_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "ATTACH", "DETACH", "PRAGMA", "COPY",
  "GRANT", "REVOKE", "TRUNCATE", "VACUUM", "REINDEX", "REPLACE", "MERGE", "CALL", "DO", "EXEC", "EXECUTE",
]);

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/**
 * Masks string literals (`'...'`) and SQL comments (`--...`, `/*...*\/`) with spaces so structural inspection
 * never confuses text inside quotes or comments for SQL tokens or semicolons.
 */
export function stripSqlLiteralsAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") { out += " "; i += 1; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) { out += " "; i += 1; }
      if (i < sql.length) { out += "  "; i += 2; }
      continue;
    }
    if (ch === "'") {
      out += " ";
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") { out += "  "; i += 2; continue; }
        if (sql[i] === "'") { out += " "; i += 1; break; }
        out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extracts CTE names declared in `WITH name AS (...)` clauses so table checks do not reject CTEs. */
function extractCteNames(masked: string): Set<string> {
  const ctes = new Set<string>();
  const trimmed = masked.trim();
  if (!/^WITH\b/i.test(trimmed)) return ctes;
  const regex = /(?:^WITH(?:\s+RECURSIVE)?|,)\s+("?[A-Za-z_][A-Za-z0-9_]*"?)\s*(?:\([^)]*\))?\s+AS\s*\(/gi;
  for (const match of trimmed.matchAll(regex)) {
    const name = match[1]?.replaceAll('"', "").toLowerCase();
    if (name) ctes.add(name);
  }
  return ctes;
}

/** Extracts table identifiers referenced after FROM / JOIN in a SQL statement. */
export function extractReferencedTables(sql: string): string[] {
  const masked = stripSqlLiteralsAndComments(sql);
  const ctes = extractCteNames(masked);
  const tables = new Set<string>();
  const regex = /\b(?:FROM|JOIN)\s+(?!\()([A-Za-z_"][A-Za-z0-9_".]*)/gi;
  for (const match of masked.matchAll(regex)) {
    const raw = match[1]?.replaceAll('"', "").trim();
    if (!raw) continue;
    const base = raw.includes(".") ? raw.split(".").pop()! : raw;
    if (ctes.has(base.toLowerCase())) continue;
    tables.add(raw);
  }
  return [...tables];
}

/** Validates SQL template safety, single-statement rule, read-only guard, and allowedTables. */
export function validateSqlQuery(
  queryTemplate: string,
  options: { readOnly: boolean; allowedTables?: readonly string[] },
): string {
  const trimmed = queryTemplate.trim();
  if (!trimmed) throw new WorkspaceError("invalid_input", "SQL query cannot be empty.");
  const masked = stripSqlLiteralsAndComments(trimmed);
  const strippedTrailing = masked.replace(/;\s*$/, "");
  if (strippedTrailing.includes(";")) {
    throw new WorkspaceError("invalid_input", "Multiple SQL statements are not allowed.");
  }
  const cleanQuery = trimmed.replace(/;\s*$/, "");
  if (options.readOnly) {
    if (!/^\s*(?:SELECT|WITH)\b/i.test(strippedTrailing)) {
      throw new WorkspaceError("forbidden", "Only read-only SELECT queries are permitted here.");
    }
    const tokens = strippedTrailing.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? [];
    for (const token of tokens) {
      if (FORBIDDEN_READ_KEYWORDS.has(token.toUpperCase())) {
        throw new WorkspaceError("forbidden", `SQL keyword "${token.toUpperCase()}" is not permitted in a read-only query.`);
      }
    }
  }
  if (options.allowedTables && options.allowedTables.length > 0) {
    const allowed = new Set(options.allowedTables.map((t) => t.toLowerCase()));
    const referenced = extractReferencedTables(cleanQuery);
    for (const table of referenced) {
      const lower = table.toLowerCase();
      const unqualified = lower.includes(".") ? lower.split(".").pop()! : lower;
      if (!allowed.has(lower) && !allowed.has(unqualified)) {
        throw new WorkspaceError("forbidden", `Table "${table}" is not in this node's allowedTables list.`);
      }
    }
  }
  return cleanQuery;
}

/**
 * Compiles a parameterized SQL query template with `:paramName` or `$1..$N` placeholders into dialect SQL
 * (`?` for sqlite, `$1..$N` for postgres) and an ordered array of bound parameter values.
 * Never interpolates parameter values into SQL text.
 */
export function compileParameterizedSql(
  queryTemplate: string,
  dialect: "sqlite" | "postgres",
  boundParams: Record<string, unknown>,
  parameterOrder?: readonly string[],
): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  let sql = "";
  let i = 0;
  let pgIndex = 0;

  while (i < queryTemplate.length) {
    const ch = queryTemplate[i];
    const next = queryTemplate[i + 1];
    // Preserve SQL comments verbatim without parsing placeholders inside them.
    if (ch === "-" && next === "-") {
      while (i < queryTemplate.length && queryTemplate[i] !== "\n") { sql += queryTemplate[i]; i += 1; }
      continue;
    }
    if (ch === "/" && next === "*") {
      sql += "/*";
      i += 2;
      while (i < queryTemplate.length && !(queryTemplate[i] === "*" && queryTemplate[i + 1] === "/")) {
        sql += queryTemplate[i];
        i += 1;
      }
      if (i < queryTemplate.length) { sql += "*/"; i += 2; }
      continue;
    }
    // Preserve single-quoted string literals verbatim.
    if (ch === "'") {
      sql += "'";
      i += 1;
      while (i < queryTemplate.length) {
        if (queryTemplate[i] === "'" && queryTemplate[i + 1] === "'") { sql += "''"; i += 2; continue; }
        sql += queryTemplate[i];
        if (queryTemplate[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    // Preserve PostgreSQL type cast `::type` verbatim!
    if (ch === ":" && next === ":") {
      sql += "::";
      i += 2;
      continue;
    }
    // Named parameter `:paramName`
    if (ch === ":" && /[A-Za-z_]/.test(next ?? "")) {
      let j = i + 1;
      while (j < queryTemplate.length && /[A-Za-z0-9_]/.test(queryTemplate[j])) j += 1;
      const name = queryTemplate.slice(i + 1, j);
      if (!Object.hasOwn(boundParams, name)) {
        throw new WorkspaceError("invalid_input", `Missing value for query parameter ":${name}".`);
      }
      values.push(boundParams[name] ?? null);
      pgIndex += 1;
      sql += dialect === "sqlite" ? "?" : `$${pgIndex}`;
      i = j;
      continue;
    }
    // Positional parameter `$1`, `$2`, ...
    if (ch === "$" && /[1-9]/.test(next ?? "")) {
      let j = i + 1;
      while (j < queryTemplate.length && /[0-9]/.test(queryTemplate[j])) j += 1;
      const pos = Number(queryTemplate.slice(i + 1, j));
      const name = parameterOrder?.[pos - 1];
      if (!name || !Object.hasOwn(boundParams, name)) {
        throw new WorkspaceError("invalid_input", `Missing value for positional parameter $${pos}${name ? ` (${name})` : ""}.`);
      }
      values.push(boundParams[name] ?? null);
      pgIndex += 1;
      sql += dialect === "sqlite" ? "?" : `$${pgIndex}`;
      i = j;
      continue;
    }
    sql += ch;
    i += 1;
  }

  return { sql, values };
}

/** Extracts parameter names referenced by `:name` placeholders in a query template. */
export function extractQueryParamNames(queryTemplate: string): string[] {
  const masked = stripSqlLiteralsAndComments(queryTemplate);
  const names = new Set<string>();
  const regex = /(?<!:):([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const match of masked.matchAll(regex)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

/** Projects rows to `allowedColumns` when declared and normalizes cell values to plain JSON primitives. */
export function projectRows(
  rawRows: Record<string, unknown>[],
  allowedColumns: readonly string[],
  rowLimit: number,
): { rows: Record<string, unknown>[]; columnNames: string[]; truncated: boolean } {
  const cap = Math.max(1, Math.min(rowLimit || DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT));
  const truncated = rawRows.length > cap;
  const sliced = truncated ? rawRows.slice(0, cap) : rawRows;
  const allowMap = allowedColumns.length
    ? new Map(allowedColumns.map((col) => [col.toLowerCase(), col]))
    : undefined;

  const columnSet = new Set<string>();
  if (allowMap) {
    for (const col of allowedColumns) columnSet.add(col);
  }
  const rows = sliced.map((raw) => {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(raw)) {
      if (allowMap) {
        const canonical = allowMap.get(key.toLowerCase());
        if (!canonical) continue;
        out[canonical] = normalizeCell(val);
      } else {
        columnSet.add(key);
        out[key] = normalizeCell(val);
      }
    }
    return out;
  });
  return { rows, columnNames: [...columnSet], truncated };
}

function normalizeCell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return JSON.parse(JSON.stringify(value));
}

/** Checks whether `at` falls inside `window` in `window.timezone`. Throws `precondition_failed` when outside. */
export function assertWithinRunWindow(window: AllowedRunWindow | undefined, at: number, connectionName: string): void {
  if (!window) return;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone: window.timezone,
      hour: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    }).formatToParts(new Date(at));
  } catch {
    throw new WorkspaceError("invalid_input", `Connection "${connectionName}" has an invalid allowedRunWindow timezone: ${window.timezone}.`);
  }
  const hourStr = parts.find((part) => part.type === "hour")?.value ?? "0";
  const weekdayStr = parts.find((part) => part.type === "weekday")?.value ?? "Sun";
  const hour = Number(hourStr) % 24;
  const day = WEEKDAY_INDEX[weekdayStr] ?? 0;

  const windowDetail = {
    startHour: window.startHour,
    endHour: window.endHour,
    timezone: window.timezone,
    ...(window.daysOfWeek ? { daysOfWeek: window.daysOfWeek } : {}),
  };
  if (window.daysOfWeek && window.daysOfWeek.length > 0 && !window.daysOfWeek.includes(day)) {
    throw new WorkspaceError(
      "precondition_failed",
      `Connection "${connectionName}" only allows runs during its configured window (${formatWindow(window)}). Current time is outside the allowed days.`,
      { detail: { reason: "outside_run_window", window: windowDetail } },
    );
  }
  const { startHour, endHour } = window;
  const inHours = startHour === endHour
    ? true
    : startHour < endHour
      ? hour >= startHour && hour < endHour
      : hour >= startHour || hour < endHour;
  if (!inHours) {
    throw new WorkspaceError(
      "precondition_failed",
      `Connection "${connectionName}" only allows runs during its configured window (${formatWindow(window)}). Current hour (${hour}:00 ${window.timezone}) is outside this window.`,
      { detail: { reason: "outside_run_window", window: windowDetail, currentHour: hour } },
    );
  }
}

export function formatWindow(window: AllowedRunWindow): string {
  const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return `${pad(window.startHour)}–${pad(window.endHour)} ${window.timezone}`;
}

/** Validates an `AllowedRunWindow` before persisting it. */
export function validateRunWindow(window: AllowedRunWindow | undefined): AllowedRunWindow | undefined {
  if (!window) return undefined;
  if (!Number.isInteger(window.startHour) || window.startHour < 0 || window.startHour > 23) {
    throw new WorkspaceError("invalid_input", "allowedRunWindow.startHour must be an integer between 0 and 23.");
  }
  if (!Number.isInteger(window.endHour) || window.endHour < 0 || window.endHour > 24) {
    throw new WorkspaceError("invalid_input", "allowedRunWindow.endHour must be an integer between 0 and 24.");
  }
  if (!window.timezone?.trim()) {
    throw new WorkspaceError("invalid_input", "allowedRunWindow.timezone is required.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: window.timezone.trim() });
  } catch {
    throw new WorkspaceError("invalid_input", `Unknown IANA timezone "${window.timezone}" in allowedRunWindow.`);
  }
  if (window.daysOfWeek) {
    for (const d of window.daysOfWeek) {
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        throw new WorkspaceError("invalid_input", "allowedRunWindow.daysOfWeek entries must be integers from 0 (Sunday) to 6 (Saturday).");
      }
    }
  }
  return {
    startHour: window.startHour,
    endHour: window.endHour,
    timezone: window.timezone.trim(),
    ...(window.daysOfWeek?.length ? { daysOfWeek: [...new Set(window.daysOfWeek)].sort((a, b) => a - b) } : {}),
  };
}

/** Per-connection active-query limiter enforcing `maxConcurrentQueries` (BP52 section 4.2). */
export class ConnectionConcurrencyLimiter {
  private readonly active = new Map<string, number>();

  acquire(workspace: string, connectionId: string, connectionName: string, limit: number): () => void {
    const key = `${workspace}:${connectionId}`;
    const max = Math.max(1, limit);
    const current = this.active.get(key) ?? 0;
    if (current >= max) {
      throw new WorkspaceError(
        "rate_limited",
        `Connection "${connectionName}" already has ${current} concurrent quer${current === 1 ? "y" : "ies"} running (limit: ${max}). Try again shortly.`,
        { detail: { reason: "max_concurrent_queries", connectionId, limit: max, active: current } },
      );
    }
    this.active.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.active.get(key) ?? 1) - 1;
      if (next <= 0) this.active.delete(key);
      else this.active.set(key, next);
    };
  }

  activeCount(workspace: string, connectionId: string): number {
    return this.active.get(`${workspace}:${connectionId}`) ?? 0;
  }
}

/** Infers sorted column names and primitive types from a set of rows for schema drift detection. */
export function inferSchema(columnNames: readonly string[], rows: readonly Record<string, unknown>[]): DataSyncColumnSchema[] {
  const names = [...new Set([...columnNames, ...rows.flatMap((row) => Object.keys(row))])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return names.map((name) => {
    let inferred: DataSyncColumnSchema["type"] = "null";
    for (const row of rows) {
      const value = row[name];
      if (value === null || value === undefined) continue;
      const kind: DataSyncColumnSchema["type"] = typeof value === "string"
        ? "string"
        : typeof value === "number"
          ? "number"
          : typeof value === "boolean"
            ? "boolean"
            : "object";
      if (inferred === "null") {
        inferred = kind;
      } else if (inferred !== kind) {
        inferred = "object";
        break;
      }
    }
    return { name, type: inferred };
  });
}

/** Compares incoming schema against the last stored schema. Returns a diff if incompatible drift is found. */
export function detectSchemaDrift(
  expected: readonly DataSyncColumnSchema[],
  actual: readonly DataSyncColumnSchema[],
  detectedAt: number,
  runId: string,
): SchemaDriftDiff | undefined {
  const expectedMap = new Map(expected.map((c) => [c.name, c.type]));
  const actualMap = new Map(actual.map((c) => [c.name, c.type]));
  const missing: string[] = [];
  const added: string[] = [];
  const typeChanges: SchemaDriftTypeChange[] = [];

  for (const col of expected) {
    if (!actualMap.has(col.name)) {
      missing.push(col.name);
      continue;
    }
    const actualType = actualMap.get(col.name)!;
    if (col.type !== "null" && actualType !== "null" && col.type !== actualType) {
      typeChanges.push({ column: col.name, expected: col.type, actual: actualType });
    }
  }
  for (const col of actual) {
    if (!expectedMap.has(col.name)) added.push(col.name);
  }
  if (!missing.length && !added.length && !typeChanges.length) return undefined;
  return {
    expected: [...expected],
    actual: [...actual],
    missing,
    added,
    typeChanges,
    detectedAt,
    runId,
  };
}

/** Validates a SQLite file path against traversal and workspace internal DB access. */
export function validateSqlitePath(rawPath: string, rules: AddressRules, workspaceDataDir?: string): string {
  if (!rules.privateNetworks && !rules.loopback) {
    throw new WorkspaceError("forbidden", "Local SQLite database connections are disabled unless private network access is permitted by deployment configuration.");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("..")) {
    throw new WorkspaceError("invalid_input", "SQLite database path must be an absolute file path without '..' traversal.");
  }
  const resolved = resolvePath(trimmed);
  if (workspaceDataDir) {
    const internalRoot = resolvePath(workspaceDataDir);
    if (resolved === internalRoot || resolved.startsWith(`${internalRoot}/`) || resolved.startsWith(`${internalRoot}\\`)) {
      throw new WorkspaceError("forbidden", "A data connection cannot open the workspace's own internal database directory.");
    }
  }
  return resolved;
}

/** Validates a PostgreSQL host against deployment SSRF / private-network rules. */
export async function checkPostgresHost(host: string, rules: AddressRules): Promise<void> {
  const cleanHost = host.trim().replace(/^\[(.*)\]$/, "$1");
  if (!cleanHost) throw new WorkspaceError("invalid_input", "PostgreSQL connection requires a host.");
  if (isIP(cleanHost)) {
    const refused = refusedAddress(cleanHost, rules);
    if (refused) throw new WorkspaceError("forbidden", `PostgreSQL host "${cleanHost}" was refused by deployment address rules: ${refused}`);
    return;
  }
  const resolved = await dnsLookup(cleanHost, { all: true, verbatim: true }).catch(() => {
    throw new WorkspaceError("forbidden", `PostgreSQL host "${cleanHost}" could not be resolved.`);
  });
  for (const entry of resolved) {
    const refused = refusedAddress(entry.address, rules);
    if (refused) throw new WorkspaceError("forbidden", `PostgreSQL host "${cleanHost}" was refused by deployment address rules: ${refused}`);
  }
}

/** Parses PostgreSQL connection info from config + optional sealed secret (connection string or password). */
export function parsePostgresConnection(
  connection: StoredDataConnection,
  secret: string | undefined,
): { host: string; port: number; database: string; user?: string; password?: string; ssl?: boolean } {
  if (secret && /^postgres(?:ql)?:\/\//i.test(secret.trim())) {
    const url = new URL(secret.trim());
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      database: decodeURIComponent(url.pathname.replace(/^\//, "")) || connection.config.database || "postgres",
      ...(url.username ? { user: decodeURIComponent(url.username) } : connection.config.user ? { user: connection.config.user } : {}),
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
      ...(connection.config.ssl ? { ssl: true } : {}),
    };
  }
  const host = connection.config.host?.trim();
  const database = connection.config.database?.trim();
  if (!host || !database) {
    throw new WorkspaceError("not_configured", `PostgreSQL connection "${connection.name}" is missing host or database.`);
  }
  return {
    host,
    port: connection.config.port ?? 5432,
    database,
    ...(connection.config.user ? { user: connection.config.user } : {}),
    ...(secret ? { password: secret } : {}),
    ...(connection.config.ssl ? { ssl: true } : {}),
  };
}

/** Executes a database query against a SQLite or PostgreSQL data connection with full guardrails. */
export async function executeDatabaseQuery(options: {
  connection: StoredDataConnection;
  secret?: string;
  spec: DataNodeQuerySpec;
  boundParams: Record<string, unknown>;
  readOnly: boolean;
  allowedTables: readonly string[];
  allowedColumns: readonly string[];
  rowLimit: number;
  rules: AddressRules;
  workspaceDataDir?: string;
  /** Optional artificial delay hook used by unit/API tests to verify concurrency caps deterministically. */
  beforeQuery?: () => Promise<void>;
}): Promise<{ rows: Record<string, unknown>[]; columnNames: string[]; truncated: boolean }> {
  const { connection, secret, spec, boundParams, readOnly, allowedTables, allowedColumns, rowLimit, rules, workspaceDataDir } = options;
  const cleanQuery = validateSqlQuery(spec.queryTemplate, { readOnly, allowedTables });
  const cap = Math.max(1, Math.min(rowLimit || DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT));
  const dialect = connection.kind === "postgres" ? "postgres" : "sqlite";
  // Wrap read queries so row limit (+1 to detect truncation) is enforced inside the database engine.
  const wrappedTemplate = readOnly ? `SELECT * FROM (${cleanQuery}) AS _ow_sub LIMIT ${cap + 1}` : cleanQuery;
  const { sql, values } = compileParameterizedSql(wrappedTemplate, dialect, boundParams, spec.parameterOrder);

  if (options.beforeQuery) await options.beforeQuery();

  if (connection.kind === "sqlite") {
    const dbPath = validateSqlitePath(connection.config.sqlitePath ?? "", rules, workspaceDataDir);
    const db = new DatabaseSync(dbPath, { readOnly });
    try {
      const stmt = db.prepare(sql);
      if (readOnly) {
        const raw = stmt.all(...(values as SQLInputValue[])) as Record<string, unknown>[];
        return projectRows(raw, allowedColumns, cap);
      }
      const result = stmt.run(...(values as SQLInputValue[]));
      return {
        rows: [{ changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }],
        columnNames: ["changes", "lastInsertRowid"],
        truncated: false,
      };
    } finally {
      db.close();
    }
  }

  if (connection.kind === "postgres") {
    const conn = parsePostgresConnection(connection, secret);
    await checkPostgresHost(conn.host, rules);
    const timeoutMs = connection.config.timeoutMs ?? 30_000;
    const client = new pg.Client({
      host: conn.host,
      port: conn.port,
      database: conn.database,
      ...(conn.user ? { user: conn.user } : {}),
      ...(conn.password ? { password: conn.password } : {}),
      ...(conn.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
      connectionTimeoutMillis: Math.min(timeoutMs, 15_000),
      query_timeout: timeoutMs,
    });
    await client.connect();
    try {
      if (readOnly) {
        await client.query("BEGIN TRANSACTION READ ONLY");
        try {
          const result = await client.query(sql, values);
          return projectRows(result.rows as Record<string, unknown>[], allowedColumns, cap);
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
        }
      }
      const result = await client.query(sql, values);
      const rawRows = (result.rows ?? []) as Record<string, unknown>[];
      if (rawRows.length > 0) return projectRows(rawRows, allowedColumns, cap);
      return { rows: [{ rowCount: result.rowCount ?? 0 }], columnNames: ["rowCount"], truncated: false };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  throw new WorkspaceError("invalid_input", `Connection "${connection.name}" of kind "${connection.kind}" cannot execute SQL queries.`);
}

/** Replaces `{{paramName}}` placeholders inside strings/objects/arrays with resolved parameter values. */
function substituteTemplate(template: unknown, params: Record<string, unknown>): unknown {
  if (typeof template === "string") {
    const exact = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(template);
    if (exact) {
      return Object.hasOwn(params, exact[1]) ? params[exact[1]] : "";
    }
    return template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, name: string) =>
      Object.hasOwn(params, name) && params[name] !== undefined && params[name] !== null ? String(params[name]) : "",
    );
  }
  if (Array.isArray(template)) return template.map((item) => substituteTemplate(item, params));
  if (template && typeof template === "object") {
    return Object.fromEntries(Object.entries(template as Record<string, unknown>).map(([k, v]) => [k, substituteTemplate(v, params)]));
  }
  return template;
}

/** Extracts an array of row objects from a JSON response using optional dot-path `rowsPath`. */
function extractRowsFromHttpBody(body: unknown, rowsPath?: string): Record<string, unknown>[] {
  let target: unknown = body;
  if (rowsPath?.trim()) {
    for (const segment of rowsPath.trim().split(".")) {
      if (target && typeof target === "object" && !Array.isArray(target)) {
        target = (target as Record<string, unknown>)[segment];
      } else {
        target = undefined;
        break;
      }
    }
  }
  if (Array.isArray(target)) {
    return target.map((entry) =>
      entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : { value: entry },
    );
  }
  if (target && typeof target === "object") {
    const record = target as Record<string, unknown>;
    if (!rowsPath && Array.isArray(record.rows)) return extractRowsFromHttpBody(record.rows);
    if (!rowsPath && Array.isArray(record.items)) return extractRowsFromHttpBody(record.items);
    if (!rowsPath && Array.isArray(record.data)) return extractRowsFromHttpBody(record.data);
    return [record];
  }
  if (target === null || target === undefined) return [];
  return [{ value: target }];
}

/** Executes an HTTP operation through a data connection obeying deployment SSRF / private-network rules. */
export async function executeHttpOperation(options: {
  connection: StoredDataConnection;
  secret?: string;
  spec: DataNodeHttpSpec;
  boundParams: Record<string, unknown>;
  allowedColumns: readonly string[];
  rowLimit: number;
  rules: AddressRules;
  transport?: OutsideTransport;
  signal?: AbortSignal;
}): Promise<{ status: number; rows: Record<string, unknown>[]; columnNames: string[]; truncated: boolean; body: unknown }> {
  const { connection, secret, spec, boundParams, allowedColumns, rowLimit, rules, signal } = options;
  if (connection.kind !== "http") {
    throw new WorkspaceError("invalid_input", `Connection "${connection.name}" is not an HTTP connection.`);
  }
  const base = addressForm(connection.address, rules);
  const pathPart = String(substituteTemplate(spec.path || "/", boundParams));
  const target = new URL(pathPart.startsWith("/") ? pathPart : `/${pathPart}`, base.origin + base.pathname.replace(/\/+$/, "") + "/");
  // Prevent path tricks from escaping the configured base origin!
  if (target.origin !== base.origin) {
    throw new WorkspaceError("forbidden", "Operation path cannot redirect to a different host than the configured connection.");
  }
  if (spec.queryParams) {
    for (const [key, rawVal] of Object.entries(spec.queryParams)) {
      const resolved = substituteTemplate(rawVal, boundParams);
      if (resolved !== undefined && resolved !== null && resolved !== "") {
        target.searchParams.set(key, String(resolved));
      }
    }
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (spec.headers) {
    for (const [key, rawVal] of Object.entries(spec.headers)) {
      headers[key.toLowerCase()] = String(substituteTemplate(rawVal, boundParams) ?? "");
    }
  }
  const authKind = connection.config.authKind ?? "none";
  if (authKind === "bearer") {
    if (!secret) throw new WorkspaceError("not_configured", `Connection "${connection.name}" is missing its bearer token.`);
    headers.authorization = `Bearer ${secret}`;
  } else if (authKind === "header") {
    if (!secret) throw new WorkspaceError("not_configured", `Connection "${connection.name}" is missing its API key.`);
    headers[(connection.config.headerName ?? "x-api-key").toLowerCase()] = secret;
  } else if (authKind === "basic") {
    if (!secret) throw new WorkspaceError("not_configured", `Connection "${connection.name}" is missing its basic auth secret.`);
    headers.authorization = `Basic ${Buffer.from(`${connection.config.username ?? ""}:${secret}`).toString("base64")}`;
  }

  const bodyless = spec.method === "GET" || spec.method === "DELETE";
  let body: string | undefined;
  if (!bodyless && spec.bodyTemplate !== undefined) {
    const resolvedBody = substituteTemplate(spec.bodyTemplate, boundParams);
    body = typeof resolvedBody === "string" ? resolvedBody : JSON.stringify(resolvedBody);
    headers["content-type"] ??= "application/json";
  }

  const transport = options.transport ?? outsideSend;
  let answer;
  try {
    answer = await transport({
      method: spec.method,
      url: target.toString(),
      headers,
      ...(body !== undefined ? { body } : {}),
      timeoutMs: connection.config.timeoutMs ?? 30_000,
      rules,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throw new WorkspaceError("unavailable", `HTTP connection "${connection.name}" failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (answer.status >= 300 && answer.status < 400) {
    throw new WorkspaceError("precondition_failed", `HTTP connection "${connection.name}" returned a redirect (${answer.status}), which is not followed.`);
  }
  if (answer.status === 401 || answer.status === 403) {
    throw new WorkspaceError("not_configured", `HTTP connection "${connection.name}" rejected credentials (${answer.status}).`);
  }
  if (answer.status < 200 || answer.status >= 300) {
    throw new WorkspaceError(
      answer.status >= 500 || answer.status === 429 ? "unavailable" : "invalid_input",
      `HTTP connection "${connection.name}" returned status ${answer.status}.`,
    );
  }
  const parsed = answerBody(answer);
  const rawRows = extractRowsFromHttpBody(parsed, spec.rowsPath);
  const projected = projectRows(rawRows, allowedColumns, rowLimit);
  return { status: answer.status, ...projected, body: parsed };
}

/** Tests connectivity to a SQLite, PostgreSQL, or HTTP data connection without leaking secrets. */
export async function testDataConnection(options: {
  connection: StoredDataConnection;
  secret?: string;
  rules: AddressRules;
  workspaceDataDir?: string;
  transport?: OutsideTransport;
}): Promise<{ ok: boolean; message: string }> {
  const { connection, secret, rules, workspaceDataDir, transport } = options;
  try {
    if (connection.kind === "sqlite") {
      const dbPath = validateSqlitePath(connection.config.sqlitePath ?? "", rules, workspaceDataDir);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.prepare("SELECT 1 AS ok").get();
        return { ok: true, message: "SQLite connection succeeded." };
      } finally {
        db.close();
      }
    }
    if (connection.kind === "postgres") {
      const conn = parsePostgresConnection(connection, secret);
      await checkPostgresHost(conn.host, rules);
      const client = new pg.Client({
        host: conn.host,
        port: conn.port,
        database: conn.database,
        ...(conn.user ? { user: conn.user } : {}),
        ...(conn.password ? { password: conn.password } : {}),
        ...(conn.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
        connectionTimeoutMillis: 10_000,
        query_timeout: 10_000,
      });
      await client.connect();
      try {
        await client.query("SELECT 1");
        return { ok: true, message: "PostgreSQL connection succeeded." };
      } finally {
        await client.end().catch(() => undefined);
      }
    }
    await executeHttpOperation({
      connection,
      secret,
      spec: { method: "GET", path: "/" },
      boundParams: {},
      allowedColumns: [],
      rowLimit: 1,
      rules,
      transport,
    });
    return { ok: true, message: "HTTP connection succeeded." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
