import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { clusterRepositoryContract } from "@open-workspace/server-core/cluster/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteCluster } from "./cluster.ts";
import { openDatabase } from "./database.ts";

/* The cluster in SQLite keeps the contract its memory store keeps. */
const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

clusterRepositoryContract("sqlite", () => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-cluster-"));
  directories.push(directory);
  return sqliteCluster(openDatabase(directory, workspaceMigrations));
});
