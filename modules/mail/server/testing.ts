import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccessRecord, ImportItem, ImportRecord, InstanceRecord, MailboxRecord, MailRepository, ProviderRecord, SendRecord } from "./repository.ts";

/* What every store of the mail module does, run against each: memory here, both databases in platform/database. */

const instance = (workspace: string, change: Partial<InstanceRecord> = {}): InstanceRecord => ({
  workspace, mode: "test", address: "http://127.0.0.1:18080", adminUser: "admin", secretRef: "secret:00000000-0000-4000-8000-000000000001",
  domains: ["openworkspace.test"], health: { at: 5, ok: true, version: "1.1.1" }, testAddresses: ["alice@openworkspace.test", "bob@openworkspace.test"],
  local: { directory: "/data/mail/stalwart", port: 18080, recoveryPort: 18081, smtpPort: 18025, imapPort: 18143 }, version: 1, changedAt: 5, changedBy: "ada", ...change,
});
const mailbox = (workspace: string, id: string, change: Partial<MailboxRecord> = {}): MailboxRecord => ({
  workspace, id, provider: "stalwart", kind: "personal", address: `${id}@openworkspace.test`, name: id, login: `${id}@openworkspace.test`,
  secretRef: "secret:00000000-0000-4000-8000-000000000002", state: "ok", test: true, accountId: `a-${id}`, createdAt: 10, createdBy: "ada", ...change,
});
const access = (workspace: string, mailboxId: string, user: string, change: Partial<AccessRecord> = {}): AccessRecord => ({
  workspace, mailbox: mailboxId, user, name: user, read: true, sendAs: true, manage: false, owner: false, changedAt: 20, changedBy: "ada", ...change,
});
const send = (workspace: string, id: string, change: Partial<SendRecord> = {}): SendRecord => ({
  workspace, id, mailbox: "alice", user: "ada", userName: "Ada", from: "alice@openworkspace.test", messageId: `${id}@openworkspace.test`, subject: "Plans",
  recipients: ["bob@openworkspace.test"], state: "submitted", submissionId: "s1", emailId: "e1",
  delivery: [{ recipient: "bob@openworkspace.test", status: "delivered", attempts: 1, updatedAt: 31 }], createdAt: 30, updatedAt: 31, ...change,
});

