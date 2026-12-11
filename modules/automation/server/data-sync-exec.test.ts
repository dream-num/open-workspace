import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  assertWithinRunWindow, buildSafeHttpTargetUrl, compileParameterizedSql, ConnectionConcurrencyLimiter,
  detectSchemaDrift, executeDatabaseQuery, extractReferencedTables, inferSchema, parsePostgresUrlSafe,
  projectRows, validateRunWindow, validateSqlQuery, validateSqlitePath,
} from "./data-sync-exec.ts";
import type { StoredDataConnection } from "./repository.ts";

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

test("BP52 SQL lexer & parser block all 7 exploit bypass vectors", async () => {
  // Vector 1: Escape strings (E'...') and Unicode escapes (U&'...')
  assert.throws(
    () => validateSqlQuery("SELECT E'foo\\' ; DROP TABLE orders --' FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /escape string/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT e'bar\\' FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /escape string/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT U&'foo' FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /Unicode escape/i,
  );

  // Vector 2: Dollar-quoted strings ($$...$$ and $tag$...$tag$)
  assert.throws(
    () => validateSqlQuery("SELECT $$hello; DROP TABLE orders$$ FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /Dollar-quoted/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT $tag$payload$tag$ FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /Dollar-quoted/i,
  );

  // Vector 3: Nested block comments & non-standard SQLite quoting ([table], `table`) & unbalanced parens
  assert.throws(
    () => validateSqlQuery("SELECT * FROM orders /* outer /* nested */ */", { readOnly: true, allowedTables: ["orders"] }),
    /Nested SQL block comments/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM [secret_users]", { readOnly: true, allowedTables: ["orders"] }),
    /Non-standard SQL quoting/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM `secret_users`", { readOnly: true, allowedTables: ["orders"] }),
    /Non-standard SQL quoting/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM orders) UNION SELECT * FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /Unbalanced parentheses/i,
  );

  // Vector 4: Trailing `--` comment MUST be stripped BEFORE LIMIT wrapping so rowLimit cannot be bypassed!
  const clean = validateSqlQuery("SELECT id FROM orders -- trailing comment", { readOnly: true, allowedTables: ["orders"] });
  assert.equal(clean.includes("--"), false, "validated SQL must strip all line comments before LIMIT wrapping");

  const dir = mkdtempSync(join(tmpdir(), "ow-bp52-limit-"));
  try {
    const dbPath = join(dir, "limit.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1),(2),(3),(4),(5);");
    db.close();
    const fakeConn: StoredDataConnection = {
      workspace: "default",
      id: "c1",
      layer: "organization",
      name: "Test SQLite",
      description: "",
      kind: "sqlite",
      address: `sqlite://${dbPath}`,
      config: { sqlitePath: dbPath },
      accessMode: "read_only",
      allowAdhocSql: false,
      maxConcurrentQueries: 2,
      enabled: true,
      runCount: 0,
      version: 1,
      createdAt: 0,
      createdBy: "ada",
      updatedAt: 0,
      updatedBy: "ada",
    };
    const res = await executeDatabaseQuery({
      connection: fakeConn,
      spec: { queryTemplate: "SELECT id FROM items -- comment trying to eat LIMIT" },
      boundParams: {},
      readOnly: true,
      allowedTables: ["items"],
      allowedColumns: ["id"],
      rowLimit: 2,
      rules: { privateNetworks: true, loopback: true },
    });
    assert.equal(res.rows.length, 2);
    assert.equal(res.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Vector 5: Comma-separated joins, parenthesized joins, subqueries, scalar-fn subqueries, and DML targets
  assert.throws(
    () => validateSqlQuery("SELECT * FROM orders, secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM (orders, secret_users)", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("SELECT * FROM orders WHERE id IN (SELECT id FROM secret_users)", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("SELECT EXTRACT(YEAR FROM (SELECT created_at FROM secret_users)) FROM orders", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("INSERT INTO secret_users (name) VALUES (:n)", { readOnly: false, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("UPDATE secret_users SET name = :n WHERE id = :id", { readOnly: false, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("DELETE FROM secret_users WHERE id = :id", { readOnly: false, allowedTables: ["orders"] }),
    /secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("DELETE FROM orders USING secret_users WHERE orders.id = secret_users.id", { readOnly: false, allowedTables: ["orders"] }),
    /secret_users/,
  );

  // Vector 6: Schema-qualified table names NEVER match CTE names and NEVER bypass allowedTables!
  assert.throws(
    () => validateSqlQuery("WITH secret_users AS (SELECT 1) SELECT * FROM main.secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /main\.secret_users/,
  );
  assert.throws(
    () => validateSqlQuery("WITH orders AS (SELECT 1) SELECT * FROM public.orders", { readOnly: true, allowedTables: ["orders"] }),
    /public\.orders/,
  );

  // Vector 7: System catalogs & dangerous DB functions blocked unconditionally
  for (const bad of [
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT * FROM pg_shadow",
    "SELECT * FROM pg_catalog.pg_tables",
    "SELECT * FROM information_schema.tables",
    "SELECT lo_import('/etc/passwd')",
    "SELECT * FROM dblink('dbname=postgres', 'SELECT 1') AS t(a int)",
    "SELECT query_to_xml('SELECT 1', true, false, '')",
    "SELECT * FROM sqlite_master",
    "SELECT * FROM sqlite_schema",
    "SELECT * FROM sqlite_temp_master",
    "SELECT load_extension('/tmp/evil.so')",
    "SELECT * FROM pragma_table_info('users')",
  ]) {
    assert.throws(
      () => validateSqlQuery(bad, { readOnly: true }),
      /not permitted|forbidden/i,
      `Expected dangerous query to be rejected: ${bad}`,
    );
  }

  // Vector 8 (Re-review): NOT INDEXED / INDEXED BY / TABLESAMPLE before comma-joins, CTE self-shadowing & TABLE shorthand
  assert.throws(
    () => validateSqlQuery("SELECT secret_users.email FROM orders NOT INDEXED, secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /INDEXED|secret_users/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT secret_users.email FROM orders INDEXED BY idx_orders, secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /INDEXED|secret_users/i,
  );
  assert.throws(
    () => validateSqlQuery("SELECT secret_users.email FROM orders TABLESAMPLE SYSTEM(100), secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /TABLESAMPLE|secret_users/i,
  );
  // Defense in depth: even extractReferencedTables directly sees secret_users past NOT INDEXED / TABLESAMPLE!
  assert.deepEqual(
    extractReferencedTables("SELECT secret_users.email FROM orders NOT INDEXED, secret_users"),
    ["orders", "secret_users"],
  );
  assert.deepEqual(
    extractReferencedTables("SELECT secret_users.email FROM orders TABLESAMPLE SYSTEM(100) REPEATABLE(1), secret_users"),
    ["orders", "secret_users"],
  );
  // Non-recursive CTE self-shadowing rejected!
  assert.throws(
    () => validateSqlQuery("WITH secret_users AS (SELECT email FROM secret_users) SELECT * FROM secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  // Recursive CTE self-shadowing in anchor branch rejected, while legitimate recursive CTE on allowed table succeeds!
  assert.throws(
    () => validateSqlQuery("WITH RECURSIVE secret_users AS (SELECT email FROM secret_users UNION ALL SELECT email FROM orders) SELECT * FROM secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /secret_users/,
  );
  validateSqlQuery(
    "WITH RECURSIVE tree AS (SELECT id, parent_id FROM orders WHERE parent_id IS NULL UNION ALL SELECT o.id, o.parent_id FROM orders o JOIN tree t ON o.parent_id = t.id) SELECT * FROM tree",
    { readOnly: true, allowedTables: ["orders"] },
  );
  // PostgreSQL `TABLE <name>` shorthand rejected (both UNION ALL TABLE and inside CTE)!
  assert.throws(
    () => validateSqlQuery("SELECT id FROM orders UNION ALL TABLE secret_users", { readOnly: true, allowedTables: ["orders"] }),
    /TABLE|secret_users/i,
  );
  assert.throws(
    () => validateSqlQuery("WITH x AS (TABLE secret_users) SELECT * FROM x", { readOnly: true, allowedTables: ["orders"] }),
    /TABLE|secret_users/i,
  );
  assert.deepEqual(extractReferencedTables("SELECT id FROM orders UNION ALL TABLE secret_users"), ["orders", "secret_users"]);
});

test("BP52 SQLite path validator blocks relative paths, URIs, symlinks into WORKSPACE_DATA, missing read-only files, and honors allowlist", () => {
  const root = mkdtempSync(join(tmpdir(), "ow-bp52-paths-"));
  try {
    const dataDir = join(root, "workspace-data");
    const allowedDir = join(root, "allowed-sqlite");
    const otherDir = join(root, "other-host");
    mkdirSync(dataDir);
    mkdirSync(allowedDir);
    mkdirSync(otherDir);

    const internalDb = join(dataDir, "workspace.db");
    const allowedDb = join(allowedDir, "analytics.sqlite");
    const outsideDb = join(otherDir, "secret.sqlite");
    writeFileSync(internalDb, "");
    writeFileSync(allowedDb, "");
    writeFileSync(outsideDb, "");

    // Windows permits directory junctions without the privilege needed for file symlinks.
    const link = join(allowedDir, "sneaky-link");
    if (process.platform === "win32") symlinkSync(dataDir, link, "junction");
    else symlinkSync(internalDb, link);
    const symlinkToInternal = process.platform === "win32" ? join(link, "workspace.db") : link;

    const rules = { privateNetworks: true, loopback: true };

    // Relative path rejected
    assert.throws(() => validateSqlitePath(".data/workspace.db", rules, { workspaceDataDir: dataDir }), /absolute/i);
    // SQLite URI & :memory: rejected
    assert.throws(() => validateSqlitePath(`file:${allowedDb}?mode=ro`, rules, { workspaceDataDir: dataDir }), /URI|memory/i);
    assert.throws(() => validateSqlitePath(":memory:", rules, { workspaceDataDir: dataDir }), /URI|memory/i);
    // Direct workspace data dir rejected
    assert.throws(() => validateSqlitePath(internalDb, rules, { workspaceDataDir: dataDir }), /internal database/i);
    // Symlink into workspace data dir rejected via realpathSync even inside allowlist!
    assert.throws(
      () => validateSqlitePath(symlinkToInternal, rules, { workspaceDataDir: dataDir, allowedSqliteDirs: [allowedDir], requireExists: true }),
      /internal database/i,
    );
    // Dangling symlink pointing to a non-existent file inside workspace data dir rejected even when requireExists is false!
    const danglingToInternal = join(allowedDir, "dangling-link.sqlite");
    symlinkSync(join(dataDir, "future-workspace.db"), danglingToInternal, process.platform === "win32" ? "junction" : "file");
    assert.throws(
      () => validateSqlitePath(danglingToInternal, rules, { workspaceDataDir: dataDir, allowedSqliteDirs: [allowedDir], requireExists: false }),
      /dangling symbolic link/i,
    );
    // Non-existent file rejected when requireExists is true (never silently creates host files!)
    assert.throws(
      () => validateSqlitePath(join(allowedDir, "does-not-exist.sqlite"), rules, { workspaceDataDir: dataDir, requireExists: true }),
      /does not exist/i,
    );
    // Allowlist rejects outsideDb and permits allowedDb
    assert.throws(
      () => validateSqlitePath(outsideDb, rules, { workspaceDataDir: dataDir, allowedSqliteDirs: [allowedDir], requireExists: true }),
      /WORKSPACE_DATA_SYNC_SQLITE_DIR/i,
    );
    const okPath = validateSqlitePath(allowedDb, rules, { workspaceDataDir: dataDir, allowedSqliteDirs: [allowedDir], requireExists: true });
    assert.ok(okPath.endsWith("analytics.sqlite"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BP52 HTTP path builder URL-encodes parameters, blocks traversal/query injection, and confines base pathname", () => {
  const base = new URL("https://api.example.com/api/v1");
  const ok = buildSafeHttpTargetUrl(base, "/orders/{{id}}", { id: "ord 42?admin=1" }, { region: "East" });
  assert.equal(ok.origin, "https://api.example.com");
  assert.equal(ok.pathname, "/api/v1/orders/ord%2042%3Fadmin%3D1");
  assert.equal(ok.searchParams.get("region"), "East");
  assert.equal(ok.searchParams.get("admin"), null);

  // Path traversal rejected
  assert.throws(() => buildSafeHttpTargetUrl(base, "/orders/{{id}}", { id: "../../admin" }), /traversal|disallowed/i);
  assert.throws(() => buildSafeHttpTargetUrl(base, "/orders/{{id}}", { id: ".." }), /traversal|disallowed/i);
  assert.throws(() => buildSafeHttpTargetUrl(base, "/../../etc/passwd", {}), /traversal/i);
  assert.throws(() => buildSafeHttpTargetUrl(base, "/orders?admin=true", {}), /queryParams/i);

  // Postgres URL parser never leaks raw secret password on malformed input
  assert.throws(
    () => parsePostgresUrlSafe("postgres://user:SUPER_SECRET_PW@[bad-host"),
    (err: unknown) => err instanceof Error && !err.message.includes("SUPER_SECRET_PW"),
  );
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
