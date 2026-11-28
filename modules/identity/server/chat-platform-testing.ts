import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ChatPlatformRepository, StoredChatDelivery, StoredConnection, StoredInstallation } from "./chat-platform-repository.ts";

export function chatPlatformRepositoryContract(engine: string, open: (t: TestContext) => Promise<ChatPlatformRepository>) {
  test(`${engine}: chat installations scope concurrent claims, rollback and expiry`, async t => {
    const repo = await open(t);
    const installation: StoredInstallation = { id: "first", appName: "Test", installation: "test-team", platform: "test-chat", workspace: "default",
      state: "pending", botUserId: "test-bot", credentials: {}, createdBy: "test-admin", createdAt: 10, updatedAt: 10 };
    assert.ok(await repo.create(installation));
    assert.equal(await repo.create({ ...installation, id: "second" }), false);
    assert.equal(await repo.installation("elsewhere", "first"), undefined);
    // Credentials are kept by the ids a connector declares: a secret by its reference, any other value as it is.
    assert.deepEqual((await repo.installation("default", "first"))?.credentials, {});
    const credentials = { appId: { value: "test-public-id" }, appSecret: { ref: "secret:test-reference" } };
    await repo.update({ ...installation, credentials, updatedAt: 11 });
    assert.deepEqual((await repo.installation("default", "first"))?.credentials, credentials);
    assert.deepEqual((await repo.destination("test-chat", "test-team"))?.credentials, credentials);
    assert.deepEqual((await repo.installations("default")).map(row => row.credentials), [credentials]);
    // An installation kept under a placeholder takes its platform's id once it is known, and is found by it.
    await repo.update({ ...installation, installation: "test-public-id", credentials, updatedAt: 12 });
    assert.equal(await repo.destination("test-chat", "test-team"), undefined);
    assert.equal((await repo.destination("test-chat", "test-public-id"))?.id, "first");
    await repo.update({ ...installation, credentials, updatedAt: 13 });
    // The platform's organization a first verified post named is kept, and forgotten with the installation's id.
    assert.equal((await repo.installation("default", "first"))?.tenant, undefined);
    await repo.update({ ...installation, credentials, tenant: "test-tenant", updatedAt: 13 });
    assert.equal((await repo.destination("test-chat", "test-team"))?.tenant, "test-tenant");
    await repo.update({ ...installation, credentials, updatedAt: 13 });
    assert.equal((await repo.installation("default", "first"))?.tenant, undefined);
    const row: StoredChatDelivery = { installationId: installation.id, deliveryId: "delivery", receivedAt: 100, state: "ignored", outcome: "from_a_bot" };
    assert.deepEqual((await Promise.all([repo.claim(row), repo.claim(row)])).sort(), [false, true]);
    assert.ok(await repo.create({ ...installation, id: "second", installation: "another-team" }));
    assert.ok(await repo.claim({ ...row, installationId: "second" }));
    await assert.rejects(repo.atomically(async store => { await store.claim({ ...row, deliveryId: "aborted" }); throw new Error("rollback"); }));
    assert.equal(await repo.delivery("first", "aborted"), undefined);
    assert.deepEqual(await repo.workspacesWithDeliveries(), ["default"]);
    await repo.purge("elsewhere", 101);
    await repo.purge("default", 100);
    assert.deepEqual(await repo.delivery("first", "delivery"), row);
    await repo.remove("default", "second");
    assert.equal(await repo.delivery("second", "delivery"), undefined);
    await repo.purge("default", 101);
    assert.deepEqual(await repo.workspacesWithDeliveries(), []);
  });

  test(`${engine}: a signature that covers its time alone is taken once per installation and purged with the deliveries`, async t => {
    const repo = await open(t);
    const installation: StoredInstallation = { id: "first", appName: "Test", installation: "test-robot", platform: "test-chat", workspace: "default",
      state: "active", botUserId: "test-robot", credentials: {}, createdBy: "test-admin", createdAt: 10, updatedAt: 10 };
    assert.ok(await repo.create(installation));
    assert.ok(await repo.create({ ...installation, id: "second", installation: "another-robot" }));
    const hash = "b".repeat(64);
    assert.deepEqual((await Promise.all([repo.takeSignature("first", hash, 100), repo.takeSignature("first", hash, 100)])).sort(), [false, true]);
    // Another installation has signatures of its own.
    assert.ok(await repo.takeSignature("second", hash, 100));
    await assert.rejects(repo.atomically(async store => { assert.ok(await store.takeSignature("first", "c".repeat(64), 100)); throw new Error("rollback"); }));
    assert.ok(await repo.takeSignature("first", "c".repeat(64), 100));
    // A signature alone keeps its organization in the purge.
    assert.deepEqual(await repo.workspacesWithDeliveries(), ["default"]);
    await repo.purge("elsewhere", 101);
    await repo.purge("default", 100);
    assert.equal(await repo.takeSignature("first", hash, 150), false);
    await repo.purge("default", 101);
    assert.deepEqual(await repo.workspacesWithDeliveries(), []);
    assert.ok(await repo.takeSignature("first", hash, 200));
    await repo.remove("default", "first");
    await repo.purge("default", 201);
    assert.deepEqual(await repo.workspacesWithDeliveries(), []);
  });

  test(`${engine}: a kept connection is written by its holder alone, and goes with its installation`, async t => {
    const repo = await open(t);
    const installation: StoredInstallation = { id: "kept", appName: "Test", installation: "test-app", platform: "test-kept", workspace: "default",
      state: "active", botUserId: "test-bot", credentials: {}, createdBy: "test-admin", createdAt: 10, updatedAt: 10 };
    assert.ok(await repo.create(installation));
    assert.ok(await repo.create({ ...installation, id: "paused", installation: "test-paused", state: "off" }));
    assert.ok(await repo.create({ ...installation, id: "unnamed", installation: "pending:unnamed", state: "pending" }));
    assert.ok(await repo.create({ ...installation, id: "other", platform: "test-chat" }));
    assert.deepEqual((await repo.activeOn(["test-kept"])).map(row => row.id), ["kept"]);
    assert.deepEqual((await repo.activeOn(["test-kept", "test-chat"])).map(row => row.id).sort(), ["kept", "other"]);
    assert.deepEqual(await repo.activeOn([]), []);
    assert.equal(await repo.connection("kept"), undefined);
    const held = await repo.holdConnection("kept", "one", 100, 20);
    assert.deepEqual(held, { installationId: "kept", holder: "one", fence: 100, state: "reconnecting", reason: "starting", since: 20, updatedAt: 20 });
    const { reason: _starting, ...starting } = held!;
    const connected: StoredConnection = { ...starting, state: "connected", since: 21, resume: '{"session":"s"}', notes: ["public_bot"], updatedAt: 21 };
    assert.ok(await repo.setConnection(connected));
    assert.deepEqual(await repo.connection("kept"), connected);
    // Another holder takes it over under a later fence and keeps what it resumes from; the one before can no longer write.
    const taken = await repo.holdConnection("kept", "two", 200, 30);
    assert.deepEqual(taken, { installationId: "kept", holder: "two", fence: 200, state: "reconnecting", reason: "starting", since: 30, resume: '{"session":"s"}', notes: ["public_bot"], updatedAt: 30 });
    assert.equal(await repo.setConnection({ ...connected, resume: "stale", updatedAt: 31 }), false);
    // A holder whose lease was taken over cannot take the row back, even under its own name.
    assert.equal(await repo.holdConnection("kept", "one", 100, 32), undefined);
    assert.equal((await repo.connection("kept"))?.holder, "two");
    assert.equal(await repo.setConnection({ ...taken!, fence: 100, updatedAt: 33 }), false, "the same holder under an older fence writes nothing");
    assert.ok(await repo.setConnection({ ...taken!, resume: undefined, notes: undefined, updatedAt: 34 }));
    assert.equal((await repo.connection("kept"))?.resume, undefined);
    assert.equal((await repo.connection("kept"))?.notes, undefined);
    await repo.remove("default", "kept");
    assert.equal(await repo.connection("kept"), undefined);
  });

  test(`${engine}: speaker links and one-time addresses are scoped to one organization and one speaker`, async t => {
    const repo = await open(t);
    const org = "default", speaker = { platform: "slack", workspace: "team", user: "U" };
    const other = { ...speaker, user: "V" };
    const hash = "a".repeat(64);
    const address = { organization: org, speaker, expiresAt: 600_000 };
    await assert.rejects(repo.issueLinkAddress("raw-token", address));
    assert.equal(await repo.issueLinkAddress(hash, address), true);
    assert.equal(await repo.issueLinkAddress(hash, { ...address, speaker: other }), false);
    assert.deepEqual(await repo.linkAddress(org, hash, 599_999), address);
    assert.equal(await repo.linkAddress("second", hash, 0), undefined);
    assert.equal(await repo.linkAddress(org, hash, 600_000), undefined);
    assert.equal(await repo.takeLinkAddress(org, speaker, hash, 600_000), false);
    assert.equal(await repo.takeLinkAddress("second", speaker, hash, 0), false);
    assert.equal(await repo.takeLinkAddress(org, other, hash, 0), false);
    assert.equal(await repo.takeLinkAddress(org, { ...speaker, workspace: "other-team" }, hash, 0), false);
    await assert.rejects(repo.atomically(async store => {
      assert.ok(await store.takeLinkAddress(org, speaker, hash, 10));
      assert.ok(await store.createLink(org, speaker, "ada", 10));
      throw new Error("roll back confirmation");
    }), /roll back confirmation/);
    const confirm = () => repo.atomically(async store => {
      if (!await store.takeLinkAddress(org, speaker, hash, 10)) return false;
      return store.createLink(org, speaker, "ada", 10);
    });
    assert.deepEqual((await Promise.all([confirm(), confirm()])).sort(), [false, true]);
    assert.equal(await repo.linkAddress(org, hash, 11), undefined);
    assert.equal(await repo.createLink(org, speaker, "grace", 11), false);
    assert.equal(await repo.useLink("second", speaker, 11), undefined);
    assert.ok(await repo.createLink(org, other, "grace", 11));
    assert.ok(await repo.createLink("second", speaker, "grace", 11));
    const used = await repo.useLink(org, speaker, 12);
    assert.deepEqual(used, { organization: org, speaker, account: "ada", linkedAt: 10, lastUsedAt: 12 });
    assert.deepEqual(await repo.links(org, "ada"), [used]);
    assert.equal((await repo.useLink(org, other, 12))?.account, "grace");
    assert.equal((await repo.links(org)).length, 2);
    assert.equal(await repo.revokeLink(org, speaker, "grace", 13), false);
    assert.ok(await repo.revokeLink(org, speaker, "ada", 13));
    assert.equal((await repo.links(org, "ada"))[0].revokedAt, 13);
    assert.equal(await repo.useLink(org, speaker, 14), undefined);
    assert.equal((await repo.useLink("second", speaker, 14))?.account, "grace");
    assert.ok(await repo.createLink(org, speaker, "grace", 15));
    assert.deepEqual(await repo.links(org, "ada"), []);
  });
}
