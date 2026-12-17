import { lookup as dnsLookup } from "node:dns/promises";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { connect, isIP } from "node:net";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import pg from "pg";
import {
  DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT, isSqlService, type SqlServiceKind,
  type AllowedRunWindow, type DataNodeHttpSpec, type DataNodeQuerySpec, type DataSyncColumnSchema, type SchemaDriftDiff, type SchemaDriftTypeChange,
} from "@open-workspace/automation-contracts/data-sync";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { outboundAgentHeaders } from "@open-workspace/server-core/agents";
import { addressForm, refusedAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { answerBody, failedResponse, send as outsideSend, type OutsideTransport } from "./outside.ts";
import { placeholder, runSqlService } from "./sql-services.ts";
import type { StoredDataConnection } from "./repository.ts";

/*
 * Query & HTTP execution engine for BP52 Data Sync in Flows (section 4.1 & 4.2):
 * - Strict SQL lexer & structural parser: rejects E'...' escape strings, $$...$$/$tag$...$tag$ dollar quotes,
 *   nested block comments, [table]/`table` non-standard quoting, unbalanced parens, multi-statements,
 *   system catalogs & dangerous DB functions; strips all comments BEFORE LIMIT wrapping; extracts FULL FROM
 *   lists (including comma-joins, parenthesized joins, subqueries) and INSERT/UPDATE/DELETE/MERGE write targets;
 *   never skips schema-qualified table names against CTE names.
 * - Strict parameterized SQL compilation (:param or $1..$N -> bound parameters, NEVER string interpolation).
 * - Hardened SQLite path validator (absolute paths only, symlink realpath check, blocks WORKSPACE_DATA & URIs,
 *   optional deployment allowlist WORKSPACE_DATA_SYNC_SQLITE_DIR, requires existing regular file for read-only).
 * - PostgreSQL DNS pinning (connects directly to validated IP with TLS SNI servername, preventing DNS rebinding).
 * - HTTP via guarded `outside.ts` transport with URL-encoded path params and base-path prefix confinement.
 * - Per-connection `maxConcurrentQueries` concurrency cap and `allowedRunWindow` timezone guard.
 * - Deterministic schema inference & drift comparison.
 */

const FORBIDDEN_READ_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "ATTACH", "DETACH", "PRAGMA", "COPY",
  "GRANT", "REVOKE", "TRUNCATE", "VACUUM", "REINDEX", "REPLACE", "MERGE", "CALL", "DO", "EXEC", "EXECUTE",
  "INTO", "TABLE", "INDEXED", "TABLESAMPLE",
]);

/** Keywords rejected unconditionally (both read and write) to prevent parser-bypass syntax tricks. */
const FORBIDDEN_UNCONDITIONAL_KEYWORDS = new Set(["INDEXED", "TABLESAMPLE"]);

const FORBIDDEN_IDENT_PREFIXES = ["pg_", "sqlite_", "lo_", "dblink", "pragma_"] as const;

const FORBIDDEN_IDENT_EXACT = new Set([
  "information_schema",
  "query_to_xml",
  "query_to_xml_and_xmlschema",
  "query_to_xmlschema",
  "query_to_json",
  "table_to_xml",
  "table_to_xml_and_xmlschema",
  "table_to_xmlschema",
  "cursor_to_xml",
  "cursor_to_xmlschema",
  "database_to_xml",
  "schema_to_xml",
  "load_extension",
  "fts3_tokenizer",
  "readfile",
  "writefile",
]);

const FORBIDDEN_FUNC_ONLY = new Set([
  "edit", "fts5", "load_file", "get_lock", "release_lock", "benchmark", "sleep",
  "url", "urlcluster", "file", "filecluster", "s3", "s3cluster", "hdfs", "hdfscluster", "remote", "remotesecure",
  "mysql", "postgresql", "sqlite", "jdbc", "odbc", "input", "executable", "read_files", "http_request",
]);

const SCALAR_FROM_FUNCTIONS = new Set(["EXTRACT", "TRIM", "SUBSTRING", "OVERLAY"]);

const FROM_CLAUSE_TERMINATORS = new Set([
  "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "FETCH",
  "UNION", "INTERSECT", "EXCEPT", "WINDOW", "QUALIFY", "FOR",
  "SET", "VALUES", "RETURNING", "INTO", "WHEN",
]);

