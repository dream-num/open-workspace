import { after } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keptConnectionsContract } from "@open-workspace/server-core/kept-connections/testing";
import { databaseKinds, openWorkspaceDatabase } from "./open.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

/*
 * BR6: the keeper's scenarios on the cluster's lease table of both databases: one holder per connection, a clean stop,
 * a holder paused or killed that never gives its lease back, a renewal that throws, and each process's share.
 */
const closing: (() => Promise<void>)[] = [];
after(async () => { for (const close of closing.reverse()) await close(); });

for (const engine of databaseKinds) {
  keptConnectionsContract(engine, async () => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-kept-"));
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    const db = await openWorkspaceDatabase(engine, { directory, url: await postgres?.database() });
    closing.push(async () => { await db.close(); await postgres?.stop(); removeTestDirectory(directory); });
    return db.cluster;
  });
}
