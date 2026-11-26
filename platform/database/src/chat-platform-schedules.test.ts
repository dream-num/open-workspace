import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platformScheduleRepositoryContract } from "@open-workspace/identity-server/chat-platform-schedules-testing";
import { openWorkspaceDatabase, databaseKinds } from "./open.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

for (const engine of databaseKinds) {
  platformScheduleRepositoryContract(engine, async t => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-schedules-"));
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const db = await openWorkspaceDatabase(engine, { directory, url: await pg?.database() });
    t.after(async () => { await db.close(); await pg?.stop(); removeTestDirectory(directory); });
    await db.accounts.putUser({ id: "owner", name: "Owner" }, 1);
    await db.organization.putOrganization({ id: "other", name: "Other", joinPolicy: "invitation", createdAt: 1, createdBy: "owner" });
    for (const [workspace, id] of [["default", "reporter"], ["other", "other-reporter"]]) {
      await db.apps.createServiceAccount({ id, workspace, name: id, purpose: "Reports", responsible: "owner", scopes: ["read"],
        grantId: id + "-grant", state: "active", version: 1, createdBy: "owner", createdAt: 1 });
    }
    await db.chatPlatforms.create({ id: "bot", workspace: "default", platform: "test-chat", installation: "team", appName: "Reports",
      state: "pending", createdAt: 1, updatedAt: 1, createdBy: "owner" });
    return { store: db.platformSchedules, removeInstallation: () => db.chatPlatforms.remove("default", "bot") };
  });
}
