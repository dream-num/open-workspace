import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPlatformRepositoryContract } from "@open-workspace/identity-server/chat-platform-testing";
import { openWorkspaceDatabase, databaseKinds } from "./open.ts";
import { startTestPostgres } from "./testing/postgres.ts";

for (const engine of databaseKinds) {
  chatPlatformRepositoryContract(engine, async t => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-chat-platforms-"));
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    const db = await openWorkspaceDatabase(engine, { directory, url: await postgres?.database() });
    t.after(async () => { await db.close(); await postgres?.stop(); await rm(directory, { recursive: true, force: true }); });
    for (const id of ["ada", "grace"]) await db.accounts.putUser({ id, name: id }, 10);
    await db.organization.putOrganization({ id: "second", name: "Second", joinPolicy: "invitation", createdAt: 10, createdBy: "ada" });
    return db.chatPlatforms;
  });
}
