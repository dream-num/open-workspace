import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";

/*
 * Dual-DB upgrade test for BP57 migrations 590–594:
 * Seeds a pre-590 database containing a 3-level `automation_data_node_grants` parent_grant_id hierarchy
 * (`root -> child -> grandchild`), upgrades through migrations 590–594 on BOTH SQLite and PostgreSQL,
 * verifies zero data loss and exact parent_grant_id chain preservation, verifies the widened
 * `subject_kind = 'organization.role'` CHECK constraint, and verifies COLLATE "C" ordering on
 * `workspace_org_role_conflicts`.
 */

const PRE_BP57_ID = 589;
const SEED_NOW = 1_765_000_000_000;

const directories: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
let pg: Promise<TestPostgres> | undefined;

after(async () => {
  for (const close of cleanups) await close();
  await (await pg)?.stop();
  for (const dir of directories) removeTestDirectory(dir);
});

interface SqlDriver {
  run(sqliteSql: string, postgresSql: string, params: unknown[]): Promise<void>;
  all<T>(sqliteSql: string, postgresSql: string, params?: unknown[]): Promise<T[]>;
}

function sqliteDriver(db: ReturnType<typeof openDatabase>): SqlDriver {
  return {
    async run(sqliteSql, _postgresSql, params) {
      db.prepare(sqliteSql).run(...params);
    },
    async all<T>(sqliteSql: string, _postgresSql: string, params: unknown[] = []) {
      return db.prepare(sqliteSql).all(...params) as T[];
    },
  };
}

function postgresDriver(db: Awaited<ReturnType<typeof openPostgres>>): SqlDriver {
  return {
    async run(_sqliteSql, postgresSql, params) {
      await db.pool.query(postgresSql, params);
    },
    async all<T>(_sqliteSql: string, postgresSql: string, params: unknown[] = []) {
      const res = await db.pool.query(postgresSql, params);
      return res.rows as T[];
    },
  };
}

