import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { decisionEvidenceFromRow, type DecisionEvidenceRow } from "./schema/project-evidence.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

test("project evidence keeps the pinned source and never substitutes a parent for a damaged anchor", () => {
  const anchor = {
    resource: { workspace: "ws", type: "chat.message", id: "quote" },
    anchor: { kind: "message", conversation: "renewal" },
    revision: "4",
  };
  const row: DecisionEvidenceRow = {
    id: "fact", workspace_id: "ws", decision_id: "record", kind: "fact", stance: null,
    option_id: null, option_version: null, anchor_json: JSON.stringify(anchor), quote_json: null,
    author_id: "ada", author_kind: "person", valid_from: 1, valid_to: null, recorded_at: 2,
    superseded_at: null, superseded_by_id: null, assertion: "stated", confirmed_by: null,
    confirmed_at: null, rejected_by: null, rejected_at: null, conditions_json: null, scope: null,
    outcome_step_key: null, graded_outcome: null, provenance_json: "{}", summary: null,
    basis_json: null, metadata_json: null,
  };
  assert.deepEqual(decisionEvidenceFromRow(row).anchor, anchor);
  for (const anchor_json of ["", "{", "null", "{}"]) {
    assert.throws(() => decisionEvidenceFromRow({ ...row, anchor_json }), /Invalid stored project evidence anchor/);
  }
});

const before = workspaceMigrations.filter(step => step.id < 862);
const seed = [
  "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('ws', 'Example', 'invitation', 1, 'ada')",
  `INSERT INTO decision_goals (id, workspace_id, title, owner_id, created_by, created_at, updated_at)
    VALUES ('renewal','ws','Renewal','ada','ada',1,1)`,
  `INSERT INTO decision_goal_bindings (id, workspace_id, goal_id, resource_type, resource_id, binding_role, pinned_revision, pinned_native_revision, added_by, added_at)
    VALUES ('pin','ws','renewal','drive.file','quote','supporting','collab:4',4,'ada',2)`,
  `INSERT INTO workspace_feature_suites VALUES
    ('ws', 'decisions.core', 0, 'ada', 5), ('ws', 'decisions.governance', 1, 'bob', 6), ('ws', 'policies', 0, 'ada', 7)`,
  `INSERT INTO config_values (scope, scope_id, key, value, version, changed_by, changed_at) VALUES
    ('workspace','ws','decisions.managerVisibility','false',1,'ada',5),
    ('workspace','ws','workspace.servicesOff','["decisions","calendar"]',1,'ada',6),
    ('user','alice','workspace.startPage','"decisions"',1,'alice',7)`,
  `INSERT INTO config_history (scope, scope_id, key, value, version, changed_by, changed_at)
    SELECT scope, scope_id, key, value, version, changed_by, changed_at FROM config_values`,
  `INSERT INTO workspace_admin_roles (id, workspace_id, name, privileges_json, created_at, created_by, updated_at)
    VALUES ('custom','ws','Custom','["admin.decisions.manage","admin.reports.read"]',1,'ada',1)`,
];

async function verify(query: (sql: string) => Promise<unknown[]>) {
  const [original] = await query("SELECT title, plan_json FROM decision_goals WHERE id = 'renewal'");
  assert.deepEqual({ ...original as object }, { title: "Renewal", plan_json: null });
  const [pin] = await query(`SELECT b.id, b.pinned_revision, m.binding_id FROM decision_goal_bindings b
    LEFT JOIN project_material_versions m ON b.workspace_id = m.workspace_id AND b.id = m.binding_id WHERE b.id = 'pin'`);
  assert.deepEqual({ ...pin as object }, { id: "pin", pinned_revision: "collab:4", binding_id: null });
  const suites = await query("SELECT suite_id, enabled, updated_by FROM workspace_feature_suites ORDER BY suite_id");
  assert.deepEqual(suites.map(item => ({ ...(item as object) })), [
    { suite_id: "policies", enabled: 0, updated_by: "ada" },
    { suite_id: "projects.core", enabled: 0, updated_by: "ada" },
    { suite_id: "projects.governance", enabled: 1, updated_by: "bob" },
  ]);
  for (const table of ["config_values", "config_history"]) {
    const settings = await query(`SELECT key, value FROM ${table} WHERE changed_by IN ('ada','alice') ORDER BY key`);
    assert.deepEqual(settings.map(item => ({ ...(item as object) })), [
      { key: "projects.managerVisibility", value: "false" },
      { key: "workspace.servicesOff", value: '["projects","calendar"]' },
      { key: "workspace.startPage", value: '"projects"' },
    ]);
  }
  const [role] = await query("SELECT privileges_json FROM workspace_admin_roles WHERE id = 'custom'");
  assert.deepEqual({ ...role as object }, { privileges_json: '["admin.projects.manage","admin.reports.read"]' });
}

test("SQLite upgrades existing project visibility, module preferences and custom roles", async t => {
  const directory = mkdtempSync(join(tmpdir(), "ows-projects-"));
  t.after(() => removeTestDirectory(directory));
  const previous = openDatabase(directory, before);
  try {
    for (const sql of seed) previous.prepare(sql).run();
  } finally {
    previous.close();
  }
  const database = openDatabase(directory, workspaceMigrations);
  try {
    await verify(async sql => database.prepare(sql).all());
  } finally {
    database.close();
  }
});

test("PostgreSQL upgrades existing project visibility, module preferences and custom roles", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  const previous = await openPostgres(url, before);
  try {
    for (const sql of seed) await previous.pool.query(sql);
  } finally {
    await previous.close();
  }
  const database = await openPostgres(url, workspaceMigrations);
  try {
    await verify(async sql => (await database.pool.query(sql)).rows);
  } finally {
    await database.close();
  }
});