export function mailRepositoryContract(name: string, make: () => MailRepository | Promise<MailRepository>) {
  test(`${name}: an organization's instance is kept as given, apart from another's, and removed`, async () => {
    const store = await make();
    await store.putInstance(instance("default"));
    await store.putInstance(instance("other", { mode: "connected", address: "https://mail.example.com", local: undefined, testAddresses: undefined, health: undefined }));
    assert.deepEqual(await store.instance("default"), instance("default"));
    const other = instance("other", { mode: "connected", address: "https://mail.example.com" });
    delete other.local; delete other.testAddresses; delete other.health;
    assert.deepEqual(await store.instance("other"), other);
    assert.deepEqual((await store.instances()).map((entry) => entry.workspace).sort(), ["default", "other"]);
    await store.putInstance(instance("default", { version: 2, domains: ["openworkspace.test", "example.com"] }));
    assert.deepEqual((await store.instance("default"))?.domains, ["openworkspace.test", "example.com"]);
    await store.removeInstance("default");
    assert.equal(await store.instance("default"), undefined);
  });

  test(`${name}: mailboxes and who may use them are kept per organization, and a mailbox goes with its access`, async () => {
    const store = await make();
    await store.putMailbox(mailbox("default", "alice"));
    await store.putMailbox(mailbox("default", "support", { kind: "shared", createdAt: 11, test: undefined, settings: { shareWith: ["ada"] } }));
    await store.putMailbox(mailbox("other", "alice"));
    assert.deepEqual((await store.mailboxes("default")).map((entry) => entry.id), ["alice", "support"]);
    assert.deepEqual((await store.mailbox("default", "support"))?.settings, { shareWith: ["ada"] });
    assert.equal(await store.mailbox("default", "nobody"), undefined);
    await store.putAccess(access("default", "alice", "ada", { owner: true, manage: true }));
    await store.putAccess(access("default", "support", "ada"));
    await store.putAccess(access("default", "support", "grace", { sendAs: false }));
    await store.putAccess(access("other", "alice", "ada"));
    assert.deepEqual((await store.access("default", { user: "ada" })).map((entry) => entry.mailbox), ["alice", "support"]);
    assert.deepEqual(await store.access("default", { mailbox: "support", user: "grace" }), [access("default", "support", "grace", { sendAs: false })]);
    await store.putAccess(access("default", "support", "grace", { read: false, sendAs: false, changedAt: 40 }));
    assert.equal((await store.access("default", { mailbox: "support", user: "grace" }))[0].read, false);
    await store.removeAccess("default", "support", "grace");
    assert.deepEqual((await store.access("default", { mailbox: "support" })).map((entry) => entry.user), ["ada"]);
    await store.removeMailbox("default", "support");
    assert.deepEqual((await store.access("default", { user: "ada" })).map((entry) => entry.mailbox), ["alice"]);
    assert.equal((await store.access("other", { user: "ada" })).length, 1);
  });

  test(`${name}: sends are kept with their delivery, newest first, filtered, and forgotten after their time`, async () => {
    const store = await make();
    await store.putSend(send("default", "s1"));
    await store.putSend(send("default", "s2", { createdAt: 50, user: "grace", mailbox: "support", state: "unknown", submissionId: undefined, emailId: undefined, delivery: [] }));
    await store.putSend(send("other", "s3"));
    assert.deepEqual(await store.send("default", "s1"), send("default", "s1"));
    assert.deepEqual((await store.sends("default", { limit: 10 })).map((entry) => entry.id), ["s2", "s1"]);
    assert.deepEqual((await store.sends("default", { user: "ada", limit: 10 })).map((entry) => entry.id), ["s1"]);
    assert.deepEqual((await store.sends("default", { mailbox: "support", limit: 10 })).map((entry) => entry.id), ["s2"]);
    assert.deepEqual((await store.sends("default", { since: 40, limit: 10 })).map((entry) => entry.id), ["s2"]);
    await store.putSend(send("default", "s1", { state: "failed", reason: "refused", updatedAt: 60 }));
    assert.equal((await store.send("default", "s1"))?.reason, "refused");
    assert.equal(await store.forgetSends("default", 40), 1);
    assert.deepEqual((await store.sends("default", { limit: 10 })).map((entry) => entry.id), ["s2"]);
    assert.equal((await store.sends("other", { limit: 10 })).length, 1);
  });

  test(`${name}: providers, imports with their items, and sign-ins in progress are kept; a sign-in is taken once`, async () => {
    const store = await make();
    const google: ProviderRecord = { workspace: "default", provider: "gmail", enabled: true, clientId: "id", secretRef: "secret:00000000-0000-4000-8000-000000000003", version: 1, changedAt: 1, changedBy: "ada" };
    const imap: ProviderRecord = { workspace: "default", provider: "imap", enabled: true, servers: ["imap.example.com"], version: 2, changedAt: 2, changedBy: "ada" };
    await store.putProvider(imap);
    await store.putProvider(google);
    assert.deepEqual(await store.providers("default"), [google, imap]);
    assert.deepEqual(await store.providers("other"), []);

    const record: ImportRecord = {
      workspace: "default", id: "i1", source: { address: "old@example.com", host: "imap.example.com", port: 993, security: "tls", login: "old@example.com", secretRef: "secret:00000000-0000-4000-8000-000000000004", kind: "password" },
      target: { mailbox: "alice", address: "alice@openworkspace.test" }, state: "running", current: "INBOX",
      folders: [{ folder: "INBOX", target: "inbox", source: 3, inTarget: 1, copied: 1, skipped: 0, failed: 0 }], failures: [{ folder: "INBOX", uid: 3, size: 1200, reason: "refused" }],
      indexed: false, engine: "workspace", createdBy: { id: "ada", name: "Ada" }, createdAt: 70, version: 1,
    };
    await store.putImport(record);
    await store.putImport({ ...record, id: "i2", createdAt: 80, state: "ready", folders: [], failures: [], current: undefined });
    assert.deepEqual(await store.import("default", "i1"), record);
    assert.deepEqual((await store.imports("default")).map((entry) => entry.id), ["i2", "i1"]);
    const item = (uid: number, change: Partial<ImportItem> = {}): ImportItem => ({ workspace: "default", importId: "i1", folder: "INBOX", uidValidity: 7, uid, key: `m${uid}@example.com`, emailId: `e${uid}`, state: "copied", size: 100, ...change });
    await store.putImportItem(item(2));
    await store.putImportItem(item(1));
    await store.putImportItem(item(3, { state: "failed", reason: "refused", emailId: undefined }));
    assert.deepEqual((await store.importItems("default", "i1")).map((entry) => `${entry.uid}:${entry.state}`), ["1:copied", "2:copied", "3:failed"]);
    await store.putImportItem(item(3));
    assert.equal((await store.importItems("default", "i1"))[2].state, "copied");

    await store.putPending({ state: "st", workspace: "default", user: "ada", userName: "Ada", provider: "gmail", verifier: "v", createdAt: 1 });
    assert.equal((await store.takePending("st"))?.verifier, "v");
    assert.equal(await store.takePending("st"), undefined);
  });

  test(`${name}: a change that fails inside a transaction leaves nothing behind`, async () => {
    const store = await make();
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putMailbox(mailbox("default", "lost"));
      throw new Error("stop");
    }), /stop/);
    assert.equal(await store.mailbox("default", "lost"), undefined);
  });
}