const JOIN_MODIFIERS = new Set(["INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "OUTER", "LATERAL"]);

const ALIAS_STOP_KEYWORDS = new Set([
  ...FROM_CLAUSE_TERMINATORS,
  ...JOIN_MODIFIERS,
  "JOIN", "ON", "USING", "AS", "NOT", "INDEXED", "TABLESAMPLE", "REPEATABLE",
]);

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

type SqlToken =
  | { kind: "word"; value: string; upper: string }
  | { kind: "quoted_ident"; value: string; raw: string }
  | { kind: "string"; raw: string }
  | { kind: "param"; raw: string }
  | { kind: "cast"; value: "::" }
  | { kind: "number"; raw: string }
  | { kind: "punct"; value: string };

/**
 * Strictly lexes SQL into typed tokens AND constructs a comment-stripped SQL string with zero comments.
 * Rejects escape-strings (`E'...'`), dollar-quotes (`$$...$$`, `$tag$...$tag$`), nested block comments,
 * non-standard SQLite quoting (`[...]` / `` `...` ``), unclosed literals/comments, and unbalanced parentheses.
 */
function lexSql(sql: string): { tokens: SqlToken[]; strippedSql: string } {
  const tokens: SqlToken[] = [];
  let stripped = "";
  let parenDepth = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      stripped += ch;
      i += 1;
      continue;
    }

    // Line comment `-- ...` -> strip completely so trailing `--` can NEVER comment out LIMIT wrapper!
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      stripped += " ";
      continue;
    }

    // Block comment `/* ... */` -> reject nested `/*` and unclosed `/*`, strip completely!
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          throw new WorkspaceError("invalid_input", "Nested SQL block comments are not allowed.");
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new WorkspaceError("invalid_input", "Unclosed SQL block comment.");
      }
      stripped += " ";
      continue;
    }

    // Reject non-standard SQLite identifier quoting (`[table]` and `` `table` ``)
    if (ch === "[" || ch === "]" || ch === "`") {
      throw new WorkspaceError("invalid_input", "Non-standard SQL quoting ([...] or backticks) is not allowed; use standard ANSI double quotes.");
    }

    // Standard single-quoted string literal `'...'` (ONLY `''` escapes quotes)
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new WorkspaceError("invalid_input", "Unclosed SQL string literal.");
      const raw = sql.slice(start, i);
      tokens.push({ kind: "string", raw });
      stripped += raw;
      continue;
    }

    // Standard ANSI double-quoted identifier `"..."`
    if (ch === '"') {
      const start = i;
      i += 1;
      let ident = "";
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '"';
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      if (!closed) throw new WorkspaceError("invalid_input", "Unclosed quoted SQL identifier.");
      if (!ident) throw new WorkspaceError("invalid_input", "Empty quoted SQL identifier is not allowed.");
      const raw = sql.slice(start, i);
      tokens.push({ kind: "quoted_ident", value: ident, raw });
      stripped += raw;
      continue;
    }

    // PostgreSQL type cast `::`
    if (ch === ":" && next === ":") {
      tokens.push({ kind: "cast", value: "::" });
      stripped += "::";
      i += 2;
      continue;
    }

    // Named parameter `:paramName`
    if (ch === ":" && /[A-Za-z_]/.test(next ?? "")) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      const raw = sql.slice(i, j);
      tokens.push({ kind: "param", raw });
      stripped += raw;
      i = j;
      continue;
    }

    // Dollar handling: reject dollar-quoted strings (`$$...$$`, `$tag$...$tag$`), allow `$1..$N` positional params
    if (ch === "$") {
      if (next === "$") {
        throw new WorkspaceError("invalid_input", "Dollar-quoted SQL strings ($$...$$) are not allowed.");
      }
      if (/[A-Za-z_]/.test(next ?? "")) {
        throw new WorkspaceError("invalid_input", "Dollar-quoted SQL strings ($tag$...$tag$) are not allowed.");
      }
      if (/[1-9]/.test(next ?? "")) {
        let j = i + 1;
        while (j < sql.length && /[0-9]/.test(sql[j])) j += 1;
        if (sql[j] === "$") {
          throw new WorkspaceError("invalid_input", "Dollar-quoted SQL strings are not allowed.");
        }
        const raw = sql.slice(i, j);
        tokens.push({ kind: "param", raw });
        stripped += raw;
        i = j;
        continue;
      }
      throw new WorkspaceError("invalid_input", "Unexpected '$' token in SQL query.");
    }

    // Identifiers & keywords (reject PostgreSQL escape-string prefix `E'...'` / `e'...'` and `U&'...'`)
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j += 1;
      const value = sql.slice(i, j);
      const upper = value.toUpperCase();
      if (upper === "E" && sql[j] === "'") {
        throw new WorkspaceError("invalid_input", "PostgreSQL escape string literals (E'...') are not allowed.");
      }
      if (upper === "U" && sql[j] === "&" && (sql[j + 1] === "'" || sql[j + 1] === '"')) {
        throw new WorkspaceError("invalid_input", "Unicode escape string/identifier literals (U&...) are not allowed.");
      }
      tokens.push({ kind: "word", value, upper });
      stripped += value;
      i = j;
      continue;
    }

    // Numeric literals
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[0-9._eE+-]/.test(sql[j])) {
        if ((sql[j] === "+" || sql[j] === "-") && sql[j - 1] !== "e" && sql[j - 1] !== "E") break;
        j += 1;
      }
      const raw = sql.slice(i, j);
      tokens.push({ kind: "number", raw });
      stripped += raw;
      i = j;
      continue;
    }

    // Parentheses balance tracking
    if (ch === "(") {
      parenDepth += 1;
      tokens.push({ kind: "punct", value: "(" });
      stripped += "(";
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        throw new WorkspaceError("invalid_input", "Unbalanced parentheses in SQL query.");
      }
      tokens.push({ kind: "punct", value: ")" });
      stripped += ")";
      i += 1;
      continue;
    }

    // Punctuation & operators
    tokens.push({ kind: "punct", value: ch });
    stripped += ch;
    i += 1;
  }

  if (parenDepth !== 0) {
    throw new WorkspaceError("invalid_input", "Unbalanced parentheses in SQL query.");
  }

  return { tokens, strippedSql: stripped };
}

/**
 * Masks string literals (`'...'`) and strips SQL comments using the strict lexer so callers inspecting
 * placeholders never see text inside strings or comments.
 */
export function stripSqlLiteralsAndComments(sql: string): string {
  const { tokens } = lexSql(sql);
  return tokens
    .map((tok) => {
      if (tok.kind === "string") return " ";
      if (tok.kind === "quoted_ident") return tok.raw;
      if (tok.kind === "word") return tok.value;
      if (tok.kind === "param" || tok.kind === "number") return tok.raw;
      return tok.value;
    })
    .join(" ");
}

function isIdentToken(tok: SqlToken | undefined): tok is Extract<SqlToken, { kind: "word" | "quoted_ident" }> {
  return tok !== undefined && (tok.kind === "word" || tok.kind === "quoted_ident");
}

function isPunct(tok: SqlToken | undefined, value: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.value === value;
}

function isWord(tok: SqlToken | undefined, upper: string): boolean {
  return tok !== undefined && tok.kind === "word" && tok.upper === upper;
}

function identValue(tok: Extract<SqlToken, { kind: "word" | "quoted_ident" }>): string {
  return tok.value;
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind === "punct" && tok.value === "(") depth += 1;
    else if (tok.kind === "punct" && tok.value === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new WorkspaceError("invalid_input", "Unbalanced parentheses in SQL query.");
}

interface ParsedTableRef {
  raw: string;
  table: string;
  hasSchema: boolean;
  nextIndex: number;
}

function readTableRef(tokens: readonly SqlToken[], start: number): ParsedTableRef | undefined {
  const first = tokens[start];
  if (!isIdentToken(first)) return undefined;
  const parts: string[] = [identValue(first)];
  let idx = start + 1;
  while (
    idx + 1 < tokens.length
    && isPunct(tokens[idx], ".")
    && isIdentToken(tokens[idx + 1])
  ) {
    parts.push(identValue(tokens[idx + 1] as Extract<SqlToken, { kind: "word" | "quoted_ident" }>));
    idx += 2;
  }
  return {
    raw: parts.join("."),
    table: parts[parts.length - 1]!,
    hasSchema: parts.length > 1,
    nextIndex: idx,
  };
}

/** Checks every token against dangerous system catalogs and DB functions unconditionally. */
function assertNoDangerousIdentifiers(tokens: readonly SqlToken[]): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!isIdentToken(tok)) continue;
    const lower = tok.value.toLowerCase();
    for (const prefix of FORBIDDEN_IDENT_PREFIXES) {
      if (lower.startsWith(prefix)) {
        throw new WorkspaceError("forbidden", `System catalog or database function "${tok.value}" is not permitted in data-sync queries.`);
      }
    }
    if (FORBIDDEN_IDENT_EXACT.has(lower)) {
      throw new WorkspaceError("forbidden", `System catalog or database function "${tok.value}" is not permitted in data-sync queries.`);
    }
    const next = tokens[i + 1];
    if (next?.kind === "punct" && next.value === "(" && FORBIDDEN_FUNC_ONLY.has(lower)) {
      throw new WorkspaceError("forbidden", `Database function "${tok.value}()" is not permitted in data-sync queries.`);
    }
  }
}

interface ExtractedTable {
  raw: string;
  table: string;
  hasSchema: boolean;
}

