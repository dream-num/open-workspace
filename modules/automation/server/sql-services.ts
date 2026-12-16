import type { DataConnectionConfig, SqlServiceKind } from "@open-workspace/automation-contracts/data-sync";
import { WorkspaceError } from "@open-workspace/core/errors";
import { checkAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { send, type OutsideTransport } from "./outside.ts";

/** Only the configured service may receive its key. No redirects, external chunks or provider-supplied URLs. */
export async function sqlEndpoint(kind: SqlServiceKind, address: string, rules: AddressRules) {
  const checked = new URL(await checkAddress(address, rules));
  if (checked.protocol !== "https:" || checked.username || checked.password || checked.search || checked.hash) {
    throw new WorkspaceError("invalid_input", "Enter the HTTPS service URL without credentials, query parameters or a fragment.");
  }
  if (kind === "oracle") {
    if (!checked.pathname.endsWith("/_/sql")) throw new WorkspaceError("invalid_input", "Enter the ORDS REST-enabled SQL endpoint ending in /_/sql.");
  } else if (checked.pathname !== "/") {
    throw new WorkspaceError("invalid_input", "Enter the root HTTPS service URL.");
  }
  return checked;
}

export function placeholder(kind: SqlServiceKind, index: number, value: unknown) {
  if (kind === "snowflake") return "?";
  if (kind !== "clickhouse") return ":p" + index;
  const type = value == null ? "Nullable(String)" : typeof value === "boolean" ? "Bool"
    : typeof value !== "number" ? "String" : Number.isSafeInteger(value) ? "Int64" : "Float64";
  return "{p" + index + ":" + type + "}";
}

function fail(): never {
  throw new WorkspaceError("unavailable", "The SQL service did not return a complete result. Check the endpoint, account and query.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
}

function rowsOf(data: unknown, columns?: unknown, more = false) {
  if (!Array.isArray(data)) return fail();
  if (columns === undefined) return { rows: data.map(record), more };
  if (!Array.isArray(columns)) return fail();
  const names = columns.map(column => {
    const name = record(column).name;
    return typeof name === "string" && name ? name : fail();
  });
  if (new Set(names).size !== names.length) return fail();
  const rows = data.map(row => {
    if (!Array.isArray(row) || row.length !== names.length) return fail();
    return Object.fromEntries(names.map((name, index) => [name, row[index]]));
  });
  return { rows, more };
}

export async function runSqlService(options: {
  kind: SqlServiceKind;
  address: string;
  config: DataConnectionConfig;
  secret?: string;
  sql: string;
  values: unknown[];
  rules: AddressRules;
  transport?: OutsideTransport;
}) {
  const { kind, config, secret, sql, values, rules } = options;
  const url = await sqlEndpoint(kind, options.address, rules);
  const timeoutMs = config.timeoutMs ?? 30_000;
  if ((!secret && kind !== "clickhouse") || values.some(value => value !== null && !["string", "boolean", "number"].includes(typeof value))) {
    throw new WorkspaceError("invalid_input", "SQL services require a credential and scalar query parameters.");
  }
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  const basic = kind === "oracle" || kind === "clickhouse";
  if (basic && !config.user) throw new WorkspaceError("invalid_input", "A database user is required.");
  headers.authorization = basic ? "Basic " + Buffer.from(config.user + ":" + (secret ?? "")).toString("base64") : "Bearer " + secret;
  let body: string;
  if (kind === "oracle") {
    body = JSON.stringify({
      statementText: sql,
      binds: values.map((value, index) => ({
        name: "p" + (index + 1), data_type: typeof value === "number" ? "NUMBER" : "VARCHAR2",
        value: typeof value === "boolean" ? String(value) : value,
      })),
    });
  } else if (kind === "clickhouse") {
    headers["content-type"] = "text/plain; charset=utf-8";
    if (config.database) headers["x-clickhouse-database"] = config.database;
    url.searchParams.set("readonly", "1");
    url.searchParams.set("wait_end_of_query", "1");
    values.forEach((value, index) => url.searchParams.set("param_p" + (index + 1),
      value === null ? "\\N" : String(value).replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll("\n", "\\n")));
    body = sql + " FORMAT JSON";
  } else if (kind === "databricks") {
    url.pathname = "/api/2.0/sql/statements";
    body = JSON.stringify({
      warehouse_id: config.warehouse, catalog: config.database, schema: config.schema, statement: sql,
      wait_timeout: Math.max(5, Math.min(50, Math.floor(timeoutMs / 1000) - 1)) + "s",
      on_wait_timeout: "CANCEL", disposition: "INLINE", format: "JSON_ARRAY",
      parameters: values.map((value, index) => ({
        name: "p" + (index + 1), value: value === null ? null : String(value),
        type: typeof value === "number" ? Number.isSafeInteger(value) ? "BIGINT" : "DOUBLE" : typeof value === "boolean" ? "BOOLEAN" : "STRING",
      })),
    });
  } else {
    url.pathname = "/api/v2/statements";
    body = JSON.stringify({
      statement: sql, warehouse: config.warehouse, database: config.database, schema: config.schema,
      timeout: Math.max(1, Math.floor(timeoutMs / 1000) - 1),
      bindings: Object.fromEntries(values.map((value, index) => [String(index + 1), {
        type: typeof value === "number" ? Number.isSafeInteger(value) ? "FIXED" : "REAL" : typeof value === "boolean" ? "BOOLEAN" : "TEXT",
        value: value === null ? null : String(value),
      }])),
    });
  }

  try {
    const answer = await (options.transport ?? send)({ method: "POST", url: url.href, headers, body, rules, timeoutMs });
    if (answer.status !== 200 || answer.truncated) return fail();
    const result = record(JSON.parse(answer.text));
    if (kind === "oracle") {
      if (!Array.isArray(result.items) || result.items.length !== 1) return fail();
      const item = record(result.items[0]);
      if (item.errorCode || item.errorDetails) return fail();
      const set = record(item.resultSet);
      return rowsOf(set.items, undefined, Boolean(set.hasMore));
    }
    if (kind === "clickhouse") return result.exception ? fail() : rowsOf(result.data);
    if (kind === "databricks") {
      if (record(result.status).state !== "SUCCEEDED") return fail();
      const manifest = record(result.manifest);
      const chunk = record(result.result);
      return rowsOf(chunk.data_array ?? (manifest.total_row_count === 0 ? [] : undefined),
        record(manifest.schema).columns, Boolean(manifest.truncated || chunk.next_chunk_index));
    }
    const meta = record(result.resultSetMetaData);
    if (result.code && result.code !== "090001") return fail();
    return rowsOf(result.data, meta.rowType, Array.isArray(meta.partitionInfo) && meta.partitionInfo.length > 1);
  } catch {
    // Providers often echo SQL, bound parameters or authentication errors.
    return fail();
  }
}