/** One record of each kind the mail module keeps, put into a store: for a test that moves a whole installation. */
export async function putMailSamples(store: MailRepository, workspace = "default") {
  await store.putInstance(instance(workspace));
  await store.putMailbox(mailbox(workspace, "alice"));
  await store.putAccess(access(workspace, "alice", "ada", { owner: true, manage: true }));
  await store.putSend(send(workspace, "s1"));
  await store.putProvider({ workspace, provider: "gmail", enabled: true, clientId: "id", secretRef: "secret:00000000-0000-4000-8000-000000000003", version: 1, changedAt: 1, changedBy: "ada" });
  await store.putImport({
    workspace, id: "i1", source: { address: "old@example.com", host: "imap.example.com", port: 993, security: "tls", login: "old@example.com", secretRef: "secret:00000000-0000-4000-8000-000000000004", kind: "password" },
    target: { mailbox: "alice", address: "alice@openworkspace.test" }, state: "done", folders: [{ folder: "INBOX", target: "inbox", source: 1, inTarget: 1, copied: 1, skipped: 0, failed: 0 }],
    failures: [], indexed: true, engine: "workspace", createdBy: { id: "ada", name: "Ada" }, createdAt: 70, version: 3,
  });
  await store.putImportItem({ workspace, importId: "i1", folder: "INBOX", uidValidity: 7, uid: 1, key: "m1@example.com", emailId: "e1", state: "copied", size: 100 });
  await store.putPending({ state: `pending-${workspace}`, workspace, user: "ada", userName: "Ada", provider: "gmail", verifier: "v", redirect: "https://workspace.example/callback", createdAt: 1 });
}

/** Everything `putMailSamples` put, read back; the sign-in in progress is taken, as reading it does. */
export async function readMailSamples(store: MailRepository, workspace = "default") {
  return {
    instance: await store.instance(workspace), mailboxes: await store.mailboxes(workspace), access: await store.access(workspace, { mailbox: "alice" }),
    sends: await store.sends(workspace, { limit: 10 }), providers: await store.providers(workspace), imports: await store.imports(workspace),
    items: await store.importItems(workspace, "i1"), pending: await store.takePending(`pending-${workspace}`),
  };
}