/**
 * Recursively parses CTE definitions, FROM lists (including comma-joins and parenthesized joins),
 * JOIN targets, subqueries, and DML targets (INSERT/UPDATE/DELETE/REPLACE/MERGE) from lexed tokens.
 * Schema-qualified references (e.g. `main.secret_users`, `public.orders`) NEVER match CTE names.
 */
function collectTables(
  tokens: readonly SqlToken[],
  inheritedCtes: ReadonlySet<string>,
  skipTopLevelFrom = false,
): ExtractedTable[] {
  const ctes = new Set<string>(inheritedCtes);
  const found: ExtractedTable[] = [];

  const recordRef = (ref: ParsedTableRef) => {
    // Only an UNQUALIFIED table name may match a CTE; schema-qualified names ALWAYS hit real tables!
    if (!ref.hasSchema && ctes.has(ref.table.toLowerCase())) return;
    found.push({ raw: ref.raw, table: ref.table, hasSchema: ref.hasSchema });
  };

  /** Parses a comma-separated / JOIN-connected table-factor sequence starting at `start` until clause terminator. */
  const parseTableFactorList = (start: number, end: number): number => {
    let i = start;
    while (i < end) {
      // Optional LATERAL / ONLY prefix
      while (i < end && tokens[i].kind === "word" && (tokens[i] as { upper: string }).upper === "LATERAL"
        || (i < end && tokens[i].kind === "word" && (tokens[i] as { upper: string }).upper === "ONLY")) {
        i += 1;
      }
      if (i >= end) break;
      const tok = tokens[i];

      if (tok.kind === "punct" && tok.value === "(") {
        const close = findMatchingParen(tokens, i);
        const innerStart = i + 1;
        const innerFirst = tokens[innerStart];
        if (innerFirst?.kind === "word" && (innerFirst.upper === "SELECT" || innerFirst.upper === "WITH" || innerFirst.upper === "VALUES")) {
          // Derived table subquery
          found.push(...collectTables(tokens.slice(innerStart, close), ctes));
        } else {
          // Parenthesized join expression e.g. `FROM (orders, secret_users)` or `FROM (a JOIN b ON ...)`
          parseTableFactorList(innerStart, close);
        }
        i = close + 1;
      } else if (isIdentToken(tok)) {
        const ref = readTableRef(tokens, i);
        if (!ref) break;
        i = ref.nextIndex;
        if (i < end && isPunct(tokens[i], "(")) {
          // Table-valued function call in FROM clause (e.g. `FROM func(...)`): record as table ref & scan args!
          recordRef(ref);
          const close = findMatchingParen(tokens, i);
          found.push(...collectTables(tokens.slice(i + 1, close), ctes));
          i = close + 1;
        } else {
          recordRef(ref);
        }
      } else {
        break;
      }

      // Optional table alias: `[AS] alias [(col1, col2)]`
      if (i < end && isWord(tokens[i], "AS")) {
        i += 1;
        if (i < end && isIdentToken(tokens[i])) i += 1;
      } else if (i < end) {
        const maybe = tokens[i];
        if (maybe && (maybe.kind === "quoted_ident" || (maybe.kind === "word" && !ALIAS_STOP_KEYWORDS.has(maybe.upper)))) {
          i += 1;
        }
      }
      // Optional column alias list `AS t(a, b)`
      if (i < end && isPunct(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        i = close + 1;
      }

      // Skip optional SQLite `NOT INDEXED` / `INDEXED BY <idx>` and PostgreSQL `TABLESAMPLE <fn>(...) [REPEATABLE(...)]`
      // modifiers so comma-joins immediately following them (`FROM orders NOT INDEXED, secret_users`) are ALWAYS parsed!
      while (i < end) {
        if (isWord(tokens[i], "NOT") && isWord(tokens[i + 1], "INDEXED")) {
          i += 2;
          continue;
        }
        if (isWord(tokens[i], "INDEXED")) {
          i += 1;
          if (i < end && isWord(tokens[i], "BY")) i += 1;
          if (i < end && isIdentToken(tokens[i])) i += 1;
          continue;
        }
        if (isWord(tokens[i], "TABLESAMPLE")) {
          i += 1;
          if (i < end && isIdentToken(tokens[i])) i += 1;
          if (i < end && isPunct(tokens[i], "(")) {
            const close = findMatchingParen(tokens, i);
            found.push(...collectTables(tokens.slice(i + 1, close), ctes));
            i = close + 1;
          }
          if (i < end && isWord(tokens[i], "REPEATABLE")) {
            i += 1;
            if (i < end && isPunct(tokens[i], "(")) {
              const close = findMatchingParen(tokens, i);
              found.push(...collectTables(tokens.slice(i + 1, close), ctes));
              i = close + 1;
            }
          }
          continue;
        }
        break;
      }

      // Skip ON predicates and `JOIN ... USING (cols)`; treat PostgreSQL `DELETE ... USING table` as a table list!
      let parsedUsingTableList = false;
      while (i < end && (isWord(tokens[i], "ON") || isWord(tokens[i], "USING"))) {
        const kw = (tokens[i] as { upper: string }).upper;
        i += 1;
        if (kw === "USING" && !isPunct(tokens[i], "(")) {
          parsedUsingTableList = true;
          break;
        }
        while (i < end) {
          const t = tokens[i];
          if (t.kind === "punct" && t.value === "(") {
            const close = findMatchingParen(tokens, i);
            found.push(...collectTables(tokens.slice(i + 1, close), ctes));
            i = close + 1;
            continue;
          }
          if (t.kind === "punct" && t.value === ",") break;
          if (t.kind === "word" && (t.upper === "JOIN" || JOIN_MODIFIERS.has(t.upper) || FROM_CLAUSE_TERMINATORS.has(t.upper))) break;
          i += 1;
        }
      }
      if (parsedUsingTableList) continue;

      if (i >= end) break;
      const sep = tokens[i];
      if (sep.kind === "punct" && sep.value === ",") {
        i += 1;
        continue;
      }
      if (sep.kind === "word" && (sep.upper === "JOIN" || JOIN_MODIFIERS.has(sep.upper))) {
        while (i < end && tokens[i].kind === "word" && JOIN_MODIFIERS.has((tokens[i] as { upper: string }).upper)) {
          i += 1;
        }
        if (i < end && tokens[i].kind === "word" && (tokens[i] as { upper: string }).upper === "JOIN") {
          i += 1;
          continue;
        }
      }
      break;
    }
    return i;
  };

  let i = 0;

  // 1. Parse leading `WITH [RECURSIVE] cte1 [(cols)] AS [NOT MATERIALIZED|MATERIALIZED] (...) [, cte2 ...]`
  if (tokens[0]?.kind === "word" && tokens[0].upper === "WITH") {
    i = 1;
    const isRecursive = isWord(tokens[i], "RECURSIVE");
    if (isRecursive) i += 1;
    while (i < tokens.length) {
      const cteTok = tokens[i];
      if (!isIdentToken(cteTok)) break;
      const cteName = cteTok.value.toLowerCase();
      i += 1;
      // Optional CTE column list `(col1, col2)`
      if (isPunct(tokens[i], "(")) {
        i = findMatchingParen(tokens, i) + 1;
      }
      if (!isWord(tokens[i], "AS")) break;
      i += 1;
      // Optional PostgreSQL `NOT MATERIALIZED` / `MATERIALIZED`
      if (isWord(tokens[i], "NOT")) i += 1;
      if (isWord(tokens[i], "MATERIALIZED")) i += 1;
      if (!isPunct(tokens[i], "(")) break;
      const close = findMatchingParen(tokens, i);
      const cteBody = tokens.slice(i + 1, close);
      if (isRecursive) {
        // In WITH RECURSIVE, scan the anchor branch (before top-level UNION) BEFORE exposing `cteName` so a
        // CTE can NEVER shadow a real table in its anchor term; only the recursive branch after UNION may self-reference!
        let depth = 0;
        let unionIdx = -1;
        for (let k = 0; k < cteBody.length; k += 1) {
          if (isPunct(cteBody[k], "(")) depth += 1;
          else if (isPunct(cteBody[k], ")")) depth -= 1;
          else if (depth === 0 && isWord(cteBody[k], "UNION")) { unionIdx = k; break; }
        }
        if (unionIdx >= 0) {
          found.push(...collectTables(cteBody.slice(0, unionIdx), ctes));
          ctes.add(cteName);
          found.push(...collectTables(cteBody.slice(unionIdx + 1), ctes));
        } else {
          found.push(...collectTables(cteBody, ctes));
          ctes.add(cteName);
        }
      } else {
        // Non-recursive WITH: a CTE CANNOT reference itself inside its own definition!
        // Scanning `cteBody` BEFORE `ctes.add(cteName)` ensures `WITH secret_users AS (SELECT * FROM secret_users)`
        // always detects the real table `secret_users`!
        found.push(...collectTables(cteBody, ctes));
        ctes.add(cteName);
      }
      i = close + 1;
      if (isPunct(tokens[i], ",")) {
        i += 1;
        continue;
      }
      break;
    }
  }

  // 2. Linear scan of the statement body (recursing into parenthesized subqueries/expressions)
  while (i < tokens.length) {
    const tok = tokens[i];

    // Recurse into parenthesized expressions / subqueries (handles WHERE IN (SELECT ...), EXISTS (...), scalar subqueries)
    if (tok.kind === "punct" && tok.value === "(") {
      const close = findMatchingParen(tokens, i);
      const prev = tokens[i - 1];
      const isScalarFromFn = prev?.kind === "word" && SCALAR_FROM_FUNCTIONS.has(prev.upper);
      found.push(...collectTables(tokens.slice(i + 1, close), ctes, isScalarFromFn));
      i = close + 1;
      continue;
    }

    if (tok.kind === "word") {
      // FROM clause (handles single table, comma-separated joins, JOIN chains, derived tables, parenthesized joins)
      if (tok.upper === "FROM" && !skipTopLevelFrom) {
        i = parseTableFactorList(i + 1, tokens.length);
        continue;
      }

      // Standalone JOIN (e.g. inside unusual clauses)
      if (tok.upper === "JOIN") {
        i = parseTableFactorList(i + 1, tokens.length);
        continue;
      }

      // PostgreSQL `TABLE <tableRef>` shorthand (e.g. `UNION ALL TABLE secret_users`)
      if (tok.upper === "TABLE") {
        let j = i + 1;
        if (isWord(tokens[j], "ONLY")) j += 1;
        const ref = readTableRef(tokens, j);
        if (ref) {
          recordRef(ref);
          i = ref.nextIndex;
          continue;
        }
      }

      // DML target: INSERT [OR ...] INTO <table> / REPLACE INTO <table>
      if (tok.upper === "INSERT" || tok.upper === "REPLACE") {
        let j = i + 1;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "OR") j += 2;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "INTO") j += 1;
        const ref = readTableRef(tokens, j);
        if (ref) {
          recordRef(ref);
          i = ref.nextIndex;
          continue;
        }
      }

      // DML target: UPDATE [OR ...] [ONLY] <table>
      if (tok.upper === "UPDATE") {
        let j = i + 1;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "OR") j += 2;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "ONLY") j += 1;
        const ref = readTableRef(tokens, j);
        if (ref) {
          recordRef(ref);
          i = ref.nextIndex;
          continue;
        }
      }

      // DML target: MERGE INTO [ONLY] <table>
      if (tok.upper === "MERGE") {
        let j = i + 1;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "INTO") j += 1;
        if (tokens[j]?.kind === "word" && (tokens[j] as { upper: string }).upper === "ONLY") j += 1;
        const ref = readTableRef(tokens, j);
        if (ref) {
          recordRef(ref);
          i = ref.nextIndex;
          continue;
        }
      }
    }

    i += 1;
  }

  return found;
}

