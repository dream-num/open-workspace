import { legacyFiles } from "../testing/legacy-files.ts";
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
