import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delegationRepositoryContract } from "@open-workspace/identity-server/delegations-testing";
import { openWorkspaceDatabase, databaseKinds, type WorkspaceDatabase } from "./open.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";

for (const engine of databaseKinds) {
  delegationRepositoryContract(engine, async t => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-delegations-"));
    let pg: TestPostgres | undefined;
    let db: WorkspaceDatabase;
    try {
      pg = engine === "postgres" ? await startTestPostgres() : undefined;
      db = await openWorkspaceDatabase(engine, { directory, url: await pg?.database() });
      t.after(() => db.close());
    } finally {
      if (pg) t.after(pg.stop);
      t.after(() => removeTestDirectory(directory));
    }
    await db.accounts.putUser({ id: "owner", name: "Owner" }, 1);
    await db.organization.putOrganization({ id: "other", name: "Other", joinPolicy: "invitation", createdAt: 1, createdBy: "owner" });
    return db.apps.delegations!;
  });
}
