import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { sqlServiceKinds, type SqlServiceKind } from "@open-workspace/automation-contracts/data-sync";
import { compileParameterizedSql, executeDatabaseQuery, testDataConnection, withMysqlSession } from "./data-sync-exec.ts";
import type { OutsideRequest, OutsideTransport } from "./outside.ts";
import type { StoredDataConnection } from "./repository.ts";
import { sqlEndpoint } from "./sql-services.ts";

const rules = { privateNetworks: true, loopback: true };
const secret = "test-credential";
const value = "O'Brien";
const fields = [{ name: "probe" }];
const answers = {
  oracle: { items: [{ resultSet: { items: [{ probe: 1 }] } }] },
  clickhouse: { data: [{ probe: 1 }] },
  databricks: { status: { state: "SUCCEEDED" }, manifest: { schema: { columns: fields } }, result: { data_array: [["1"]] } },
  snowflake: { code: "090001", resultSetMetaData: { rowType: fields }, data: [["1"]] },
};

function fixture(kind: SqlServiceKind | "mysql") {
  const connection: StoredDataConnection = {
    workspace: "default", id: "c1", layer: "organization", name: "Analytics", description: "", kind,
    address: "https://127.0.0.1" + (kind === "oracle" ? "/ords/analytics/_/sql" : ""),
    config: { host: "127.0.0.1", user: "analyst", warehouse: "sales", database: "db", schema: "reports" },
    accessMode: "read_only", allowAdhocSql: false, maxConcurrentQueries: 2, enabled: true, runCount: 0,
    version: 1, createdAt: 0, createdBy: "ada", updatedAt: 0, updatedBy: "ada",
  };
  return {
    connection, secret, rules, spec: { queryTemplate: "SELECT probe FROM orders WHERE person = :person" },
    boundParams: { person: value }, readOnly: true, allowedTables: ["orders"], allowedColumns: ["probe"], rowLimit: 2,
  };
}

for (const kind of sqlServiceKinds) {
  test("BP52 " + kind + " binds user input separately, limits rows and verifies the returned probe", async () => {
    const calls: OutsideRequest[] = [];
    const transport: OutsideTransport = async request => {
      calls.push(request);
      return { status: 200, headers: {}, text: JSON.stringify(answers[kind]), truncated: false };
    };
    const options = { ...fixture(kind), transport };
    const result = await executeDatabaseQuery(options);
    assert.equal(result.truncated, false);
    assert.equal(String(result.rows[0].probe), "1");
    const [request] = calls;
    assert.equal(request.method, "POST");
    assert.equal(request.url.includes(secret), false);
    assert.equal(request.body!.includes(secret), false);
    const url = new URL(request.url);
    const basic = kind === "clickhouse" || kind === "oracle";
    assert.equal(request.headers.authorization, basic ? "Basic " + Buffer.from("analyst:" + secret).toString("base64") : "Bearer " + secret);
    const body = kind === "clickhouse" ? undefined : JSON.parse(request.body!);
    const sql: string = body?.statement ?? body?.statementText ?? request.body;
    assert.equal(sql.includes(value), false);
    assert.match(sql, kind === "oracle" ? /ROWNUM <= 3/ : /LIMIT 3/);
    if (kind === "oracle") {
      assert.deepEqual(body.binds, [{ name: "p1", data_type: "VARCHAR2", value }]);
      assert.match(sql, /person = :p1/);
    } else if (kind === "clickhouse") {
      assert.equal(url.searchParams.get("param_p1"), value);
      assert.equal(url.searchParams.get("readonly"), "1");
      assert.match(sql, /person = \{p1:String\}.* FORMAT JSON$/);
    } else if (kind === "databricks") {
      assert.equal(url.pathname, "/api/2.0/sql/statements");
      assert.equal(body.warehouse_id, "sales");
      assert.deepEqual(body.parameters, [{ name: "p1", type: "STRING", value }]);
    } else {
      assert.equal(url.pathname, "/api/v2/statements");
      assert.deepEqual(body.bindings, { "1": { type: "TEXT", value } });
      assert.match(sql, /person = \?/);
    }
    assert.equal((await testDataConnection(options)).ok, true);
    assert.match(calls[1].body!, kind === "oracle" ? /SELECT 1 AS probe FROM dual/ : /SELECT 1 AS probe/);
    await assert.rejects(executeDatabaseQuery({ ...options, readOnly: false }), /read-only/);
    assert.equal(calls.length, 2);
  });

  test("BP52 " + kind + " refuses incomplete or failed responses without echoing provider errors", async () => {
    for (const [status, text, truncated] of [
      [401, secret, false], [202, JSON.stringify(answers[kind]), false], [200, JSON.stringify(answers[kind]), true],
      [200, "invalid json", false], [200, JSON.stringify({ error: secret }), false],
    ] as const) {
      const transport: OutsideTransport = async () => ({ status, headers: {}, text, truncated });
      const result = await testDataConnection({ ...fixture(kind), transport });
      assert.equal(result.ok, false);
      assert.equal(result.message.includes(secret), false);
    }
    await assert.rejects(sqlEndpoint(kind, "http://127.0.0.1", rules));
    await assert.rejects(sqlEndpoint(kind, "https://127.0.0.1/unexpected", rules));
  });
}

