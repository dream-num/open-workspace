import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotificationsRepository, StoredDevice, StoredNotification } from "./repository.ts";

/* What every store of the notifications module does, run against each (memory here, both databases in platform/database). */

const notification = (id: string, change: Partial<StoredNotification> = {}): StoredNotification => ({
  id, workspace: "default", user: "bob", key: `key-${id}`, app: "chat", category: "mention",
  title: { id: "notifications.mention.title", params: { actor: { person: "ada" }, count: 2 } },
  body: { id: "notifications.mention.body", params: { at: { instant: "2026-11-24T01:00:00.000Z", timeZone: "Asia/Tokyo" } } },
  link: "/d/f1", resource: { type: "drive.file", id: "f1" }, actor: { id: "ada", name: "Ada" }, urgency: "normal", at: 100, ...change,
});
const device = (id: string, change: Partial<StoredDevice> = {}): StoredDevice => ({
  id, workspace: "default", user: "bob", service: "apns", token: `token-${id}`, voipToken: `voip-${id}`, appId: "org.example.workspace", name: "Bob's iPhone",
  environment: "production", client: { id: "app-1", name: "Workspace for iOS", grant: "g-1" }, createdAt: 100, seenAt: 100, ...change,
});

export function notificationsRepositoryContract(name: string, make: () => NotificationsRepository | Promise<NotificationsRepository>) {
  test(`${name}: a notification is kept as given, once per person and key, and listed newest first with filters`, async () => {
    const store = await make();
    const bare: StoredNotification = { id: "n2", workspace: "default", user: "bob", key: "k2", app: "calendar", category: "reminder", title: { id: "calendar.reminder.title" }, urgency: "high", at: 200 };
    const ringing = notification("n3", { at: 300, category: "call", call: { id: "c1", state: "ringing", expiresAt: 400, video: true }, expiresAt: 400 });
    assert.equal(await store.add(notification("n1")), true);
    assert.equal(await store.add(bare), true);
    assert.equal(await store.add(ringing), true);
    // The same key for the same person is told once; for another person, or in another organization, it is another.
    assert.equal(await store.add(notification("n9", { key: "key-n1" })), false);
    assert.equal(await store.add(notification("n4", { key: "key-n1", user: "carol" })), true);
    assert.equal(await store.add(notification("n5", { key: "key-n1", workspace: "other" })), true);
    assert.deepEqual(await store.get("default", "n1"), notification("n1"));
    assert.deepEqual(await store.get("default", "n2"), bare);
    assert.deepEqual(await store.get("default", "n3"), ringing);
    assert.equal(await store.get("default", "n9"), undefined);
    assert.equal(await store.get("other", "n1"), undefined);
    assert.deepEqual((await store.list("default", "bob", { limit: 10 })).map((entry) => entry.id), ["n3", "n2", "n1"]);
    assert.deepEqual((await store.list("default", "bob", { limit: 2 })).map((entry) => entry.id), ["n3", "n2"]);
    assert.deepEqual((await store.list("default", "bob", { before: "n2", limit: 10 })).map((entry) => entry.id), ["n1"]);
    assert.deepEqual((await store.list("default", "bob", { before: "nowhere", limit: 10 })).map((entry) => entry.id), []);
    assert.deepEqual((await store.list("default", "bob", { app: "calendar", limit: 10 })).map((entry) => entry.id), ["n2"]);
    assert.deepEqual((await store.list("default", "carol", { limit: 10 })).map((entry) => entry.id), ["n4"]);
  });

  test(`${name}: reading, unreading, removing and withdrawing change only their person's notifications`, async () => {
    const store = await make();
    for (const [id, at] of [["n1", 100], ["n2", 200], ["n3", 300]] as const) await store.add(notification(id, { at }));
    await store.add(notification("n4", { user: "carol", key: "key-n3" }));
    assert.equal(await store.unread("default", "bob"), 3);
    assert.deepEqual(await store.mark("default", "bob", ["n1", "n4", "missing"], 500), ["n1"]);
    assert.equal((await store.get("default", "n1"))?.readAt, 500);
    assert.equal((await store.get("default", "n4"))?.readAt, undefined);
    // Marking again changes nothing, and says so.
    assert.deepEqual(await store.mark("default", "bob", ["n1"], 600), []);
    assert.equal(await store.unread("default", "bob"), 2);
    assert.deepEqual((await store.list("default", "bob", { unread: true, limit: 10 })).map((entry) => entry.id), ["n3", "n2"]);
    assert.deepEqual((await store.mark("default", "bob", undefined, 700)).sort(), ["n2", "n3"]);
    assert.equal(await store.unread("default", "bob"), 0);
    assert.deepEqual(await store.mark("default", "bob", ["n2"], null), ["n2"]);
    assert.equal((await store.get("default", "n2"))?.readAt, undefined);
    assert.equal(await store.unread("default", "carol"), 1);

    // Withdrawing takes what is unread under the key, from everyone told; what was read stays.
    assert.deepEqual(await store.withdraw("default", "key-n3", ["dave"]), []);
    assert.deepEqual(await store.withdraw("default", "key-n3"), [notification("n4", { user: "carol", key: "key-n3" })]);
    assert.notEqual(await store.get("default", "n3"), undefined);
    assert.deepEqual(await store.remove("default", "carol", ["n3"]), []);
    assert.deepEqual(await store.remove("default", "bob", ["n3", "missing"]), ["n3"]);
    assert.equal(await store.get("default", "n3"), undefined);
    // Reading a ringing entry in one client still lets the service stop the other devices of that invitee.
    const ring = notification("read-call", { key: "ring", category: "call", call: { id: "c2", state: "ringing" }, readAt: 710 });
    await store.add(ring);
    assert.deepEqual(await store.withdraw("default", "ring", ["carol"], "all"), []);
    assert.deepEqual(await store.withdraw("default", "ring", ["bob"]), []);
    assert.deepEqual(await store.withdraw("default", "ring", ["bob"], "all"), [ring]);
    assert.deepEqual(await store.withdraw("default", "ring", ["bob"], "all"), []);
    // Old ones are swept by organization.
    await store.add(notification("n6", { workspace: "other", at: 50 }));
    assert.equal(await store.sweep("default", 150), 1);
    assert.deepEqual((await store.list("default", "bob", { limit: 10 })).map((entry) => entry.id), ["n2"]);
    assert.notEqual(await store.get("other", "n6"), undefined);
  });

  test(`${name}: a person's choice per app is kept and replaced`, async () => {
    const store = await make();
    assert.deepEqual(await store.preferences("default", "bob"), []);
    await store.putPreference({ workspace: "default", user: "bob", app: "chat", inApp: true, push: false, changedAt: 100 });
    await store.putPreference({ workspace: "default", user: "bob", app: "calendar", inApp: false, push: false, changedAt: 110 });
    await store.putPreference({ workspace: "default", user: "carol", app: "chat", inApp: false, push: true, changedAt: 120 });
    await store.putPreference({ workspace: "default", user: "bob", app: "chat", inApp: true, push: true, changedAt: 130 });
    assert.deepEqual(await store.preferences("default", "bob"), [
      { workspace: "default", user: "bob", app: "calendar", inApp: false, push: false, changedAt: 110 },
      { workspace: "default", user: "bob", app: "chat", inApp: true, push: true, changedAt: 130 },
    ]);
    assert.deepEqual(await store.preferences("other", "bob"), []);
  });

  test(`${name}: a device is kept by its token, moves to whoever registers the token next, and its deliveries are recorded once each`, async () => {
    const store = await make();
    const android: StoredDevice = { id: "d2", workspace: "default", user: "bob", service: "fcm", token: "fcm-token", appId: "org.example.workspace", name: "Pixel", createdAt: 200, seenAt: 200 };
    await store.putDevice(device("d1"));
    await store.putDevice(android);
    assert.deepEqual(await store.devices("default", "bob"), [device("d1"), android]);
    assert.deepEqual(await store.device("default", "d2"), android);
    assert.equal(await store.device("other", "d2"), undefined);
    assert.deepEqual(await store.deviceByToken("default", "apns", "token-d1"), device("d1"));
    assert.equal(await store.deviceByToken("default", "fcm", "token-d1"), undefined);
    // Revoked, it is kept, and says by what.
    await store.putDevice(device("d1", { revokedAt: 300, revokedBy: "grant", seenAt: 250 }));
    assert.deepEqual((await store.device("default", "d1")), device("d1", { revokedAt: 300, revokedBy: "grant", seenAt: 250 }));
    // The same phone signed in as someone else: the token's device is theirs now, and nobody else's.
    await store.putDevice(device("d3", { user: "carol", token: "token-d1", createdAt: 400, seenAt: 400 }));
    assert.deepEqual((await store.devices("default", "bob")).map((entry) => entry.id), ["d2"]);
    assert.deepEqual((await store.devices("default", "carol")).map((entry) => entry.id), ["d3"]);

    await store.add(notification("n1"));
    await store.putDelivery({ notification: "n1", device: "d2", state: "failed", at: 500, detail: "The service was busy." });
    await store.putDelivery({ notification: "n1", device: "d3", state: "gone", at: 510 });
    await store.putDelivery({ notification: "n1", device: "d2", state: "sent", at: 520 });
    assert.deepEqual(await store.deliveries("n1"), [{ notification: "n1", device: "d3", state: "gone", at: 510 }, { notification: "n1", device: "d2", state: "sent", at: 520 }]);
    assert.deepEqual(await store.deliveries("n2"), []);
    // A notification removed takes its deliveries with it.
    await store.remove("default", "bob", ["n1"]);
    assert.deepEqual(await store.deliveries("n1"), []);
  });

  test(`${name}: what is kept in a transaction that fails is not kept`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.add(notification("n1"));
      await inside.putDevice(device("d1"));
      throw new Error("no");
    }), /no/);
    assert.equal(await store.get("default", "n1"), undefined);
    assert.equal(await store.device("default", "d1"), undefined);
    await store.atomically(async (inside) => { await inside.add(notification("n1")); });
    assert.notEqual(await store.get("default", "n1"), undefined);
  });
}
