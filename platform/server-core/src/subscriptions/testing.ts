import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeliveryRecord, SubscriptionRecord, SubscriptionRepository } from "./repository.ts";

/* What every store of subscriptions does, run against each (memory here, both databases in platform/database). */

export const subscription = (id: string, change: Partial<SubscriptionRecord> = {}): SubscriptionRecord => ({
  id, workspace: "default", kind: "subscription", address: "https://hooks.example.com/in", types: ["files.file.created"],
  state: "active", owner: { kind: "app", user: { id: "ada", name: "Ada" }, app: { client: "c1", name: "Ada's sync", grant: "g1" } },
  secret: "sealed", failures: 0, createdAt: 1, updatedAt: 1, ...change,
});
const delivery = (id: string, change: Partial<DeliveryRecord> = {}): DeliveryRecord => ({
  id, subscription: "s1", workspace: "default", event: `e-${id}`, type: "files.file.created", attempt: 1, at: 10, outcome: "delivered", status: 204, durationMs: 12, ...change,
});

export function subscriptionRepositoryContract(name: string, make: () => SubscriptionRepository | Promise<SubscriptionRepository>) {
  test(`${name}: subscriptions are kept as made, found by owner, state, kind and resource, and changed field by field`, async () => {
    const store = await make();
    const full = subscription("s1", {
      resource: { type: "drive.file", id: "folder" }, description: "New files", types: ["files.file.created", "files.*"],
      paused: { reason: "asked", message: "Paused by Ada.", at: 3 }, state: "paused", previousSecret: "old", previousUntil: 9, deliveredAt: 4, failedAt: 5, failures: 2,
    });
    await store.add(full);
    await store.add(subscription("s2", { createdAt: 2, owner: { kind: "administrator", user: { id: "hedy", name: "Hedy" }, role: "admin" } }));
    await store.add(subscription("s3", { createdAt: 3, kind: "callback", resource: { type: "workspace.task", id: "t1" }, types: ["workspace.task.completed"] }));
    await store.add(subscription("s4", { createdAt: 4, workspace: "other" }));
    assert.deepEqual(await store.get("s1"), full);
    assert.equal(await store.get("none"), undefined);
    assert.deepEqual((await store.list({ workspace: "default", limit: 10 })).map((entry) => entry.id), ["s3", "s2", "s1"]);
    assert.deepEqual((await store.list({ workspace: "default", limit: 10, before: "s3" })).map((entry) => entry.id), ["s2", "s1"]);
    assert.deepEqual((await store.list({ workspace: "default", limit: 1, before: "s2" })).map((entry) => entry.id), ["s1"]);
    assert.deepEqual((await store.list({ workspace: "default", owner: "grant:g1", limit: 10 })).map((entry) => entry.id), ["s3", "s1"]);
    assert.deepEqual((await store.list({ workspace: "default", owner: "person:hedy", limit: 10 })).map((entry) => entry.id), ["s2"]);
    assert.deepEqual((await store.list({ workspace: "default", kind: "subscription", state: "active", limit: 10 })).map((entry) => entry.id), ["s2"]);
    assert.deepEqual((await store.active("default")).map((entry) => entry.id), ["s3", "s2"]);
    assert.equal((await store.byResource("default", "callback", { type: "workspace.task", id: "t1" }))?.id, "s3");
    assert.equal(await store.byResource("default", "subscription", { type: "workspace.task", id: "t1" }), undefined);
    assert.deepEqual([await store.count("default", "grant:g1", "subscription"), await store.count("default", "grant:g1", "callback")], [1, 1]);

    const changed = await store.change("s1", { state: "active", paused: null, resource: null, description: null, previousSecret: null, previousUntil: null, address: "https://other.example.com/", updatedAt: 7 });
    const { paused: _paused, resource: _resource, description: _description, previousSecret: _previous, previousUntil: _until, ...rest } = full;
    assert.deepEqual(changed, { ...rest, state: "active", address: "https://other.example.com/", updatedAt: 7 });
    assert.deepEqual(await store.get("s1"), changed);
    assert.deepEqual((await store.change("s1", { types: ["*"], resource: { type: "drive.file", id: "f2" }, secret: "new", previousSecret: "sealed", previousUntil: 20 }))?.resource, { type: "drive.file", id: "f2" });
    assert.equal(await store.change("none", { state: "paused" }), undefined);
  });

  test(`${name}: attempts are counted one at a time, and a subscription goes with its log`, async () => {
    const store = await make();
    await store.add(subscription("s1"));
    await Promise.all([store.attempted("s1", { delivered: false, at: 5 }), store.attempted("s1", { delivered: false, at: 6 })]);
    assert.equal((await store.get("s1"))?.failures, 2, "two failures at once are both counted");
    const after = await store.attempted("s1", { delivered: true, at: 7 });
    assert.deepEqual([after?.failures, after?.deliveredAt], [0, 7]);
    assert.equal((await store.get("s1"))?.failedAt !== undefined, true);

    const { status: _none, ...unansweredDelivery } = delivery("d3", { at: 30, test: true, outcome: "failed", error: "refused" });
    await store.addDelivery(delivery("d1", { at: 10, outcome: "retrying", status: 503, error: "Service Unavailable", retryAt: 15 }));
    await store.addDelivery(delivery("d2", { at: 20, attempt: 2 }));
    await store.addDelivery(unansweredDelivery);
    const log = await store.deliveries({ subscription: "s1", limit: 10 });
    assert.deepEqual(log.map((entry) => entry.id), ["d3", "d2", "d1"]);
    assert.deepEqual(log[2], delivery("d1", { at: 10, outcome: "retrying", status: 503, error: "Service Unavailable", retryAt: 15 }));
    assert.deepEqual(log[0], unansweredDelivery, "an attempt the address never answered has no status");
    assert.deepEqual((await store.deliveries({ subscription: "s1", before: "d3", limit: 1 })).map((entry) => entry.id), ["d2"]);

    await store.purge(15);
    assert.deepEqual((await store.deliveries({ subscription: "s1", limit: 10 })).map((entry) => entry.id), ["d3", "d2"], "attempts older than the time are forgotten");
    await store.remove("s1");
    assert.equal(await store.get("s1"), undefined);
    assert.deepEqual(await store.deliveries({ subscription: "s1", limit: 10 }), []);
  });

  test(`${name}: callbacks that ended long ago are forgotten, and what fails inside a transaction is not kept`, async () => {
    const store = await make();
    await store.add(subscription("c1", { kind: "callback", state: "ended", updatedAt: 5 }));
    await store.add(subscription("c2", { kind: "callback", state: "active", updatedAt: 5 }));
    await store.add(subscription("s1", { state: "paused", updatedAt: 5 }));
    await store.purge(10);
    assert.deepEqual((await store.list({ workspace: "default", limit: 10 })).map((entry) => entry.id).sort(), ["c2", "s1"]);
    await assert.rejects(store.atomically(async (inside) => {
      await inside.add(subscription("gone"));
      await inside.change("s1", { state: "active" });
      throw new Error("no");
    }), /no/);
    assert.equal(await store.get("gone"), undefined);
    assert.equal((await store.get("s1"))?.state, "paused");
  });
}