async function seedPre594Chain(driver: SqlDriver) {
  await driver.run(
    "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
    "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, $3, $4, $5)",
    ["ws-594", "Migration 594 Org", "invitation", SEED_NOW, "u-owner"],
  );
  await driver.run(
    `INSERT INTO automation_data_connections (
       workspace_id, id, layer, name, kind, address, config_json, access_mode, created_at, created_by, updated_at, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `INSERT INTO automation_data_connections (
       workspace_id, id, layer, name, kind, address, config_json, access_mode, created_at, created_by, updated_at, updated_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    ["ws-594", "conn-1", "organization", "ERP", "sqlite", "/tmp/erp.sqlite", "{}", "read_only", SEED_NOW, "u-owner", SEED_NOW, "u-owner"],
  );
  await driver.run(
    `INSERT INTO automation_data_nodes (
       workspace_id, id, connection_id, layer, name, kind, access_mode, created_at, created_by, updated_at, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `INSERT INTO automation_data_nodes (
       workspace_id, id, connection_id, layer, name, kind, access_mode, created_at, created_by, updated_at, updated_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    ["ws-594", "node-1", "conn-1", "organization", "Ledger", "database_query", "read", SEED_NOW, "u-owner", SEED_NOW, "u-owner"],
  );
  // Migration 856 rebuilds the parent on SQLite. Seed its sealed reference and both child branches.
  const credential = "UPDATE automation_data_connections SET secret_ref = 'sealed-ref' WHERE id = 'conn-1'";
  await driver.run(credential, credential, []);
  const snapshot = `INSERT INTO automation_data_node_versions (
    workspace_id, node_id, version, spec_json, parameter_schema_json, caller_bindings_json,
    allowed_tables_json, allowed_columns_json, created_at, created_by
  ) VALUES ('ws-594', 'node-1', 1, '{}', '[]', '{}', '[]', '[]', 1, 'u-owner')`;
  await driver.run(snapshot, snapshot, []);
  // Seed a 3-level parent_grant_id hierarchy (with intentionally out-of-lexicographic ids so recursive ordering matters).
  const grants = [
    ["ws-594", "z-root", "node-1", null, "department", "dept-sales", 1, 1, 0, "u-owner", SEED_NOW],
    ["ws-594", "m-child", "node-1", "z-root", "department", "dept-east", 1, 1, 0, "u-sales-admin", SEED_NOW + 1],
    ["ws-594", "a-grandchild", "node-1", "m-child", "user", "u-alice", 0, 0, 0, "u-east-admin", SEED_NOW + 2],
  ];
  for (const row of grants) {
    await driver.run(
      `INSERT INTO automation_data_node_grants (
         workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `INSERT INTO automation_data_node_grants (
         workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      row,
    );
  }
}

async function verifyPost594(driver: SqlDriver) {
  const saved = `SELECT c.secret_ref, c.kind, v.spec_json FROM automation_data_connections c
    JOIN automation_data_nodes n ON n.workspace_id = c.workspace_id AND n.connection_id = c.id
    JOIN automation_data_node_versions v ON n.workspace_id = v.workspace_id AND n.id = v.node_id
    WHERE c.workspace_id = 'ws-594' AND c.id = 'conn-1'`;
  assert.deepEqual(await driver.all(saved, saved), [{ secret_ref: "sealed-ref", kind: "sqlite", spec_json: "{}" }]);
  for (const kind of ["mysql", "oracle", "clickhouse", "databricks", "snowflake"]) {
    await driver.run("UPDATE automation_data_connections SET kind = ? WHERE id = 'conn-1'",
      "UPDATE automation_data_connections SET kind = $1 WHERE id = 'conn-1'", [kind]);
  }
  const rows = await driver.all<{
    id: string;
    parent_grant_id: string | null;
    subject_kind: string;
    subject_id: string;
    can_regrant: number;
  }>(
    "SELECT id, parent_grant_id, subject_kind, subject_id, can_regrant FROM automation_data_node_grants WHERE workspace_id = ? ORDER BY granted_at ASC",
    "SELECT id, parent_grant_id, subject_kind, subject_id, can_regrant FROM automation_data_node_grants WHERE workspace_id = $1 ORDER BY granted_at ASC",
    ["ws-594"],
  );
  assert.deepEqual(
    rows.map((r) => ({ id: r.id, parent: r.parent_grant_id, kind: r.subject_kind, subject: r.subject_id, regrant: Number(r.can_regrant) })),
    [
      { id: "z-root", parent: null, kind: "department", subject: "dept-sales", regrant: 1 },
      { id: "m-child", parent: "z-root", kind: "department", subject: "dept-east", regrant: 1 },
      { id: "a-grandchild", parent: "m-child", kind: "user", subject: "u-alice", regrant: 0 },
    ],
  );

  // Widened subject_kind now accepts `organization.role`, including as a child of an existing grant!
  await driver.run(
    `INSERT INTO automation_data_node_grants (
       workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    `INSERT INTO automation_data_node_grants (
       workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    ["ws-594", "role-grant", "node-1", "z-root", "organization.role", "role-finance", 1, 0, 0, "u-owner", SEED_NOW + 3],
  );

  // Invalid subject_kind is still rejected by the CHECK constraint.
  await assert.rejects(() =>
    driver.run(
      `INSERT INTO automation_data_node_grants (
         workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `INSERT INTO automation_data_node_grants (
         workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      ["ws-594", "bad-grant", "node-1", null, "invalid.kind", "x", 1, 0, 0, "u-owner", SEED_NOW + 4],
    ),
  );

  // Verify C-collation byte-order CHECK constraint on workspace_org_role_conflicts (`'A-role' < 'a-role'` in ASCII/C!).
  await driver.run(
    "INSERT INTO workspace_org_roles (id, workspace_id, name, description, attributes_json, created_at, created_by, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO workspace_org_roles (id, workspace_id, name, description, attributes_json, created_at, created_by, updated_at, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    ["A-role", "ws-594", "Approver", "", "{}", SEED_NOW, "u-owner", SEED_NOW, 1],
  );
  await driver.run(
    "INSERT INTO workspace_org_roles (id, workspace_id, name, description, attributes_json, created_at, created_by, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO workspace_org_roles (id, workspace_id, name, description, attributes_json, created_at, created_by, updated_at, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    ["a-role", "ws-594", "Requester", "", "{}", SEED_NOW, "u-owner", SEED_NOW, 1],
  );
  // In JS UTF-16 & COLLATE "C", "A-role" (0x41) < "a-role" (0x61). This must succeed on BOTH SQLite and PostgreSQL!
  await driver.run(
    "INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    ["c-1", "ws-594", "A-role", "a-role", "SoD C-order check", SEED_NOW, "u-owner"],
  );
  // Reversed order must fail CHECK.
  await assert.rejects(() =>
    driver.run(
      "INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      "INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      ["c-bad", "ws-594", "a-role", "A-role", "Reversed order", SEED_NOW, "u-owner"],
    ),
  );
}

const pre590Migrations = workspaceMigrations.filter((m) => m.id <= PRE_BP57_ID);

test("sqlite: migrations 594 and 856 preserve connections, versions and grant chains and widen the allowed kinds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ow-mig594-sqlite-"));
  directories.push(dir);
  const pre = openDatabase(dir, pre590Migrations);
  try {
    await seedPre594Chain(sqliteDriver(pre));
  } finally {
    pre.close();
  }
  const post = openDatabase(dir, workspaceMigrations);
  cleanups.push(() => { post.close(); });
  await verifyPost594(sqliteDriver(post));
});

test("postgres: migrations 594 and 856 preserve connections, versions and grant chains and widen the allowed kinds", async () => {
  pg ??= startTestPostgres();
  const url = await (await pg).database();
  const pre = await openPostgres(url, pre590Migrations);
  try {
    await seedPre594Chain(postgresDriver(pre));
  } finally {
    await pre.close();
  }
  const post = await openPostgres(url, workspaceMigrations);
  cleanups.push(() => { post.close(); });
  await verifyPost594(postgresDriver(post));
});
