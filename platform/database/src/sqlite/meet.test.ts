import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { meetRepositoryContract } from "@open-workspace/meet-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteMeet } from "./meet.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

meetRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-meet-"));
  directories.push(directory);
  return sqliteMeet(openDatabase(directory, workspaceMigrations));
});
