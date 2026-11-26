import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ChatPlatformRepository, StoredChatDelivery, StoredInstallation } from "./chat-platform-repository.ts";

export function chatPlatformRepositoryContract(engine: string, open: (t: TestContext) => Promise<ChatPlatformRepository>) {
  test(`${engine}: chat installations scope concurrent claims, rollback and expiry`, async t => {
    const repo = await open(t);
    const installation: StoredInstallation = { id: "first", installation: "test-team", platform: "test-chat", workspace: "default",
      state: "pending", botUserId: "test-bot", createdBy: "test-admin", createdAt: 10, updatedAt: 10 };
    assert.ok(await repo.create(installation));
    assert.equal(await repo.create({ ...installation, id: "second" }), false);
    assert.equal(await repo.installation("elsewhere", "first"), undefined);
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
}
