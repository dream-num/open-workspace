import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotificationsRepository, StoredDevice, StoredNotice, StoredNotification, StoredPendingMention } from "./repository.ts";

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

const pending = (id: string, change: Partial<StoredPendingMention> = {}): StoredPendingMention => ({
  id, workspace: "default", user: "bob", author: "ada", key: `place:drive.file:f1:comment:${id}`, app: "office", resource: { type: "drive.file", id: "f1" }, anchor: { kind: "comment", id },
  readable: true,
  request: {
    recipients: ["bob"], app: "office", category: "mention", key: `place:drive.file:f1:comment:${id}`, actor: "ada", link: "/d/f1", resource: { type: "drive.file", id: "f1" },
    title: { id: "notifications.mention.title", params: { actor: { person: "ada" }, where: "comment" } },
  },
  origin: { actor: { id: "ada", name: "Ada", kind: "person" }, requestId: "r1", correlationId: "c1", causationId: "e1" }, state: "held", order: 10, createdAt: 1000, dueAt: 6000, ...change,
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
    // A held mention's telling takes what was told of its place before, and never itself (MN1).
    const plain = notification("plain", { user: "carol", key: "place", category: "message" });
    const named = notification("named", { user: "dave", key: "place", category: "mention" });
    await store.add(plain);
    await store.add(named);
    assert.deepEqual([await store.told("default", "carol", "place"), await store.told("default", "carol", "place", "mention"), await store.told("default", "dave", "place", "mention")], [true, false, true]);
    assert.deepEqual(await store.withdraw("default", "place", ["dave"], "all", "mention"), []);
    assert.deepEqual(await store.withdraw("default", "place", undefined, "all", "mention"), [plain]);
    assert.deepEqual(await store.withdraw("default", "place", ["dave"], "all"), [named]);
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

  test(`${name}: one kept only for phones or mail is not in its person's list, and is not counted (K3)`, async () => {
    const store = await make();
    await store.add(notification("n1", { at: 100 }));
    await store.add(notification("n2", { at: 200, listed: false }));
    assert.deepEqual(await store.get("default", "n2"), notification("n2", { at: 200, listed: false }));
    assert.deepEqual((await store.list("default", "bob", { limit: 10 })).map((entry) => entry.id), ["n1"]);
    assert.equal(await store.unread("default", "bob"), 1);
    assert.deepEqual(await store.mark("default", "bob", undefined, 300), ["n1"]);
    assert.deepEqual(await store.mark("default", "bob", ["n2"], 300), []);
    assert.equal((await store.get("default", "n2"))?.readAt, undefined);
    // Its key is still told once.
    assert.equal(await store.add(notification("n3", { key: "key-n2" })), false);
  });

  test(`${name}: notices are kept per organization, newest first, and change state (K3)`, async () => {
    const store = await make();
    const notice = (id: string, change: Partial<StoredNotice> = {}): StoredNotice => ({
      id, workspace: "default", author: { id: "hedy", name: "Hedy" }, audience: { kind: "group", id: "g1", name: "Sales" }, channels: ["bell", "mail"],
      title: "Office closed", text: "The office is closed on Friday.\nWork from home.", urgency: "normal", state: "sending", createdAt: 100, ...change,
    });
    await store.putNotice(notice("a"));
    await store.putNotice(notice("b", { createdAt: 200, audience: { kind: "organization" }, channels: ["push"], urgency: "high" }));
    await store.putNotice(notice("c", { workspace: "other", createdAt: 300 }));
    assert.deepEqual(await store.notice("default", "a"), notice("a"));
    assert.equal(await store.notice("other", "a"), undefined);
    assert.deepEqual((await store.notices("default", { limit: 10 })).map((entry) => entry.id), ["b", "a"]);
    assert.deepEqual((await store.notices("default", { limit: 1 })).map((entry) => entry.id), ["b"]);
    assert.deepEqual((await store.notices("default", { before: "b", limit: 10 })).map((entry) => entry.id), ["a"]);
    await store.putNotice(notice("a", { state: "sent", recipients: 12, sentAt: 150 }));
    assert.deepEqual(await store.notice("default", "a"), notice("a", { state: "sent", recipients: 12, sentAt: 150 }));
    await store.putNotice(notice("b", { createdAt: 200, audience: { kind: "organization" }, channels: ["push"], urgency: "high", state: "failed", detail: "No such group." }));
    assert.equal((await store.notice("default", "b"))?.detail, "No such group.");
  });

  test(`${name}: what became of the workspace's own mail is kept per organization, the newest of each (K3)`, async () => {
    const store = await make();
    assert.equal(await store.mailState("default"), undefined);
    await store.recordMail("default", { sentAt: 100 });
    await store.recordMail("default", { failedAt: 200, failure: "535 Authentication failed" });
    await store.recordMail("default", { sentAt: 90 });
    await store.recordMail("", { failedAt: 50, failure: "No route" });
    assert.deepEqual(await store.mailState("default"), { scope: "default", sentAt: 100, failedAt: 200, failure: "535 Authentication failed" });
    await store.recordMail("default", { failedAt: 150, failure: "older" });
    assert.equal((await store.mailState("default"))?.failure, "535 Authentication failed");
    assert.deepEqual(await store.mailState(""), { scope: "", failedAt: 50, failure: "No route" });
  });

  test(`${name}: a mention is kept once per person and key with its state and order, listed for its author while held, claimed once and settled (MN1)`, async () => {
    const store = await make();
    const key = pending("m1").key;
    const bare = pending("m2", { key: "place:todos.todo:t1", resource: { type: "todos.todo", id: "t1" }, readable: false, author: "", dueAt: 5000, origin: { actor: { id: "system", name: "system", kind: "system" }, requestId: "r2", replaces: true } });
    delete bare.anchor;
    await store.putMention(pending("m1"));
    await store.putMention(bare);
    await store.putMention(pending("m3", { dueAt: 4000 }));
    // Another person under the same key, and the same in another organization, are rows of their own.
    await store.putMention(pending("m4", { key, user: "carol" }));
    await store.putMention(pending("m5", { key, workspace: "other" }));
    assert.deepEqual(await store.pendingMention("default", "m1"), pending("m1"));
    assert.deepEqual(await store.pendingMention("default", "m2"), bare);
    assert.deepEqual(await store.mentionOf("default", "bob", key), pending("m1"));
    assert.equal(await store.mentionOf("default", "bob", "nowhere"), undefined);
    assert.equal(await store.pendingMention("other", "m1"), undefined);
    assert.deepEqual((await store.mentionsAt("default", key)).map((entry) => entry.id), ["m1", "m4"]);
    assert.deepEqual((await store.pendingMentions("default", "ada")).map((entry) => entry.id), ["m3", "m1", "m4"]);
    assert.deepEqual((await store.pendingMentions("other", "ada")).map((entry) => entry.id), ["m5"]);
    assert.deepEqual(await store.pendingMentions("default", "bob"), []);
    // A row put for a person under a key takes the place of what was kept there.
    await store.putMention(pending("m9", { key, order: 12 }));
    assert.equal(await store.pendingMention("default", "m1"), undefined);
    assert.deepEqual(await store.mentionOf("default", "bob", key), pending("m9", { key, order: 12 }));

    // Being told: marked once, the first mark stays, and from then on it is neither listed nor taken back.
    assert.deepEqual(await store.claimMention("default", "m3", 4100), pending("m3", { dueAt: 4000, claimedAt: 4100 }));
    assert.deepEqual(await store.claimMention("default", "m3", 4900), pending("m3", { dueAt: 4000, claimedAt: 4100 }));
    assert.equal(await store.claimMention("default", "nowhere", 1), undefined);
    assert.deepEqual((await store.pendingMentions("default", "ada")).map((entry) => entry.id), ["m4", "m9"]);
    assert.equal(await store.settleMention("default", "m3", { state: "dropped", reason: "undone", at: 4200, unclaimed: true }), false);
    assert.equal(await store.settleMention("default", "m3", { state: "told", at: 4300 }), true);
    assert.deepEqual(await store.pendingMention("default", "m3"), pending("m3", { dueAt: 4000, claimedAt: 4100, state: "told", settledAt: 4300 }));
    // Settled once: neither claimed nor settled again.
    assert.equal(await store.claimMention("default", "m3", 5000), undefined);
    assert.equal(await store.settleMention("default", "m3", { state: "dropped", reason: "removed", at: 5000 }), false);
    // Dropped while held, with why and the order of the event that dropped it.
    assert.equal(await store.settleMention("default", "m4", { state: "dropped", reason: "removed", at: 4400, order: 15, unclaimed: true }), true);
    assert.deepEqual(await store.pendingMention("default", "m4"), pending("m4", { key, user: "carol", state: "dropped", reason: "removed", order: 15, settledAt: 4400 }));
    assert.deepEqual((await store.pendingMentions("default", "ada")).map((entry) => entry.id), ["m9"]);
    // What is known of everyone at a place is a row for no person, which no author's list shows.
    const everyone = pending("m6", { key, user: "", author: "", state: "dropped", reason: "deleted", order: 20, settledAt: 4500, readable: true });
    delete everyone.request;
    await store.putMention(everyone);
    assert.deepEqual(await store.mentionOf("default", "", key), everyone);
    assert.deepEqual(await store.pendingMentions("default", ""), [bare]);

    // The sweep forgets what ended long ago and what is still held though long due; the rest stays.
    assert.equal(await store.sweepMentions(4350, 4500), 1);
    assert.equal(await store.pendingMention("default", "m3"), undefined);
    assert.deepEqual((await store.mentionsAt("default", key)).map((entry) => entry.id), ["m4", "m6", "m9"]);
    assert.equal(await store.sweepMentions(0, 5500), 1);
    assert.equal(await store.pendingMention("default", "m2"), undefined);

    // Told before under a key: a mention there has nothing more to tell.
    assert.equal(await store.told("default", "bob", "key-n1"), false);
    await store.add(notification("n1"));
    assert.equal(await store.told("default", "bob", "key-n1"), true);
    assert.equal(await store.told("default", "carol", "key-n1"), false);
    assert.equal(await store.told("other", "bob", "key-n1"), false);

    // Kept in a transaction that fails, it is not kept.
    await assert.rejects(store.atomically(async (inside) => { await inside.putMention(pending("m7")); throw new Error("no"); }), /no/);
    assert.equal(await store.pendingMention("default", "m7"), undefined);
  });
}
