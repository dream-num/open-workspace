import { legacyFiles } from "../testing/legacy-files.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { filesRepositoryContract } from "@open-workspace/drive-server/testing";
import { driveMigrations } from "../schema/drive.ts";
import { catalogQuery, readerCatalogQuery } from "../schema/files.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { openTestDatabase } from "../testing/sqlite.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteFiles } from "./files.ts";

filesRepositoryContract("sqlite", () => {
  const database = openTestDatabase("workspace-files-");
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteFiles(database);
});

test("sqlite: a catalog page looks up each related file and folder by key", () => {
  const database = openTestDatabase("workspace-catalog-");
  const plans = [
    { sql: catalogQuery("?1", "SELECT value FROM json_each(?2)"), values: ["default", '["file"]'] },
    { sql: readerCatalogQuery("?1", "?2", "SELECT value FROM json_each(?3)"), values: ["default", "ada", '["folder"]'] },
  ];
  for (const { sql, values } of plans) {
    const plan = database.prepare("EXPLAIN QUERY PLAN " + sql).all(...values) as { detail: string }[];
    const steps = plan.map(row => row.detail).join("\n");
    assert.match(steps, /SEARCH files .*workspace_id=\? AND id=\?/);
    assert.match(steps, /SEARCH f .*workspace_id=\? AND id=\?/);
    if (values.length === 3) assert.match(steps, /SEARCH f .*workspace_id=\? AND parent_id=\?/);
  }
});

test("sqlite: W15 registers legacy projects without changing files or content", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-drive-migration-"));
  context.after(() => removeTestDirectory(directory));
  const original = openDatabase(directory, workspaceMigrations.filter(({ id }) => id < driveMigrations[0].id));
  try {
    original.exec(legacyFiles);
  } finally {
    original.close();
  }
  const migrated = openDatabase(directory, workspaceMigrations);
  try {
    const files = sqliteFiles(migrated);
    const ada = await files.teamDrives("default", "ada");
    const grace = await files.teamDrives("default", "grace");
    assert.equal(ada.find(({ id }) => id === "team")?.role, "manager");
    assert.equal(ada.find(({ id }) => id === "transferred")?.role, undefined);
    assert.equal(grace.find(({ id }) => id === "transferred")?.role, "manager");
    assert.deepEqual((await files.catalog("default")).map(({ id, parentId }) => ({ id, parentId })), [
      { id: "sheet", parentId: "team" }, { id: "team", parentId: null }, { id: "transferred", parentId: null }, { id: "upload", parentId: "team" },
    ]);
    assert.equal((await files.content("default", "sheet"))?.body, "{}");
    const upload = await files.content("default", "upload");
    assert.equal(upload?.mediaType, "text/plain");
    assert.equal(upload?.blob, undefined);
    assert.deepEqual(await files.referencedBlobs(["upload"]), ["upload"]);
  } finally {
    migrated.close();
  }
});
