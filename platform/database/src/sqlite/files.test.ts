import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { filesRepositoryContract } from "@open-workspace/drive-server/testing";
import { driveMigrations } from "../schema/drive.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteFiles } from "./files.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

filesRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-files-"));
  directories.push(directory);
  const database = openDatabase(directory, workspaceMigrations);
  database.exec("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return sqliteFiles(database);
});

test("sqlite: W15 registers legacy projects without changing files or content", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-drive-migration-"));
  directories.push(directory);
  // Every step but W15's, so that the repository of this release writes the rows W15 then finds.
  const original = openDatabase(directory, workspaceMigrations.filter(({ id }) => id !== driveMigrations[0].id));
  try {
    const legacy = sqliteFiles(original);
    await legacy.put("default", "ada", { id: "team", name: "Project", kind: "project", parentId: null, createdAt: 1, modifiedAt: 2 });
    await legacy.put("default", "grace", { id: "sheet", name: "Budget", kind: "sheet", parentId: "team", createdAt: 1, modifiedAt: 2 });
    await legacy.putContent("default", "sheet", { kind: "snapshot", body: "{}" });
    await legacy.put("default", "ada", { id: "transferred", name: "Transferred", kind: "project", parentId: null, createdAt: 3, modifiedAt: 3 });
    await legacy.setOwner("default", "transferred", "grace");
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
      { id: "sheet", parentId: "team" }, { id: "team", parentId: null }, { id: "transferred", parentId: null },
    ]);
    assert.equal((await files.content("default", "sheet"))?.body, "{}");
  } finally {
    migrated.close();
  }
});
