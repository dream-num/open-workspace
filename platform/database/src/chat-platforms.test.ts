import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPlatformRepositoryContract } from "@open-workspace/identity-server/chat-platform-testing";
import { openWorkspaceDatabase, databaseKinds } from "./open.ts";
import { startTestPostgres } from "./testing/postgres.ts";

for (const engine of databaseKinds) {
  async function open(t: TestContext) {
    const directory = await mkdtemp(join(tmpdir(), "workspace-chat-platforms-"));
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    const db = await openWorkspaceDatabase(engine, { directory, url: await postgres?.database() });
    t.after(async () => { await db.close(); await postgres?.stop(); await rm(directory, { recursive: true, force: true }); });
    for (const id of ["ada", "grace"]) await db.accounts.putUser({ id, name: id }, 10);
    await db.organization.putOrganization({ id: "second", name: "Second", joinPolicy: "invitation", createdAt: 10, createdBy: "ada" });
    return db;
  }
  chatPlatformRepositoryContract(engine, async t => (await open(t)).chatPlatforms);

  test(`${engine}: installation grants and their speaker and delivery bindings share the chat transaction`, async t => {
    const { apps, chatPlatforms: chat, platformGrants: grants } = await open(t);
    const speaker = { platform: "test-chat", workspace: "team", user: "speaker" };
    const row = { id: "first", appName: "Bot", platform: speaker.platform, installation: speaker.workspace, workspace: "default",
      state: "active" as const, createdAt: 10, updatedAt: 10, createdBy: "ada" };
    const hash = "a".repeat(64);
    const details = [{ type: "open_workspace_grant" as const, resource: { kind: "drive.file", id: "example" }, actions: ["read"] }];
    async function provision(store: typeof chat) {
      assert.ok(await store.create(row));
      await apps.putClient({ id: row.id, name: row.appName, redirectUris: [], createdAt: 10 });
      await grants.setDetails(row.id, details);
    }
    await assert.rejects(chat.atomically(async store => { await provision(store); throw new Error("rollback"); }), /rollback/);
    assert.equal(await apps.client(row.id), undefined);
    await chat.atomically(provision);
    await chat.atomically(async store => {
      await store.issueLinkAddress(hash, { organization: "default", speaker, expiresAt: 100 });
      await grants.bindAddress(hash, row.id);
      await apps.putGrant({ id: "grant", clientId: row.id, userId: "ada", workspace: "default", scopes: ["write"], createdAt: 10 });
      for (const user of ["speaker", "another"]) {
        await store.createLink("default", { ...speaker, user }, "ada", 10);
        await grants.bindLink("default", { ...speaker, user }, "grant");
      }
      await store.claim({ installationId: row.id, deliveryId: "delivery", state: "handed", outcome: "mention", receivedAt: 15 });
      await grants.bindDelivery(row.id, "delivery", "grant");
    });
    assert.deepEqual(await grants.details("default", row.id), details);
    assert.equal(await grants.details("second", row.id), undefined);
    assert.equal(await grants.addressInstallation("second", hash), undefined);
    assert.equal(await grants.linkedGrant("second", speaker, row.id), undefined);
    assert.equal(await grants.linkedGrant("default", speaker, "different-installation"), undefined);
    assert.deepEqual(await grants.linkedGrant("default", speaker, row.id), { account: "ada", grant: "grant" });
    assert.equal(await grants.deliveryGrant(row.id, "delivery"), "grant");
    await chat.atomically(async () => { await grants.unbindLink("default", speaker); });
    assert.equal(await grants.linkedGrant("default", { ...speaker, user: "another" }, row.id), undefined);
    await chat.atomically(store => store.remove("default", row.id));
    assert.equal(await apps.client(row.id), undefined);
    assert.equal(await apps.grant("grant"), undefined);
    assert.equal(await grants.addressInstallation("default", hash), undefined);
    assert.equal(await grants.deliveryGrant(row.id, "delivery"), undefined);
  });
}