/** Extracts all table identifiers referenced in a SQL statement (FROM, comma-joins, JOINs, subqueries, and DML targets). */
export function extractReferencedTables(sql: string): string[] {
  const { tokens } = lexSql(sql);
  const refs = collectTables(tokens, new Set());
  return [...new Set(refs.map((r) => r.raw))];
}

/**
 * Validates SQL template safety, single-statement rule, read-only guard, dangerous function/catalog blocklist,
 * and strict `allowedTables` enforcement.
 * Returns the **comment-stripped** single SQL statement (without trailing semicolon) so wrapping with `LIMIT`
 * can never be commented out by trailing `--` or `/*`.
 */
export function validateSqlQuery(
  queryTemplate: string,
  options: { readOnly: boolean; allowedTables?: readonly string[] },
): string {
  const trimmed = queryTemplate.trim();
  if (!trimmed) throw new WorkspaceError("invalid_input", "SQL query cannot be empty.");

  const { tokens, strippedSql } = lexSql(trimmed);
  if (tokens.length === 0) {
    throw new WorkspaceError("invalid_input", "SQL query cannot be empty.");
  }

  // Single-statement enforcement: allow at most ONE semicolon, and ONLY as the final token!
  let effectiveTokens = tokens;
  const last = tokens[tokens.length - 1];
  if (last.kind === "punct" && last.value === ";") {
    effectiveTokens = tokens.slice(0, -1);
  }
  if (effectiveTokens.length === 0) {
    throw new WorkspaceError("invalid_input", "SQL query cannot be empty.");
  }
  if (effectiveTokens.some((tok) => tok.kind === "punct" && tok.value === ";")) {
    throw new WorkspaceError("invalid_input", "Multiple SQL statements are not allowed.");
  }

  // Unconditionally block system catalogs, dangerous DB functions, and parser-bypass SQL clauses!
  assertNoDangerousIdentifiers(effectiveTokens);
  for (const tok of effectiveTokens) {
    if (tok.kind === "word" && FORBIDDEN_UNCONDITIONAL_KEYWORDS.has(tok.upper)) {
      throw new WorkspaceError("forbidden", `SQL keyword "${tok.upper}" is not permitted in data-sync queries.`);
    }
  }

  if (options.readOnly) {
    const first = effectiveTokens[0];
    if (first.kind !== "word" || (first.upper !== "SELECT" && first.upper !== "WITH")) {
      throw new WorkspaceError("forbidden", "Only read-only SELECT queries are permitted here.");
    }
    for (const tok of effectiveTokens) {
      if (tok.kind === "word" && FORBIDDEN_READ_KEYWORDS.has(tok.upper)) {
        throw new WorkspaceError("forbidden", `SQL keyword "${tok.upper}" is not permitted in a read-only query.`);
      }
    }
  }

  if (options.allowedTables && options.allowedTables.length > 0) {
    const allowedExact = new Set(options.allowedTables.map((t) => t.trim().toLowerCase()).filter(Boolean));
    const referenced = collectTables(effectiveTokens, new Set());
    for (const ref of referenced) {
      const lowerRaw = ref.raw.toLowerCase();
      // Schema-qualified tables (e.g., `main.secret_users`, `public.orders`) MUST match an explicit schema-qualified
      // allowlist entry so a cross-schema reference can never slip past an unqualified allowlist entry!
      const permitted = ref.hasSchema ? allowedExact.has(lowerRaw) : allowedExact.has(ref.table.toLowerCase());
      if (!permitted) {
        throw new WorkspaceError("forbidden", `Table "${ref.raw}" is not in this node's allowedTables list.`);
      }
    }
  }

  // Strip optional trailing semicolon from the comment-stripped SQL so LIMIT wrapping is 100% comment-free!
  const cleanStripped = strippedSql.trim().replace(/;\s*$/, "").trim();
  return cleanStripped;
}

