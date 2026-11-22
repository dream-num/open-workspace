import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { recordingRepositoryContract } from "@open-workspace/recording-server/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteRecording } from "./recording.ts";

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

recordingRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-recording-"));
  directories.push(directory);
  return sqliteRecording(openDatabase(directory, workspaceMigrations));
});
