import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ChatTargetRepository, StoredTarget } from "./chat-targets-repository.ts";

/** What both databases must do alike with chat targets (BR2). `bot` is an installation of `default`, `other-bot` one of `other`. */
export function chatTargetRepositoryContract(engine: string, open: (t: TestContext) => Promise<{ store: ChatTargetRepository; removeInstallation(): Promise<void> }>) {
  test(`${engine}: chat targets keep one name and one address per organization and go with their installation`, async t => {
    const { store, removeInstallation } = await open(t);
    const webhook: StoredTarget = { id: "hook", workspace: "default", platform: "feishu", connection: "webhook", kind: "conversation", name: "Sales",
      secrets: { address: { ref: "secret:hook" } }, addressKey: "key-of-the-address", audience: { who: "everyone" }, createdBy: "owner", createdAt: 1, updatedAt: 1 };
    const app: StoredTarget = { id: "channel", workspace: "default", platform: "test-chat", connection: "app", kind: "conversation", installation: "bot",
      conversation: "C0001", workspaceName: "Univer", name: "#sales", secrets: {}, audience: { who: "groups", groups: ["sales"] }, createdBy: "owner", createdAt: 2, updatedAt: 2 };
    assert.equal(await store.create(webhook, "feishu · sales"), true);
    assert.equal(await store.create({ ...webhook, id: "again" }, "feishu · sales"), false);
    // One address is one target of an organization, whatever it is called; another organization may have it too.
    assert.equal(await store.create({ ...webhook, id: "same-address" }, "feishu · sales twice"), false);
    const second = { ...webhook, id: "second", addressKey: "key-of-another-address", name: "Support" };
    assert.equal(await store.create(second, "feishu · support"), true);
    assert.equal(await store.update({ ...second, addressKey: webhook.addressKey }, "feishu · support"), false, "an address another target has is refused");
    assert.equal(await store.remove("default", "second"), true);
    assert.equal(await store.create(app, "univer test-chat · #sales"), true);
    assert.equal(await store.create({ ...app, id: "same-conversation" }, "univer test-chat · #sales 2"), false);
    // An app's target belongs to its installation's organization.
    assert.equal(await store.create({ ...app, id: "elsewhere", workspace: "other", conversation: "C0002" }, "x"), false);
    assert.deepEqual((await store.list("default")).map(row => row.id), ["hook", "channel"]);
    assert.deepEqual(await store.get("default", "channel"), app);
    assert.equal(await store.get("other", "channel"), undefined);
    const tested = { ...webhook, name: "Sales team", tested: { at: 3, sent: false, why: "removed" as const, reason: "Removed." }, updatedAt: 3 };
    assert.equal(await store.update(tested, "univer test-chat · #sales"), false);
    await assert.rejects(store.atomically(async tx => {
      assert.equal(await tx.update(tested, "feishu · sales team"), true);
      throw new Error("roll back");
    }), /roll back/);
    assert.equal((await store.get("default", "hook"))?.name, "Sales");
    assert.equal(await store.update(tested, "feishu · sales team"), true);
    assert.deepEqual(await store.get("default", "hook"), tested);
    assert.equal(await store.remove("other", "hook"), false);
    assert.equal(await store.remove("default", "hook"), true);
    assert.equal(await store.remove("default", "hook"), false);
    await removeInstallation();
    assert.deepEqual(await store.list("default"), []);
  });
}