/**
 * Compiles a parameterized SQL query template with `:paramName` or `$1..$N` placeholders into dialect SQL
 * (`?` for sqlite, `$1..$N` for postgres) and an ordered array of bound parameter values.
 * Never interpolates parameter values into SQL text.
 */
export function compileParameterizedSql(
  queryTemplate: string,
  dialect: "sqlite" | "postgres" | "mysql" | SqlServiceKind,
  boundParams: Record<string, unknown>,
  parameterOrder?: readonly string[],
): { sql: string; values: unknown[] } {
  // Always lex first so escape strings, dollar quotes, nested comments, and invalid quoting are rejected even on direct calls.
  const { strippedSql } = lexSql(queryTemplate);
  const values: unknown[] = [];
  let sql = "";
  let i = 0;
  function bind(value: unknown) {
    values.push(value ?? null);
    if (dialect === "postgres") return "$" + values.length;
    if (isSqlService(dialect)) return placeholder(dialect, values.length, value);
    return "?";
  }

  while (i < strippedSql.length) {
    const ch = strippedSql[i];
    const next = strippedSql[i + 1];
    // Preserve single-quoted string literals verbatim.
    if (ch === "'") {
      sql += "'";
      i += 1;
      while (i < strippedSql.length) {
        if (strippedSql[i] === "'" && strippedSql[i + 1] === "'") { sql += "''"; i += 2; continue; }
        sql += strippedSql[i];
        if (strippedSql[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    // Preserve double-quoted identifiers verbatim.
    if (ch === '"') {
      sql += '"';
      i += 1;
      while (i < strippedSql.length) {
        if (strippedSql[i] === '"' && strippedSql[i + 1] === '"') { sql += '""'; i += 2; continue; }
        sql += strippedSql[i];
        if (strippedSql[i] === '"') { i += 1; break; }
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
      while (j < strippedSql.length && /[A-Za-z0-9_]/.test(strippedSql[j])) j += 1;
      const name = strippedSql.slice(i + 1, j);
      if (!Object.hasOwn(boundParams, name)) {
        throw new WorkspaceError("invalid_input", `Missing value for query parameter ":${name}".`);
      }
      sql += bind(boundParams[name]);
      i = j;
      continue;
    }
    // Positional parameter `$1`, `$2`, ...
    if (ch === "$" && /[1-9]/.test(next ?? "")) {
      let j = i + 1;
      while (j < strippedSql.length && /[0-9]/.test(strippedSql[j])) j += 1;
      const pos = Number(strippedSql.slice(i + 1, j));
      const name = parameterOrder?.[pos - 1];
      if (!name || !Object.hasOwn(boundParams, name)) {
        throw new WorkspaceError("invalid_input", `Missing value for positional parameter $${pos}${name ? ` (${name})` : ""}.`);
      }
      sql += bind(boundParams[name]);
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
  const { tokens } = lexSql(queryTemplate);
  const names = new Set<string>();
  for (const tok of tokens) {
    if (tok.kind === "param" && tok.raw.startsWith(":")) {
      names.add(tok.raw.slice(1));
    }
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

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function canonicalDir(dirPath: string): string {
  const resolved = resolvePath(dirPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function canonicalizeTargetFile(targetPath: string, requireExists: boolean): string {
  try {
    const real = realpathSync(targetPath);
    const info = statSync(real);
    if (!info.isFile()) {
      throw new WorkspaceError("invalid_input", "SQLite database path must point to a regular file.");
    }
    return real;
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Reject pre-existing dangling symlinks (e.g. symlink pointing to a non-existent file inside WORKSPACE_DATA!)
      try {
        if (lstatSync(targetPath).isSymbolicLink()) {
          throw new WorkspaceError("forbidden", "SQLite database path cannot be a dangling symbolic link.");
        }
      } catch (lstatError) {
        if (lstatError instanceof WorkspaceError) throw lstatError;
      }
      if (requireExists) {
        throw new WorkspaceError("not_found", "SQLite database file does not exist.");
      }
      // For read_write creation, resolve the parent directory via realpathSync so symlinked parents are caught!
      const parent = dirname(targetPath);
      let realParent: string;
      try {
        realParent = realpathSync(parent);
      } catch {
        throw new WorkspaceError("invalid_input", "Parent directory of the SQLite database path does not exist.");
      }
      return join(realParent, targetPath.slice(parent.length).replace(/^[/\\]+/, ""));
    }
    throw new WorkspaceError("forbidden", "SQLite database path could not be accessed.");
  }
}

export interface SqlitePathOptions {
  workspaceDataDir?: string;
  allowedSqliteDirs?: readonly string[];
  requireExists?: boolean;
}

/**
 * Validates a SQLite file path strictly:
 * - Requires private network / testing loopback rules
 * - Requires an absolute path (rejecting relative paths, `..`, `\0`, `:memory:`, and SQLite URI `file:...` / `?`)
 * - Resolves symlinks via `realpathSync` on BOTH the target file/parent and `workspaceDataDir`
 * - ALWAYS blocks `workspaceDataDir` (even through symlinks)
 * - Enforces deployment allowlist `allowedSqliteDirs` (`WORKSPACE_DATA_SYNC_SQLITE_DIR`) when configured
 * - Requires an existing regular file when `requireExists` is true (default for read-only & connection test)
 */
export function validateSqlitePath(
  rawPath: string,
  rules: AddressRules,
  optionsOrDataDir?: string | SqlitePathOptions,
): string {
  const opts: SqlitePathOptions = typeof optionsOrDataDir === "string"
    ? { workspaceDataDir: optionsOrDataDir }
    : (optionsOrDataDir ?? {});
  if (!rules.privateNetworks && !rules.loopback) {
    throw new WorkspaceError("forbidden", "Local SQLite database connections are disabled unless private network access is permitted by deployment configuration.");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new WorkspaceError("invalid_input", "SQLite database path must be an absolute file path.");
  }
  if (/^file:/i.test(trimmed) || trimmed.includes("?") || trimmed === ":memory:") {
    throw new WorkspaceError("invalid_input", "SQLite URI filenames (file:...) and :memory: databases are not permitted.");
  }
  if (!isAbsolute(trimmed)) {
    throw new WorkspaceError("invalid_input", "SQLite database path must be an absolute file path.");
  }
  const segments = trimmed.split(/[/\\]+/);
  if (segments.includes("..")) {
    throw new WorkspaceError("invalid_input", "SQLite database path cannot contain '..' segments.");
  }

  const resolvedLexical = resolvePath(trimmed);
  const canonicalTarget = canonicalizeTargetFile(resolvedLexical, Boolean(opts.requireExists));

  if (opts.workspaceDataDir) {
    const lexicalDataDir = resolvePath(opts.workspaceDataDir);
    const canonicalDataDir = canonicalDir(opts.workspaceDataDir);
    if (
      isPathInsideDir(resolvedLexical, lexicalDataDir)
      || isPathInsideDir(resolvedLexical, canonicalDataDir)
      || isPathInsideDir(canonicalTarget, lexicalDataDir)
      || isPathInsideDir(canonicalTarget, canonicalDataDir)
    ) {
      throw new WorkspaceError("forbidden", "A data connection cannot open the workspace's own internal database directory.");
    }
  }

  if (opts.allowedSqliteDirs && opts.allowedSqliteDirs.length > 0) {
    const permitted = opts.allowedSqliteDirs.some((dir) => isPathInsideDir(canonicalTarget, canonicalDir(dir)));
    if (!permitted) {
      throw new WorkspaceError("forbidden", "SQLite database path is outside the directories allowed by deployment configuration (WORKSPACE_DATA_SYNC_SQLITE_DIR).");
    }
  }

  return canonicalTarget;
}

export interface PinnedPostgresHost {
  ip: string;
  family: 4 | 6;
  hostname: string;
}

/**
 * Validates a PostgreSQL host against deployment SSRF / private-network rules and returns a pinned IP address
 * so `pg.Client` connects directly to the checked IP without a second DNS lookup (preventing DNS rebinding).
 */
export async function checkPostgresHost(host: string, rules: AddressRules, engine = "PostgreSQL"): Promise<PinnedPostgresHost> {
  const cleanHost = host.trim().replace(/^\[(.*)\]$/, "$1");
  if (!cleanHost) throw new WorkspaceError("invalid_input", "PostgreSQL connection requires a host.");
  const ipFamily = isIP(cleanHost);
  if (ipFamily) {
    const refused = refusedAddress(cleanHost, rules);
    if (refused) throw new WorkspaceError("forbidden", `${engine} host "${cleanHost}" was refused by deployment address rules: ${refused}`);
    return { ip: cleanHost, family: ipFamily as 4 | 6, hostname: cleanHost };
  }
  const resolved = await dnsLookup(cleanHost, { all: true, verbatim: true }).catch(() => {
    throw new WorkspaceError("forbidden", `${engine} host "${cleanHost}" could not be resolved.`);
  });
  if (!resolved.length) {
    throw new WorkspaceError("forbidden", `${engine} host "${cleanHost}" could not be resolved.`);
  }
  for (const entry of resolved) {
    const refused = refusedAddress(entry.address, rules);
    if (refused) throw new WorkspaceError("forbidden", `${engine} host "${cleanHost}" was refused by deployment address rules: ${refused}`);
  }
  const first = resolved[0]!;
  return { ip: first.address, family: (first.family === 6 ? 6 : 4), hostname: cleanHost };
}

/** Safely parses a postgres(ql):// URL without ever echoing raw credentials in error messages. */
export function parsePostgresUrlSafe(rawUrl: string): {
  host: string;
  port: number;
  database: string;
  user?: string;
  password?: string;
} {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new WorkspaceError("invalid_input", "Invalid PostgreSQL connection URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new WorkspaceError("invalid_input", "PostgreSQL connection URL must use postgres:// or postgresql://.");
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").trim();
  if (!host) {
    throw new WorkspaceError("invalid_input", "PostgreSQL connection URL is missing a hostname.");
  }
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new WorkspaceError("invalid_input", "PostgreSQL connection URL has an invalid port.");
  }
  return {
    host,
    port,
    database: decodeURIComponent(url.pathname.replace(/^\//, "")) || "postgres",
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
  };
}

/** Parses PostgreSQL connection info from config + optional sealed secret (connection string or password). */
export function parsePostgresConnection(
  connection: StoredDataConnection,
  secret: string | undefined,
): { host: string; port: number; database: string; user?: string; password?: string; ssl?: boolean } {
  if (secret && /^postgres(?:ql)?:\/\//i.test(secret.trim())) {
    const parsed = parsePostgresUrlSafe(secret.trim());
    return {
      host: parsed.host,
      port: parsed.port,
      database: parsed.database || connection.config.database || "postgres",
      ...(parsed.user ? { user: parsed.user } : connection.config.user ? { user: connection.config.user } : {}),
      ...(parsed.password ? { password: parsed.password } : {}),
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

interface MysqlSession {
  on(event: "error", listener: () => void): unknown;
  connect(): Promise<void>;
  end(): Promise<void>;
}

/** After the handshake the driver owns TLS. Destroying the underlying socket before QUIT drains
 * can cause a late shutdown error on Windows, even after a successful query. */
export async function withMysqlSession<C extends MysqlSession, T>(
  stream: { destroyed: boolean; destroy(): unknown },
  open: () => C,
  query: (client: C) => Promise<T>,
): Promise<T> {
  let client: C;
  try {
    client = open();
    client.on("error", () => stream.destroy());
    await client.connect();
  } catch (error) {
    stream.destroy();
    throw error;
  }
  try {
    return await query(client);
  } finally {
    if (!stream.destroyed) await client.end();
  }
}

/** Executes a database query with the connection's network and query restrictions. */
export async function executeDatabaseQuery(options: {
  connection: StoredDataConnection;
  secret?: string;
  spec: DataNodeQuerySpec;
  transport?: OutsideTransport;
  boundParams: Record<string, unknown>;
  readOnly: boolean;
  allowedTables: readonly string[];
  allowedColumns: readonly string[];
  rowLimit: number;
  rules: AddressRules;
  workspaceDataDir?: string;
  allowedSqliteDirs?: readonly string[];
  /** When true (non-admin published node calls), sanitizes raw SQLite/PG driver errors so SQL/table names never leak. */
  sanitizeErrors?: boolean;
  /** Optional artificial delay hook used by unit/API tests to verify concurrency caps deterministically. */
  beforeQuery?: () => Promise<void>;
}): Promise<{ rows: Record<string, unknown>[]; columnNames: string[]; truncated: boolean }> {
  const {
    connection, secret, spec, boundParams, readOnly, allowedTables, allowedColumns, rowLimit,
    rules, workspaceDataDir, allowedSqliteDirs, sanitizeErrors,
  } = options;
  const cleanQuery = validateSqlQuery(spec.queryTemplate, { readOnly, allowedTables });
  const cap = Math.max(1, Math.min(rowLimit || DEFAULT_ROW_LIMIT, MAX_ROW_LIMIT));
  const dialect = connection.kind;
  if (dialect === "http") throw new WorkspaceError("invalid_input", "HTTP connections do not support SQL.");
  if (!readOnly && (connection.accessMode === "read_only" || isSqlService(dialect))) {
    throw new WorkspaceError("forbidden", "This connection is read-only.");
  }
  // Wrap comment-stripped read queries so row limit (+1 to detect truncation) is enforced inside the database engine.
  const wrappedTemplate = dialect === "oracle" ? `SELECT * FROM (${cleanQuery}) ow_sub WHERE ROWNUM <= ${cap + 1}`
    : readOnly ? `SELECT * FROM (${cleanQuery}) AS _ow_sub LIMIT ${cap + 1}` : cleanQuery;
  const { sql, values } = compileParameterizedSql(wrappedTemplate, dialect, boundParams, spec.parameterOrder);

  if (options.beforeQuery) await options.beforeQuery();

  if (isSqlService(dialect)) {
    const result = await runSqlService({
      kind: dialect, address: connection.address, config: connection.config, secret, sql, values, rules, transport: options.transport,
    });
    const projected = projectRows(result.rows, allowedColumns, cap);
    return { ...projected, truncated: projected.truncated || result.more };
  }
  if (dialect === "mysql") {
    const { host, user, database, port = 3306, timeoutMs = 30_000 } = connection.config;
    if (!host || !user || !database || !secret) throw new WorkspaceError("invalid_input", "Incomplete MySQL connection.");
    const pinned = await checkPostgresHost(host, rules, "MySQL");
    const mysql = await import("mysql2");
    const stream = connect({ host: pinned.ip, port });
    const timer = setTimeout(() => stream.destroy(), timeoutMs).unref();
    stream.once("close", () => clearTimeout(timer));
    try {
      return await withMysqlSession(stream, () => mysql.createConnection({
        host, user, database, port, stream, password: secret, connectTimeout: Math.min(timeoutMs, 15_000),
        ssl: { rejectUnauthorized: true, verifyIdentity: true }, flags: ["-LOCAL_FILES"],
        dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      }).promise(), async client => {
        if (readOnly) await client.query("START TRANSACTION READ ONLY");
        const [result] = await client.execute(sql, values as (string | number | boolean | null)[]);
        if (Array.isArray(result)) return projectRows(result as Record<string, unknown>[], allowedColumns, cap);
        return projectRows([{ rowCount: result.affectedRows }], [], cap);
      });
    } catch {
      throw new WorkspaceError("unavailable", "Could not run the MySQL query. Check the server, TLS, credentials and statement.");
    }
  }

  const wrapDriverError = (error: unknown): never => {
    if (error instanceof WorkspaceError) throw error;
    if (sanitizeErrors) {
      throw new WorkspaceError("unavailable", "The data source query failed to execute. Contact your administrator.");
    }
    throw error;
  };

  if (connection.kind === "sqlite") {
    const dbPath = validateSqlitePath(connection.config.sqlitePath ?? "", rules, {
      workspaceDataDir,
      allowedSqliteDirs,
      requireExists: readOnly,
    });
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly });
    } catch (error) {
      wrapDriverError(error);
    }
    try {
      const stmt = db!.prepare(sql);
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
    } catch (error) {
      wrapDriverError(error);
    } finally {
      db!.close();
    }
  }

  if (connection.kind === "postgres") {
    const conn = parsePostgresConnection(connection, secret);
    const pinned = await checkPostgresHost(conn.host, rules);
    const timeoutMs = connection.config.timeoutMs ?? 30_000;
    const client = new pg.Client({
      // Pin directly to the checked IP address so DNS rebinding cannot redirect to an internal address!
      host: pinned.ip,
      port: conn.port,
      database: conn.database,
      ...(conn.user ? { user: conn.user } : {}),
      ...(conn.password ? { password: conn.password } : {}),
      ...(conn.ssl ? {
        ssl: {
          rejectUnauthorized: true,
          ...(isIP(conn.host) ? {} : { servername: conn.host }),
        },
      } : {}),
      connectionTimeoutMillis: Math.min(timeoutMs, 15_000),
      query_timeout: timeoutMs,
    });
    try {
      await client.connect();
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
    } catch (error) {
      wrapDriverError(error);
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

/**
 * Safely builds a target HTTP URL confined strictly under `base.origin` and `base.pathname`:
 * - URL-encodes every interpolated `{{paramName}}` segment with `encodeURIComponent`
 * - Rejects `.` / `..` / `/` / `\` traversal attempts inside interpolated path parameters
 * - Rejects raw `?` or `#` injection in path templates (query params must use `spec.queryParams`)
 * - Preserves `base.pathname` prefix so `path` can never escape `/api/v1` to `/` or another host
 */
export function buildSafeHttpTargetUrl(
  base: URL,
  rawPathTemplate: string,
  boundParams: Record<string, unknown>,
  queryParams?: Record<string, string>,
): URL {
  const pathTemplate = rawPathTemplate || "/";
  if (pathTemplate.includes("?") || pathTemplate.includes("#")) {
    throw new WorkspaceError("invalid_input", "HTTP operation path must not contain '?' or '#'; pass query parameters via queryParams.");
  }
  if (pathTemplate.includes("\\")) {
    throw new WorkspaceError("invalid_input", "HTTP operation path must not contain backslashes.");
  }

  const interpolated = pathTemplate.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_match, name: string) => {
    const val = Object.hasOwn(boundParams, name) && boundParams[name] !== undefined && boundParams[name] !== null
      ? String(boundParams[name])
      : "";
    if (val === "." || val === ".." || val.includes("/") || val.includes("\\")) {
      throw new WorkspaceError("invalid_input", `Parameter "${name}" contains disallowed path traversal characters.`);
    }
    return encodeURIComponent(val);
  });

  if (interpolated.split("/").some((segment) => segment === ".." || segment.toLowerCase() === "%2e%2e")) {
    throw new WorkspaceError("forbidden", "Operation path cannot contain '..' traversal segments.");
  }

  const basePath = base.pathname.replace(/\/+$/, "");
  const relativePath = interpolated.startsWith("/") ? interpolated : `/${interpolated}`;
  const combinedPath = basePath ? `${basePath}${relativePath === "/" ? "" : relativePath}` : relativePath;
  const target = new URL(combinedPath || "/", base.origin);

  if (target.origin !== base.origin) {
    throw new WorkspaceError("forbidden", "Operation path cannot redirect to a different host than the configured connection.");
  }
  if (basePath && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
    throw new WorkspaceError("forbidden", "Operation path cannot escape the base path of the configured connection.");
  }

  if (queryParams) {
    for (const [key, rawVal] of Object.entries(queryParams)) {
      const resolved = substituteTemplate(rawVal, boundParams);
      if (resolved !== undefined && resolved !== null && resolved !== "") {
        target.searchParams.set(key, String(resolved));
      }
    }
  }
  return target;
}

/** Extracts an array of row objects from a JSON response using optional dot-path `rowsPath`. */
function extractRowsFromHttpBody(body: unknown, rowsPath?: string): Record<string, unknown>[] {
  let target: unknown = body;
  if (rowsPath?.trim()) {
    for (const segment of rowsPath.trim().split(".")) {
      if (target && typeof target === "object" && !Array.isArray(target)) {
        target = Object.hasOwn(target, segment) ? (target as Record<string, unknown>)[segment] : undefined;
      } else {
        target = undefined;
        break;
      }
    }
  }
  if (rowsPath?.trim() && target == null) throw new WorkspaceError("unavailable", "The data service did not return the configured rows.");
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

/** An upstream page cannot stand in for a complete query when computing totals. */
function incompletePage(body: unknown, rowsPath: string | undefined, received: number) {
  let current = body;
  let partial = false;
  for (const segment of [...(rowsPath?.split(".") ?? []), ""]) {
    if (!current || typeof current !== "object" || Array.isArray(current)) break;
    const result = current as Record<string, unknown>;
    if (failedResponse(result)) throw new WorkspaceError("unavailable", "The data service reported an error.");
    for (const page of [result, result.pagination, result.pageInfo, result.page_info, result.meta]) {
      if (!page || typeof page !== "object" || Array.isArray(page)) continue;
      const info = page as Record<string, unknown>;
      if (info.truncated === true || info.hasMore === true || info.has_more === true || info.hasNextPage === true || info.has_next_page === true
        || info.nextCursor || info.next_cursor || info.nextPageToken || info.next_page_token || info.next || info.next_page
        || Number(info.total ?? info.total_count ?? info.totalCount) > received) partial = true;
    }
    current = result[segment];
  }
  return partial;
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
  context?: ExecutionContext;
}): Promise<{ status: number; rows: Record<string, unknown>[]; columnNames: string[]; truncated: boolean; body: unknown }> {
  const { connection, secret, spec, boundParams, allowedColumns, rowLimit, rules, signal, context } = options;
  if (connection.kind !== "http") {
    throw new WorkspaceError("invalid_input", `Connection "${connection.name}" is not an HTTP connection.`);
  }
  const base = addressForm(connection.address, rules);
  const target = buildSafeHttpTargetUrl(base, spec.path || "/", boundParams, spec.queryParams);

  const headers: Record<string, string> = { accept: "application/json" };
  if (spec.headers) {
    for (const [key, rawVal] of Object.entries(spec.headers)) {
      headers[key.toLowerCase()] = String(substituteTemplate(rawVal, boundParams) ?? "");
    }
  }
  if (context) {
    for (const [key, value] of Object.entries(outboundAgentHeaders(context))) {
      headers[key] = value;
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
  const contentType = String(answer.headers["content-type"] ?? "");
  if (/html/i.test(contentType) || /^\s*<(?:!doctype\s+html|html|form|body)\b/i.test(answer.text)) {
    throw new WorkspaceError("unavailable", "The data service returned a web page.");
  }
  let parsed: unknown;
  try {
    parsed = /json/i.test(contentType) || /^\s*[[{]/.test(answer.text) ? JSON.parse(answer.text) : answerBody(answer);
  } catch {
    throw new WorkspaceError("unavailable", "The data service returned invalid JSON.");
  }
  if (answer.truncated || failedResponse(parsed) || (parsed == null && spec.method === "GET")) {
    throw new WorkspaceError("unavailable", "The data service returned an error or an incomplete response.");
  }
  const rawRows = extractRowsFromHttpBody(parsed, spec.rowsPath);
  const projected = projectRows(rawRows, allowedColumns, rowLimit);
  const partial = incompletePage(parsed, spec.rowsPath, rawRows.length);
  return { status: answer.status, ...projected, truncated: partial || projected.truncated, body: parsed };
}

/** Oracle releases before 23 require a FROM clause even for constants. */
export function sqlProbe(kind: StoredDataConnection["kind"]) {
  return kind === "oracle" ? "SELECT 1 AS probe FROM dual" : "SELECT 1 AS probe";
}

export function probeSucceeded(rows: Record<string, unknown>[]) {
  return rows.length === 1 && String(Object.values(rows[0])[0]) === "1";
}

/** Tests connectivity to a configured data connection without returning query results. */
export async function testDataConnection(options: {
  connection: StoredDataConnection;
  secret?: string;
  rules: AddressRules;
  workspaceDataDir?: string;
  allowedSqliteDirs?: readonly string[];
  transport?: OutsideTransport;
  context?: ExecutionContext;
}): Promise<{ ok: boolean; message: string }> {
  const { connection, secret, rules, workspaceDataDir, allowedSqliteDirs, transport, context } = options;
  try {
    if (connection.kind === "sqlite") {
      const dbPath = validateSqlitePath(connection.config.sqlitePath ?? "", rules, {
        workspaceDataDir,
        allowedSqliteDirs,
        requireExists: true,
      });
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
      const pinned = await checkPostgresHost(conn.host, rules);
      const client = new pg.Client({
        host: pinned.ip,
        port: conn.port,
        database: conn.database,
        ...(conn.user ? { user: conn.user } : {}),
        ...(conn.password ? { password: conn.password } : {}),
        ...(conn.ssl ? {
          ssl: {
            rejectUnauthorized: true,
            ...(isIP(conn.host) ? {} : { servername: conn.host }),
          },
        } : {}),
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
    if (isSqlService(connection.kind) || connection.kind === "mysql") {
      const queryTemplate = sqlProbe(connection.kind);
      const result = await executeDatabaseQuery({
        connection, secret, rules, transport, readOnly: true, spec: { queryTemplate }, boundParams: {},
        allowedColumns: [], allowedTables: [], rowLimit: 1,
      });
      if (!probeSucceeded(result.rows)) {
        throw new WorkspaceError("unavailable", "The SQL connection check did not return the expected result.");
      }
      return { ok: true, message: "Database connection succeeded." };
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
      context,
    });
    return { ok: true, message: "HTTP connection succeeded." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
