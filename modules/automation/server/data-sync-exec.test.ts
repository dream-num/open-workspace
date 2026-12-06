import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertWithinRunWindow, compileParameterizedSql, ConnectionConcurrencyLimiter, detectSchemaDrift,
  extractReferencedTables, inferSchema, projectRows, validateRunWindow, validateSqlQuery,
} from "./data-sync-exec.ts";

test("BP52 SQL validator enforces read-only, single statement, and allowedTables", () => {
  validateSqlQuery("SELECT id, name FROM orders WHERE dept = :dept", { readOnly: true, allowedTables: ["orders"] });
  validateSqlQuery("WITH active AS (SELECT * FROM deals) SELECT id FROM active JOIN orders ON active.id = orders.id", {
    readOnly: true,
    allowedTables: ["deals", "orders"],
  });

  // Multi-statement injection rejected
  assert.throws(
    () => validateSqlQuery("SELECT 1 FROM orders; DROP TABLE orders", { readOnly: true, allowedTables: ["orders"] }),
    /Multiple SQL statements/i,
  );
  // Write keyword rejected on read-only query
  assert.throws(
    () => validateSqlQuery("DELETE FROM orders WHERE id = :id", { readOnly: true }),
    /SELECT|WITH|read-only/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM orders UNION ALL INSERT INTO orders VALUES (1)", { readOnly: true }),
    /INSERT|read-only/i,
  );
  // Disallowed table rejected
  assert.throws(
    () => validateSqlQuery("SELECT * FROM payroll WHERE dept = :dept", { readOnly: true, allowedTables: ["orders"] }),
    /allowedTables|not allowed/i,
  );
  // Table names inside string literals/comments are ignored
  assert.deepEqual(extractReferencedTables("SELECT 'FROM payroll' AS note FROM orders -- JOIN secrets"), ["orders"]);
});

test("BP52 parameterized SQL compiler binds :named and $1 parameters without string interpolation and preserves ::type casts", () => {
  const malicious = "East' OR '1'='1; DROP TABLE orders; --";
  const sqlite = compileParameterizedSql(
    "SELECT id, amount::numeric FROM orders WHERE region = :region AND status = ':literal' AND owner = :owner",
    "sqlite",
    { region: malicious, owner: "alice@example.com" },
  );
  assert.equal(sqlite.sql, "SELECT id, amount::numeric FROM orders WHERE region = ? AND status = ':literal' AND owner = ?");
  assert.deepEqual(sqlite.values, [malicious, "alice@example.com"]);

  const pg = compileParameterizedSql(
    "SELECT id FROM orders WHERE region = :region AND min_total >= :min AND backup_region = :region",
    "postgres",
    { region: "East", min: 100 },
  );
  assert.equal(pg.sql, "SELECT id FROM orders WHERE region = $1 AND min_total >= $2 AND backup_region = $3");
  assert.deepEqual(pg.values, ["East", 100, "East"]);

  // Positional $1..$N parameters with parameterOrder
  const pos = compileParameterizedSql(
    "SELECT id FROM orders WHERE region = $1 AND min_total >= $2",
    "sqlite",
    { region: "West", min: 50 },
    ["region", "min"],
  );
  assert.equal(pos.sql, "SELECT id FROM orders WHERE region = ? AND min_total >= ?");
  assert.deepEqual(pos.values, ["West", 50]);

  // Missing parameter fails clearly
  assert.throws(
    () => compileParameterizedSql("SELECT * FROM orders WHERE region = :region", "sqlite", {}),
    /Missing value for query parameter ":region"/,
  );
});

test("BP52 row projection enforces allowedColumns and rowLimit", () => {
  const rows = [
    { id: 1, region: "East", secret: "nope" },
    { id: 2, region: "West", secret: "nope" },
    { id: 3, region: "North", secret: "nope" },
  ];
  const projected = projectRows(rows, ["id", "region"], 2);
  assert.equal(projected.truncated, true);
  assert.deepEqual(projected.columnNames, ["id", "region"]);
  assert.deepEqual(projected.rows, [
    { id: 1, region: "East" },
    { id: 2, region: "West" },
  ]);
});

test("BP52 run window validates overnight and daytime schedules in IANA time zones", () => {
  validateRunWindow({ startHour: 22, endHour: 6, timezone: "UTC", daysOfWeek: [1, 2, 3, 4, 5] });
  // 2026-12-07 is Monday
  assertWithinRunWindow({ startHour: 22, endHour: 6, timezone: "UTC" }, Date.parse("2026-12-07T23:30:00Z"), "Replica");
  assertWithinRunWindow({ startHour: 22, endHour: 6, timezone: "UTC" }, Date.parse("2026-12-07T03:00:00Z"), "Replica");
  assert.throws(
    () => assertWithinRunWindow({ startHour: 22, endHour: 6, timezone: "UTC" }, Date.parse("2026-12-07T14:00:00Z"), "Replica"),
    /outside this window/i,
  );
  // Day-of-week filter (Monday=1 allowed, Sunday=0 rejected)
  assert.throws(
    () => assertWithinRunWindow({ startHour: 0, endHour: 24, timezone: "UTC", daysOfWeek: [1] }, Date.parse("2026-12-06T12:00:00Z"), "Replica"),
    /outside the allowed days/i,
  );
});

test("BP52 concurrency limiter strictly enforces maxConcurrentQueries per connection", () => {
  const limiter = new ConnectionConcurrencyLimiter();
  const r1 = limiter.acquire("default", "conn-1", "Primary DB", 2);
  const r2 = limiter.acquire("default", "conn-1", "Primary DB", 2);
  assert.equal(limiter.activeCount("default", "conn-1"), 2);
  assert.throws(() => limiter.acquire("default", "conn-1", "Primary DB", 2), /limit: 2/);
  // Independent connection is unaffected
  const other = limiter.acquire("default", "conn-2", "Other DB", 1);
  r1();
  assert.equal(limiter.activeCount("default", "conn-1"), 1);
  const r3 = limiter.acquire("default", "conn-1", "Primary DB", 2);
  r2();
  r3();
  other();
  assert.equal(limiter.activeCount("default", "conn-1"), 0);
});

test("BP52 schema inference and drift detection catch missing columns, added columns, and incompatible type changes", () => {
  const baseline = inferSchema(
    ["id", "name", "amount"],
    [{ id: 1, name: "Acme", amount: 120.5 }],
  );
  // Identical schema -> no drift
  assert.equal(
    detectSchemaDrift(baseline, inferSchema(["id", "name", "amount"], [{ id: 2, name: "Beta", amount: 50 }]), 100, "r1"),
    undefined,
  );
  // Missing & renamed column -> drift detected!
  const missingDrift = detectSchemaDrift(
    baseline,
    inferSchema(["id", "title", "amount"], [{ id: 2, title: "Beta", amount: 50 }]),
    200,
    "r2",
  );
  assert.ok(missingDrift);
  assert.deepEqual(missingDrift.missing, ["name"]);
  assert.deepEqual(missingDrift.added, ["title"]);
  // Type change number -> string -> drift detected!
  const typeDrift = detectSchemaDrift(
    baseline,
    inferSchema(["id", "name", "amount"], [{ id: 2, name: "Beta", amount: "fifty" }]),
    300,
    "r3",
  );
  assert.ok(typeDrift);
  assert.deepEqual(typeDrift.typeChanges, [{ column: "amount", expected: "number", actual: "string" }]);
});
