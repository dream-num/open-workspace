import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPlatformRepositoryContract } from "@open-workspace/identity-server/chat-platform-testing";
import { openWorkspaceDatabase, databaseKinds } from "./open.ts";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

for (const engine of databaseKinds) {
  async function open(t: TestContext) {
    const directory = await mkdtemp(join(tmpdir(), "workspace-chat-platforms-"));
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    const db = await openWorkspaceDatabase(engine, { directory, url: await postgres?.database() });
    t.after(async () => { await db.close(); await postgres?.stop(); removeTestDirectory(directory); });
    for (const id of ["ada", "grace"]) await db.accounts.putUser({ id, name: id }, 10);
    await db.organization.putOrganization({ id: "second", name: "Second", joinPolicy: "invitation", createdAt: 10, createdBy: "ada" });
    return db;
  }
  chatPlatformRepositoryContract(engine, async t => (await open(t)).chatPlatforms);

  test(`${engine}: moving an installation's credentials to the map removes the secrets its two old references named`, async t => {
    // As a database stood before migration 257: an installation holding a signing secret and a bot token by
    // reference, one without, and a secret of someone else's.
    const before = workspaceMigrations.filter((step) => step.id < 257);
    const seed = [
      "INSERT INTO chat_platform_installations (id, workspace_id, platform, installation, signing_ref, token_ref, state, created_by, created_at, updated_at) VALUES ('held', 'default', 'slack', 'T1', 'secret:signing-1', 'secret:token-1', 'active', 'ada', 10, 10)",
      "INSERT INTO chat_platform_installations (id, workspace_id, platform, installation, state, created_by, created_at, updated_at) VALUES ('bare', 'default', 'slack', 'T2', 'pending', 'ada', 10, 10)",
      ...["signing-1", "token-1", "model-key"].map((id) => `INSERT INTO secrets (id, sealed, version, changed_at) VALUES ('${id}', 'sealed', 1, 10)`),
    ];
    let left: string[];
    if (engine === "sqlite") {
      const directory = await mkdtemp(join(tmpdir(), "workspace-chat-credentials-"));
      t.after(() => removeTestDirectory(directory));
      const old = openDatabase(directory, before);
      for (const statement of seed) old.exec(statement);
      old.close();
      const migrated = openDatabase(directory, workspaceMigrations);
      left = (migrated.prepare("SELECT id FROM secrets ORDER BY id").all() as { id: string }[]).map((row) => row.id);
      assert.deepEqual((migrated.prepare("SELECT id, credentials FROM chat_platform_installations ORDER BY id").all()), [{ id: "bare", credentials: "{}" }, { id: "held", credentials: "{}" }]);
      migrated.close();
    } else {
      const postgres = await startTestPostgres();
      t.after(() => postgres.stop());
      const url = await postgres.database();
      const old = await openPostgres(url, before);
      for (const statement of seed) await old.pool.query(statement);
      await old.close();
      const migrated = await openPostgres(url, workspaceMigrations);
      left = (await migrated.pool.query<{ id: string }>("SELECT id FROM secrets ORDER BY id")).rows.map((row) => row.id);
      assert.deepEqual((await migrated.pool.query("SELECT id, credentials FROM chat_platform_installations ORDER BY id")).rows, [{ id: "bare", credentials: "{}" }, { id: "held", credentials: "{}" }]);
      await migrated.close();
    }
    assert.deepEqual(left, ["model-key"]);
  });

  test(`${engine}: installation grants and their speaker and delivery bindings share the chat transaction`, async t => {
    const { apps, chatPlatforms: chat, platformGrants: grants } = await open(t);
    const speaker = { platform: "test-chat", workspace: "team", user: "speaker" };
    const row = { id: "first", appName: "Bot", platform: speaker.platform, installation: speaker.workspace, workspace: "default",
      state: "active" as const, credentials: {}, createdAt: 10, updatedAt: 10, createdBy: "ada" };
    const hash = "a".repeat(64);
    async function provision(store: typeof chat) {
      assert.ok(await store.create(row));
      await apps.putClient({ id: row.id, name: row.appName, redirectUris: [], createdAt: 10 });
    }
    await assert.rejects(chat.atomically(async store => { await provision(store); throw new Error("rollback"); }), /rollback/);
    assert.equal(await apps.client(row.id), undefined);
    await chat.atomically(provision);
    await chat.atomically(async store => {
      await store.issueLinkAddress(hash, { organization: "default", speaker, expiresAt: 100 });
      await grants.bindAddress(hash, row.id);
      await apps.putGrant({ id: "grant", clientId: row.id, userId: "ada", workspace: "default", scopes: ["write"], createdAt: 10 });
      await apps.putGrantItem({ id: "reply-item", grant: "grant", acts: ["reply"], resource: { kind: "identity.app", id: row.id },
        confirm: false, source: "consent", grantedBy: "ada", createdAt: 10 });
      for (const user of ["speaker", "another"]) {
        await store.createLink("default", { ...speaker, user }, "ada", 10);
        await grants.bindLink("default", { ...speaker, user }, "grant", "reply-item");
      }
      await store.claim({ installationId: row.id, deliveryId: "delivery", state: "handed", outcome: "mention", receivedAt: 15 });
      await grants.bindDelivery(row.id, "delivery", "reply-item");
    });
    assert.equal(await grants.addressInstallation("second", hash), undefined);
    assert.equal(await grants.linkedGrant("second", speaker, row.id), undefined);
    assert.equal(await grants.linkedGrant("default", speaker, "different-installation"), undefined);
    assert.deepEqual(await grants.linkedGrant("default", speaker, row.id), { account: "ada", grant: "grant", item: "reply-item" });
    assert.equal((await grants.deliveryItem(row.id, "delivery"))?.id, "reply-item");
    // A person's choice to post the answer their agent kept for them is kept once (migration 274).
    assert.equal(await grants.postChosen(row.id, "delivery"), false);
    assert.equal(await grants.choosePost(row.id, "delivery", 20), true);
    assert.equal(await grants.choosePost(row.id, "delivery", 21), false);
    assert.equal(await grants.postChosen(row.id, "delivery"), true);
    assert.equal(await grants.choosePost(row.id, "another-delivery", 20), false);
    await chat.atomically(async () => { await grants.unbindLink("default", speaker); });
    assert.equal(await grants.linkedGrant("default", { ...speaker, user: "another" }, row.id), undefined);
    await chat.atomically(store => store.remove("default", row.id));
    assert.equal(await apps.client(row.id), undefined);
    assert.equal(await apps.grant("grant"), undefined);
    assert.equal(await grants.addressInstallation("default", hash), undefined);
    assert.equal(await grants.deliveryItem(row.id, "delivery"), undefined);
  });
}