test("BP52 MySQL binds parameters in order and refuses disallowed destinations before opening a socket", async () => {
  const template = "SELECT :x, $1, :x";
  assert.deepEqual(compileParameterizedSql(template, "mysql", { x: value, y: 4 }, ["y"]),
    { sql: "SELECT ?, ?, ?", values: [value, 4, value] });
  assert.equal(compileParameterizedSql(template, "postgres", { x: value, y: 4 }, ["y"]).sql, "SELECT $1, $2, $3");
  const result = await testDataConnection({ ...fixture("mysql"), rules: { privateNetworks: false, loopback: false } });
  assert.equal(result.ok, false);
  assert.equal(result.message.includes(secret), false);
});

test("BP52 read-only ClickHouse endpoints can accept an account without a password", async () => {
  const requests: OutsideRequest[] = [];
  const transport: OutsideTransport = async request => {
    requests.push(request);
    return { status: 200, headers: {}, text: JSON.stringify(answers.clickhouse), truncated: false };
  };
  const checked = await testDataConnection({ ...fixture("clickhouse"), secret: undefined, transport });
  assert.equal(checked.ok, true);
  assert.equal(requests[0].headers.authorization, "Basic " + Buffer.from("analyst:").toString("base64"));
  for (const kind of ["oracle", "snowflake", "databricks", "mysql"] as const) {
    const refused = await testDataConnection({ ...fixture(kind), secret: undefined, transport });
    assert.equal(refused.ok, false);
  }
  assert.equal(requests.length, 1);
});

test("BP52 SQL services mark additional pages without following a provider URL", async () => {
  const payloads = {
    oracle: { items: [{ resultSet: { hasMore: true, items: [{ probe: 1, hidden: 2 }] } }] },
    databricks: { ...answers.databricks, result: { data_array: [["1"]], next_chunk_index: 1, next_chunk_internal_link: "/next" } },
    snowflake: { ...answers.snowflake, resultSetMetaData: { rowType: fields, partitionInfo: [{}, {}] } },
    clickhouse: { data: [{ probe: 1 }, { probe: 2 }, { probe: 3 }] },
  };
  for (const kind of sqlServiceKinds) {
    const calls: string[] = [];
    const transport: OutsideTransport = async request => {
      calls.push(request.url);
      return { status: 200, headers: {}, text: JSON.stringify(payloads[kind]), truncated: false };
    };
    const answer = await executeDatabaseQuery({ ...fixture(kind), transport });
    assert.equal(answer.truncated, true, kind);
    assert.equal(answer.rows.length, kind === "clickhouse" ? 2 : 1);
    assert.deepEqual(Object.keys(answer.rows[0]), ["probe"]);
    assert.equal(calls.length, 1);
  }
});

test("BP52 the native MySQL probe fails closed if the endpoint does not complete the handshake", async () => {
  let attempts = 0;
  const server = createServer(socket => { attempts += 1; socket.end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const options = fixture("mysql");
    options.connection.config.port = address.port;
    options.connection.config.timeoutMs = 3000;
    const result = await testDataConnection(options);
    assert.equal(attempts, 1);
    assert.equal(result.ok, false);
    assert.equal(result.message.includes(secret), false);
  } finally {
    server.close();
  }
});

test("BP52 MySQL lets TLS drain after success and query failure, and handles errors after QUIT", async () => {
  for (const fail of [false, true]) {
    const events: string[] = [];
    const stream = { destroyed: false, destroy() { this.destroyed = true; events.push("destroy"); } };
    let onError: (() => void) | undefined;
    const open = () => ({
      on(_event: "error", listener: () => void) { onError = listener; },
      async connect() { events.push("connect"); },
      async end() { events.push("quit"); },
    });
    const result = withMysqlSession(stream, open, async () => {
      events.push("query");
      if (fail) throw new Error("SQL failed");
      return 42;
    });
    if (fail) await assert.rejects(result, /SQL failed/);
    else assert.equal(await result, 42);
    assert.deepEqual(events, ["connect", "query", "quit"]);
    assert.ok(onError);
    onError();
    assert.equal(stream.destroyed, true);
  }
});
