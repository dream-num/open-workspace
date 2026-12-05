import assert from "node:assert/strict";
import { test } from "node:test";
import type { MailDeliveryRecord, MailDeliverySearch, MailRepository, MailSendRecord } from "./repository.ts";

/* What every store of Mail's records does, run against each (memory here, both databases in platform/database). */

const send = (id: string, change: Partial<MailSendRecord> = {}): MailSendRecord => ({
  workspace: "default", id, user: "ada", mailbox: "alice@openworkspace.test", from: "alice@openworkspace.test", messageId: `${id}@openworkspace.test`,
  kind: "new", fingerprint: "f1", state: "pending", createdAt: 100, updatedAt: 100, ...change,
});

export function mailRepositoryContract(name: string, make: () => MailRepository | Promise<MailRepository>) {
  test(`${name}: concurrent message flag claims elect one writer and a stale owner cannot remove it`, async () => {
    const store = await make();
    const origin = { actor: { id: "reader", kind: "person" as const, name: "Reader" }, requestId: "original" };
    const initial = { version: "first", event: "event", starred: true, changing: false, leaseUntil: 10, origin };
    assert.equal(await store.putStarOperation("default", "message", null, initial), true);
    assert.equal(await store.starOperation("other", "message"), undefined);
    const left = { ...initial, version: "left", changing: true }, right = { ...left, version: "right" };
    const saved = await Promise.all([left, right].map(next => store.putStarOperation("default", "message", "first", next)));
    assert.equal(saved.filter(Boolean).length, 1);
    assert.equal(await store.putStarOperation("default", "message", "first"), false);
    const winner = saved[0] ? left : right;
    assert.deepEqual(await store.starOperation("default", "message"), winner);
    assert.equal(await store.putStarOperation("default", "message", winner.version), true);
    assert.equal(await store.starOperation("default", "message"), undefined);
  });

  test(`${name}: migration records are scoped to their workspace and updates require the current revision`, async () => {
    const store = await make();
    const job = { id: "job", workspace: "default", archive: "private-job", createdBy: "owner", sourceOwner: "ada", source: "ada@old.test",
      target: "ada@new.test", revision: 0, state: "ready" as const, folders: [], failures: [] };
    assert.equal(await store.putImport(job, null), true);
    assert.equal(await store.putImport(job, null), false);
    assert.equal(await store.importRecord("other", job.id), undefined);
    const next = { ...job, revision: 1, state: "running" as const };
    assert.equal(await store.putImport(next, 0), true);
    assert.equal(await store.putImport({ ...job, revision: 1, state: "ended" }, 0), false);
    assert.deepEqual(await store.imports(job.workspace), [next]);
    assert.deepEqual(await store.imports("other"), []);
  });
  test(`${name}: people's mailboxes are kept per person and organization, oldest first, and removed`, async () => {
    const store = await make();
    await store.putBinding({ workspace: "default", user: "ada", address: "bob@openworkspace.test", provider: "stalwart", state: "active", createdAt: 200 });
    await store.putBinding({ workspace: "default", user: "ada", address: "alice@openworkspace.test", provider: "stalwart", state: "active", createdAt: 100 });
    await store.putBinding({ workspace: "default", user: "grace", address: "bob@openworkspace.test", provider: "stalwart", state: "active", createdAt: 150 });
    await store.putBinding({ workspace: "other", user: "ada", address: "ada@example.com", provider: "stalwart", state: "active", createdAt: 50 });
    assert.deepEqual((await store.bindings("default", "ada")).map((entry) => entry.address), ["alice@openworkspace.test", "bob@openworkspace.test"]);
    assert.deepEqual((await store.bindings("default")).map((entry) => `${entry.user} ${entry.address}`), ["ada alice@openworkspace.test", "grace bob@openworkspace.test", "ada bob@openworkspace.test"]);
    // Bound again: its state changes and when it was made stays.
    await store.putBinding({ workspace: "default", user: "ada", address: "alice@openworkspace.test", provider: "stalwart", state: "reconnect", createdAt: 900 });
    assert.deepEqual((await store.bindings("default", "ada"))[0], { workspace: "default", user: "ada", address: "alice@openworkspace.test", provider: "stalwart", state: "reconnect", createdAt: 100 });
    assert.equal(await store.removeBinding("default", "ada", "alice@openworkspace.test"), true);
    assert.equal(await store.removeBinding("default", "ada", "alice@openworkspace.test"), false);
    assert.deepEqual((await store.bindings("default", "ada")).map((entry) => entry.address), ["bob@openworkspace.test"]);
    assert.equal((await store.bindings("other", "ada")).length, 1);
  });

  test(`${name}: a shared mailbox is kept once with its members' rights, and removed with them`, async () => {
    const store = await make();
    const support = { workspace: "default", address: "support@openworkspace.test", name: "Support", provider: "stalwart" as const, createdBy: "hedy", createdAt: 100 };
    assert.equal(await store.addSharedMailbox(support), true);
    assert.equal(await store.addSharedMailbox({ ...support, name: "Again" }), false);
    assert.equal(await store.addSharedMailbox({ ...support, workspace: "other" }), true);
    await store.addSharedMailbox({ ...support, address: "finance@openworkspace.test", name: "Finance" });
    assert.deepEqual((await store.sharedMailboxes("default")).map((entry) => entry.address), ["finance@openworkspace.test", "support@openworkspace.test"]);
    assert.deepEqual(await store.sharedMailbox("default", "support@openworkspace.test"), support);
    assert.equal(await store.sharedMailbox("default", "nobody@openworkspace.test"), undefined);

    const member = (user: string, read: boolean, sendAs: boolean, manage = false, address = support.address) => ({ workspace: "default", address, user, read, sendAs, manage, updatedAt: 100 });
    await store.putMember(member("ada", true, true));
    await store.putMember(member("grace", true, false));
    await store.putMember(member("ada", true, false, false, "finance@openworkspace.test"));
    assert.deepEqual((await store.members("default", support.address)).map((entry) => [entry.user, entry.read, entry.sendAs, entry.manage]).sort(), [["ada", true, true, false], ["grace", true, false, false]]);
    await store.putMember({ ...member("grace", true, true, true), updatedAt: 200 });
    assert.deepEqual((await store.members("default", support.address)).find((entry) => entry.user === "grace"), { ...member("grace", true, true, true), updatedAt: 200 });
    assert.deepEqual((await store.memberships("default", "ada")).map((entry) => entry.address), ["finance@openworkspace.test", "support@openworkspace.test"]);
    await store.removeMember("default", support.address, "grace");
    assert.deepEqual((await store.members("default", support.address)).map((entry) => entry.user), ["ada"]);
    await store.removeSharedMailbox("default", support.address);
    assert.equal(await store.sharedMailbox("default", support.address), undefined);
    assert.deepEqual((await store.memberships("default", "ada")).map((entry) => entry.address), ["finance@openworkspace.test"]);
    assert.ok(await store.sharedMailbox("other", support.address));
  });

  test(`${name}: a send is kept once by its id until its outcome is known, and changed or removed`, async () => {
    const store = await make();
    assert.equal(await store.addSend(send("s1")), true);
    assert.equal(await store.addSend(send("s1", { fingerprint: "other" })), false);
    assert.equal(await store.addSend(send("s1", { workspace: "other" })), true);
    assert.deepEqual(await store.send("default", "s1"), send("s1"));
    // With the envelope id it was submitted with, by which delivery tracking finds it in Stalwart's queue (MAIL-031).
    const outcome = {
      send: "s1", messageId: "s1@openworkspace.test", submission: "sub", envId: "0b6f8f9e-3c1a-4d2b-9e7f-5a6b7c8d9e0f", state: "submitted" as const,
      recipients: [{ address: "bob@openworkspace.test", state: "accepted" as const, reply: "250 2.1.5 Queued" }],
    };
    await store.updateSend(send("s1", { state: "submitted", outcome, updatedAt: 200 }));
    assert.deepEqual(await store.send("default", "s1"), send("s1", { state: "submitted", outcome, updatedAt: 200 }));
    assert.equal((await store.send("other", "s1"))?.state, "pending");
    await store.removeSend("default", "s1");
    assert.equal(await store.send("default", "s1"), undefined);
    // Within a change that fails, nothing of it is kept.
    await assert.rejects(store.atomically(async (inside) => { await inside.addSend(send("s2")); throw new Error("stop"); }), /stop/);
    assert.equal(await store.send("default", "s2"), undefined);
  });

  test(`${name}: a connected mailbox keeps its credential's reference, its servers and why it waits, replaced whole when bound again`, async () => {
    const store = await make();
    const imap = { imap: { host: "imap.example.com", port: 993, security: "tls" as const }, smtp: { host: "smtp.example.com", port: 465, security: "tls" as const }, user: "ada@example.com" };
    await store.putBinding({ workspace: "default", user: "ada", address: "ada@example.com", provider: "imap", state: "active", createdAt: 100, secret: "secret:00000000-0000-0000-0000-000000000001", kind: "personal", name: "Ada", server: imap });
    await store.putBinding({ workspace: "default", user: "ada", address: "team@example.org", provider: "microsoft", state: "active", createdAt: 120, kind: "shared", via: "ada@example.org", name: "Team" });
    assert.deepEqual((await store.bindings("default", "ada"))[0], { workspace: "default", user: "ada", address: "ada@example.com", provider: "imap", state: "active", createdAt: 100, secret: "secret:00000000-0000-0000-0000-000000000001", kind: "personal", name: "Ada", server: imap });
    assert.deepEqual((await store.bindings("default", "ada"))[1], { workspace: "default", user: "ada", address: "team@example.org", provider: "microsoft", state: "active", createdAt: 120, kind: "shared", via: "ada@example.org", name: "Team" });
    await store.putBinding({ workspace: "default", user: "ada", address: "ada@example.com", provider: "imap", state: "reconnect", createdAt: 900, secret: "secret:00000000-0000-0000-0000-000000000001", kind: "personal", server: imap, reason: "The server refused the password." });
    assert.deepEqual((await store.bindings("default", "ada"))[0], { workspace: "default", user: "ada", address: "ada@example.com", provider: "imap", state: "reconnect", createdAt: 100, secret: "secret:00000000-0000-0000-0000-000000000001", kind: "personal", server: imap, reason: "The server refused the password." });
    // E3's second part: servers signed in to with a token say so, and a mailbox delegated in Gmail keeps no credential of its own.
    await store.putBinding({ workspace: "default", user: "ada", address: "ada@example.com", provider: "imap", state: "active", createdAt: 950, secret: "secret:00000000-0000-0000-0000-000000000002", kind: "personal", server: { ...imap, auth: "oauth" } });
    assert.deepEqual((await store.bindings("default", "ada"))[0].server, { ...imap, auth: "oauth" });
    await store.putBinding({ workspace: "default", user: "ada", address: "boss@example.net", provider: "gmail", state: "active", createdAt: 130, kind: "delegated", via: "ada@example.net", name: "boss@example.net" });
    assert.deepEqual((await store.bindings("default", "ada"))[2], { workspace: "default", user: "ada", address: "boss@example.net", provider: "gmail", state: "active", createdAt: 130, kind: "delegated", via: "ada@example.net", name: "boss@example.net" });
  });

  test(`${name}: a sign-in at a provider is taken once by its state's hash, and expired ones are removed`, async () => {
    const store = await make();
    const signIn = (id: string, expiresAt: number) => ({ workspace: "default", id, user: "ada", provider: "gmail" as const, verifier: `secret:${id}`, redirectUri: "http://127.0.0.1:4382/workspace-api/mail/oauth/callback", createdAt: 100, expiresAt });
    await store.addSignIn(signIn("h1", 700));
    await store.addSignIn(signIn("h2", 300));
    assert.equal(await store.takeSignIn("h1", "other", "ada"), undefined);
    assert.equal(await store.takeSignIn("h1", "default", "grace"), undefined);
    assert.deepEqual(await store.takeSignIn("h1", "default", "ada"), signIn("h1", 700));
    assert.equal(await store.takeSignIn("h1"), undefined);
    assert.deepEqual((await store.expiredSignIns(500)).map((entry) => entry.id), ["h2"]);
    assert.equal(await store.takeSignIn("h2"), undefined);
    // E3's second part: a sign-in at an IMAP server's sign-in service is kept the same way.
    await store.addSignIn({ ...signIn("h3", 900), provider: "imap" });
    assert.deepEqual(await store.takeSignIn("h3"), { ...signIn("h3", 900), provider: "imap" });
  });

  test(`${name}: a send's delivery records are kept per recipient, found with their send, and forgotten with it`, async () => {
    const store = await make();
    await store.addSend(send("s1", { createdAt: 1_000, messageId: "m1@openworkspace.test" }));
    await store.addSend(send("s2", { createdAt: 2_000, mailbox: "bob@openworkspace.test", from: "bob@openworkspace.test", messageId: "m2@openworkspace.test" }));
    await store.addSend(send("s3", { createdAt: 3_000, messageId: "m3@openworkspace.test" }));
    await store.addSend(send("s4", { createdAt: 4_000, workspace: "other", messageId: "m4@openworkspace.test" }));
    const record = (sendId: string, recipient: string, change: Partial<MailDeliveryRecord> = {}): MailDeliveryRecord => ({
      workspace: "default", send: sendId, recipient, status: "delivered", attempts: 1, firstAt: 1_100, updatedAt: 1_100, ...change,
    });
    await store.putDelivery(record("s1", "bob@openworkspace.test"));
    await store.putDelivery(record("s1", "defer@openworkspace.test", { status: "retrying", reason: "451 4.3.0 Try again later" }));
    await store.putDelivery(record("s2", "carol@example.com", { status: "bounced", reason: "550 5.1.1 No such user" }));
    await store.putDelivery(record("s4", "bob@openworkspace.test", { workspace: "other" }));
    // s3 has no records: a send whose provider says nothing of delivery is not among them.
    assert.deepEqual(await store.deliveries("default", "s1"), [record("s1", "bob@openworkspace.test"), record("s1", "defer@openworkspace.test", { status: "retrying", reason: "451 4.3.0 Try again later" })]);
    // Changed, it keeps when it was first seen and loses a reason it no longer has.
    await store.putDelivery(record("s1", "defer@openworkspace.test", { status: "delivered", attempts: 2, firstAt: 9_999, updatedAt: 1_500 }));
    assert.deepEqual((await store.deliveries("default", "s1"))[1], record("s1", "defer@openworkspace.test", { status: "delivered", attempts: 2, updatedAt: 1_500 }));
    // What the mail server's queue says is kept beside it, and replaced as a whole (MAIL-031).
    const queued = { status: "retrying" as const, reason: "451 4.3.0 Try again later", tries: 3, nextAt: 1_600_000_000_000, queue: "q-17", host: "mx.example.com", updatedAt: 1_700 };
    await store.putDelivery(record("s1", "defer@openworkspace.test", queued));
    assert.deepEqual((await store.deliveries("default", "s1"))[1], record("s1", "defer@openworkspace.test", queued));
    await store.putDelivery(record("s1", "defer@openworkspace.test", { status: "delivered", attempts: 2, tries: 4, updatedAt: 1_800 }));
    assert.deepEqual((await store.deliveries("default", "s1"))[1], record("s1", "defer@openworkspace.test", { status: "delivered", attempts: 2, tries: 4, updatedAt: 1_800 }));

    const ids = async (search: Partial<MailDeliverySearch>) => (await store.searchDeliveries("default", { limit: 10, ...search })).map((entry) => entry.id);
    assert.deepEqual(await ids({}), ["s2", "s1"]);
    assert.deepEqual(await ids({ from: "BOB@" }), ["s2"]);
    assert.deepEqual(await ids({ recipient: "defer" }), ["s1"]);
    assert.deepEqual(await ids({ recipient: "100%_" }), []);
    assert.deepEqual(await ids({ messageId: "m2@openworkspace.test" }), ["s2"]);
    assert.deepEqual(await ids({ after: 1_500, before: 2_500 }), ["s2"]);
    assert.deepEqual(await ids({ mailboxes: ["alice@openworkspace.test"] }), ["s1"]);
    assert.deepEqual(await ids({ limit: 1 }), ["s2"]);
    assert.equal((await store.sendByMessageId("default", "alice@openworkspace.test", "m3@openworkspace.test"))?.id, "s3");
    assert.equal(await store.sendByMessageId("default", "bob@openworkspace.test", "m3@openworkspace.test"), undefined);

    // Kept as long as the administrators set: what is older goes with its records, another organization's stays.
    assert.equal(await store.pruneSends("default", 2_500), 2);
    assert.equal(await store.send("default", "s1"), undefined);
    assert.deepEqual(await store.deliveries("default", "s1"), []);
    assert.deepEqual(await ids({}), []);
    assert.ok(await store.send("default", "s3"));
    assert.equal((await store.deliveries("other", "s4")).length, 1);
  });

  test(`${name}: mailbox aliases, organization filtering rules, and personal blocked senders are isolated per workspace`, async () => {
    const store = await make();
    // Aliases
    assert.equal(await store.addAlias({ workspace: "default", alias: "sales@openworkspace.test", mailbox: "alice@openworkspace.test", createdBy: "hedy", createdAt: 100 }), true);
    assert.equal(await store.addAlias({ workspace: "default", alias: "sales@openworkspace.test", mailbox: "bob@openworkspace.test", createdBy: "hedy", createdAt: 200 }), false);
    assert.equal(await store.addAlias({ workspace: "default", alias: "info@openworkspace.test", mailbox: "alice@openworkspace.test", createdBy: "hedy", createdAt: 150 }), true);
    assert.equal(await store.addAlias({ workspace: "other", alias: "sales@openworkspace.test", mailbox: "carol@other.test", createdBy: "other-admin", createdAt: 100 }), true);
    assert.deepEqual((await store.aliases("default", "alice@openworkspace.test")).map((entry) => entry.alias), ["info@openworkspace.test", "sales@openworkspace.test"]);
    assert.equal((await store.alias("default", "sales@openworkspace.test"))?.mailbox, "alice@openworkspace.test");
    assert.equal(await store.removeAlias("default", "info@openworkspace.test"), true);
    assert.equal(await store.removeAlias("default", "info@openworkspace.test"), false);
    assert.deepEqual((await store.aliases("other")).map((entry) => entry.alias), ["sales@openworkspace.test"]);

    // Organization filtering rules
    await store.putOrgRule({
      workspace: "default", id: "r2", name: "Tag Urgent", direction: "inbound", enabled: true, priority: 20,
      conditions: { subjectContains: "URGENT" }, action: { type: "tag", tag: "PRIORITY" }, createdBy: "hedy", createdAt: 100, updatedAt: 100,
    });
    await store.putOrgRule({
      workspace: "default", id: "r1", name: "Block Competitor", direction: "both", enabled: true, priority: 10,
      conditions: { senderDomain: "blocked.example" }, action: { type: "reject", reason: "Policy" }, createdBy: "hedy", createdAt: 100, updatedAt: 100,
    });
    await store.putOrgRule({
      workspace: "other", id: "r1", name: "Other Org Rule", direction: "inbound", enabled: true, priority: 1,
      conditions: { sender: "x@y.test" }, action: { type: "quarantine" }, createdBy: "other", createdAt: 100, updatedAt: 100,
    });
    assert.deepEqual((await store.orgRules("default")).map((entry) => entry.id), ["r1", "r2"]);
    await store.putOrgRule({
      workspace: "default", id: "r1", name: "Block Competitor Updated", direction: "inbound", enabled: false, priority: 5,
      conditions: { senderDomain: "blocked.example" }, action: { type: "quarantine" }, createdBy: "someone-else", createdAt: 999, updatedAt: 250,
    });
    const updated = await store.orgRule("default", "r1");
    assert.equal(updated?.name, "Block Competitor Updated");
    assert.equal(updated?.enabled, false);
    assert.equal(updated?.createdBy, "hedy");
    assert.equal(updated?.createdAt, 100);
    assert.equal(await store.removeOrgRule("default", "r2"), true);
    assert.equal(await store.removeOrgRule("default", "r2"), false);
    assert.equal((await store.orgRules("other")).length, 1);

    // Personal blocked senders
    await store.putBlockedSender({ workspace: "default", user: "ada", sender: "spammer@bad.test", action: "spam", createdAt: 100 });
    await store.putBlockedSender({ workspace: "default", user: "ada", sender: "@noise.test", action: "trash", createdAt: 120 });
    await store.putBlockedSender({ workspace: "default", user: "grace", sender: "spammer@bad.test", action: "spam", createdAt: 110 });
    await store.putBlockedSender({ workspace: "other", user: "ada", sender: "other@bad.test", action: "spam", createdAt: 100 });
    assert.deepEqual((await store.blockedSenders("default", "ada")).map((entry) => [entry.sender, entry.action]), [["@noise.test", "trash"], ["spammer@bad.test", "spam"]]);
    await store.putBlockedSender({ workspace: "default", user: "ada", sender: "spammer@bad.test", action: "trash", createdAt: 999 });
    assert.deepEqual((await store.blockedSenders("default", "ada")).find((entry) => entry.sender === "spammer@bad.test"), { workspace: "default", user: "ada", sender: "spammer@bad.test", action: "trash", createdAt: 100 });
    assert.equal(await store.removeBlockedSender("default", "ada", "@noise.test"), true);
    assert.equal(await store.removeBlockedSender("default", "ada", "@noise.test"), false);
    assert.equal((await store.blockedSenders("default", "grace")).length, 1);
    assert.equal((await store.blockedSenders("other", "ada")).length, 1);

    // BP40: external mailbox sync metadata
    await store.putExternalSync({
      workspace: "default", user: "ada", address: "ada@gmail.test", provider: "gmail", status: "synced",
      lastSyncedAt: 500, inboxTotal: 12, inboxUnread: 3, folderCount: 5, cursor: "g-12", updatedAt: 500,
    });
    await store.putExternalSync({
      workspace: "default", user: "grace", address: "grace@contoso.test", provider: "microsoft", status: "idle",
      inboxTotal: 0, inboxUnread: 0, folderCount: 0, updatedAt: 400,
    });
    await store.putExternalSync({
      workspace: "other", user: "ada", address: "ada@gmail.test", provider: "gmail", status: "error",
      inboxTotal: 1, inboxUnread: 1, folderCount: 2, lastError: "Provider unavailable", updatedAt: 450,
    });
    assert.deepEqual(await store.externalSync("default", "ada", "ada@gmail.test"), {
      workspace: "default", user: "ada", address: "ada@gmail.test", provider: "gmail", status: "synced",
      lastSyncedAt: 500, inboxTotal: 12, inboxUnread: 3, folderCount: 5, cursor: "g-12", updatedAt: 500,
    });
    assert.deepEqual((await store.externalSyncs("default")).map((entry) => [entry.user, entry.address]), [["ada", "ada@gmail.test"], ["grace", "grace@contoso.test"]]);
    assert.deepEqual((await store.externalSyncs("default", "ada")).map((entry) => entry.address), ["ada@gmail.test"]);
    await store.putExternalSync({
      workspace: "default", user: "ada", address: "ada@gmail.test", provider: "gmail", status: "reconnect",
      lastSyncedAt: 500, inboxTotal: 12, inboxUnread: 3, folderCount: 5, lastError: "Grant revoked", updatedAt: 600,
    });
    assert.equal((await store.externalSync("default", "ada", "ada@gmail.test"))?.status, "reconnect");
    assert.equal((await store.externalSync("default", "ada", "ada@gmail.test"))?.cursor, undefined);
    assert.equal((await store.externalSync("default", "ada", "ada@gmail.test"))?.lastError, "Grant revoked");
    assert.equal(await store.removeExternalSync("default", "ada", "ada@gmail.test"), true);
    assert.equal(await store.removeExternalSync("default", "ada", "ada@gmail.test"), false);
    assert.equal(await store.externalSync("default", "ada", "ada@gmail.test"), undefined);
    assert.equal((await store.externalSyncs("other", "ada")).length, 1);
  });

  test(`${name}: BP23 mail import jobs and per-mailbox items persist with scope filtering and workspace isolation`, async () => {
    const store = await make();
    const job1 = {
      workspace: "default", id: "job-1", scope: "organization" as const, sourceKind: "imap" as const, provider: "imap" as const,
      name: "Team IMAP migration", ownerId: "u-ada", createdBy: "u-ada", sourceHost: "imap.legacy.example", sourcePort: 993,
      sourceSecurity: "tls" as const, folderMap: { Projects: "Work/Projects" }, state: "running" as const,
      totalItems: 1, completedItems: 0, failedItems: 0, messagesCopied: 0, messagesSkipped: 0, messagesFailed: 0,
      createdAt: 100, updatedAt: 100,
    };
    const job2 = {
      workspace: "default", id: "job-2", scope: "personal" as const, sourceKind: "mbox" as const,
      name: "Grace archive", ownerId: "u-grace", createdBy: "u-grace", folderMap: {}, state: "completed" as const,
      totalItems: 1, completedItems: 1, failedItems: 0, messagesCopied: 3, messagesSkipped: 1, messagesFailed: 0,
      createdAt: 200, updatedAt: 210, completedAt: 210,
    };
    const otherJob = { ...job1, workspace: "other", id: "job-1" };
    await store.putImportJob(job1);
    await store.putImportJob(job2);
    await store.putImportJob(otherJob);
    assert.deepEqual((await store.importJobs("default")).map((entry) => entry.id), ["job-2", "job-1"]);
    assert.deepEqual((await store.importJobs("default", { scope: "organization" })).map((entry) => entry.id), ["job-1"]);
    assert.deepEqual((await store.importJobs("default", { scope: "personal", ownerId: "u-grace" })).map((entry) => entry.id), ["job-2"]);
    assert.deepEqual(await store.importJob("default", "job-1"), job1);
    assert.equal(await store.importJob("other", "job-2"), undefined);

    const item1 = {
      workspace: "default", jobId: "job-1", id: "item-1", sourceAddress: "alice@legacy.example", sourceUser: "alice@legacy.example",
      targetAddress: "alice@openworkspace.test", targetUser: "u-ada", secretRef: "secret:00000000-0000-4000-8000-000000000099",
      state: "completed_with_errors" as const,
      folders: [{ sourceFolder: "INBOX", targetFolder: "INBOX", total: 2, copied: 1, skipped: 0, failed: 1 }],
      importedKeys: ["k1"], messagesCopied: 1, messagesSkipped: 0, messagesFailed: 1,
      errors: [{ folder: "INBOX", uid: 2, code: "malformed", message: "Malformed MIME" }],
      lastError: "Malformed MIME", attempts: 1, createdAt: 100, updatedAt: 150,
    };
    await store.putImportItem(item1);
    assert.deepEqual(await store.importItem("default", "job-1", "item-1"), item1);
    assert.deepEqual(await store.importItems("default", "job-1"), [item1]);
    assert.deepEqual(await store.importItems("other", "job-1"), []);

    const updatedItem = { ...item1, secretRef: undefined, state: "completed" as const, messagesCopied: 2, messagesFailed: 0, errors: [], lastError: undefined, attempts: 2, updatedAt: 200 };
    await store.putImportItem(updatedItem);
    const reloaded = await store.importItem("default", "job-1", "item-1");
    assert.equal(reloaded?.state, "completed");
    assert.equal(reloaded?.secretRef, undefined);
    assert.equal(reloaded?.attempts, 2);
  });
}
