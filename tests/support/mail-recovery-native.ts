import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { recipientInbox } from "../../apps/api/src/testing-mail-inbox.ts";
import { accountsServer, PAGE } from "../../apps/api/src/testing.ts";
import { addMailTest, releaseUrl, STALWART, startMailTest, waitForMailTest } from "../../apps/server/mail.testing.mjs";
import { stalwartClient } from "../../modules/mail/server/providers/stalwart.ts";
import { checkMailDatabase, copyMailDatabase, isolateOriginals, postgresMail } from "./postgres-mail-native.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";

const archive = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;
const run = promisify(execFile);
const cli = fileURLToPath(new URL("../../apps/cli/src/main.ts", import.meta.url));
const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test", team = "recovery@openworkspace.test";
const absent = "nobody@openworkspace.test";
const subject = "Signed packing list", text = "The packing slip is attached.", signature = "Case office";
const base64 = Buffer.from([0, 13, 255, 4, 200, 9, 17]).toString("base64");

type Site = Awaited<ReturnType<typeof accountsServer>>;
type Who = Awaited<ReturnType<Site["person"]>>;

async function ok(site: Site, who: Who, action: string, input: object = {}) {
  const response = await site.capability(action, input, who);
  assert.equal(response.status, 200, action + ": " + response.body.message);
  return response.body;
}

/** Establish a fresh session without putting the person or membership again in the recovered workspace. */
async function session(site: Site, user: string): Promise<Who> {
  const token = randomBytes(24).toString("hex");
  const digest = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  await site.database.accounts.putSession(digest, user, now, now + 90_000);
  return { cookie: "ow_session=" + token, origin: PAGE };
}

async function managed(t: TestContext, directory: string, local: { port: number; user: string; secret: string }) {
  const environment: Record<string, string> = {};
  const mail = await startMailTest(directory, environment);
  assert.ok(mail);
  t.after(async () => {
    if (mail.exitCode !== null || mail.signalCode) return;
    const stopped = once(mail, "exit");
    mail.kill("SIGTERM");
    await stopped;
  });
  await waitForMailTest(mail, local);
  return environment;
}

async function verifyCopies(t: TestContext, site: Site, viewer: Who, sender: Who) {
  const current = await ok(site, viewer, "mail.mailbox.list");
  assert.deepEqual(current.mailboxes.map((box: { address: string; rights: { read: boolean; sendAs: boolean } }) =>
    [box.address, box.rights.read, box.rights.sendAs]), [[bob, true, true], [team, true, false]]);
  assert.equal((await ok(site, sender, "mail.signature.get", { mailbox: alice })).text, signature);
  // Stalwart files the delivery before it finishes building the subject index.
  let message = "";
  await t.waitFor(async () => {
    const search = await ok(site, viewer, "mail.message.search", { mailbox: team, subject });
    assert.equal(search.messages.length, 1);
    message = search.messages[0].id;
  }, { timeout: 20_000, interval: 150 });
  const thread = await ok(site, viewer, "mail.thread.get", { mailbox: team, message });
  assert.equal(thread.messages[0].text, text);
  const file = thread.messages[0].attachments[0];
  assert.equal(file.name, "list.bin");
  assert.equal((await ok(site, viewer, "mail.attachment.get", { mailbox: team, message, attachment: file.blobId })).content, base64);
  assert.equal((await site.capability("mail.message.send", { mailbox: team, to: [alice], subject: "Read only", text: "blocked" }, viewer)).status, 403);
  let messageId = "";
  await t.waitFor(async () => {
    const sent = await ok(site, sender, "mail.message.search", { mailbox: alice, folder: "sent", subject });
    assert.equal(sent.messages.length, 1);
    const receipt = await ok(site, sender, "mail.delivery.get", { mailbox: alice, message: sent.messages[0].id });
    assert.equal(receipt.available, true);
    assert.equal(receipt.user, "sender");
    assert.deepEqual(Object.fromEntries(receipt.recipients.map((row: { recipient: string; status: string }) => [row.recipient, row.status])),
      { [bob]: "delivered", [team]: "delivered", [absent]: "bounced" });
    assert.ok(receipt.messageId);
    messageId = receipt.messageId;
  }, { timeout: 20_000, interval: 150 });
  return messageId;
}

async function seedCopies(phase: TestContext, site: Site, origin: string, password: string) {
  const admin = await site.person("admin", "owner"), sender = await site.person("sender", "member"), viewer = await site.person("viewer", "member");
  await site.database.accounts.addAdministrator("admin@example.com", Date.now());
  await site.database.accounts.claimAdministrator("admin@example.com", "admin");
  await ok(site, admin, "mail.admin.binding.set", { user: "sender", address: alice, bound: true });
  await ok(site, admin, "mail.admin.binding.set", { user: "viewer", address: bob, bound: true });
  await ok(site, admin, "mail.shared.create", { address: team, name: "Recovery team" });
  await ok(site, admin, "mail.shared.member.set", { mailbox: team, user: "viewer", read: true, sendAs: false, manage: false });
  const before = await ok(site, sender, "mail.signature.get", { mailbox: alice });
  await ok(site, sender, "mail.signature.update", { mailbox: alice, expectedState: before.state, text: signature });
  const sent = await ok(site, sender, "mail.message.send", { mailbox: alice, to: [team, bob, absent], subject, text,
    attachments: [{ name: "list.bin", type: "application/octet-stream", content: base64 }] });
  const read = await recipientInbox(origin, bob, password);
  await phase.waitFor(async () => assert.equal((await read()).filter(message => message.subject === subject).length, 1), { timeout: 10_000 });
  const messageId = await verifyCopies(phase, site, viewer, sender);
  assert.equal(messageId, sent.messageId);
  return { viewer, read, messageId };
}

async function installTestMail(source: string) {
  const asset = STALWART.assets[`${process.platform}-${process.arch}` as keyof typeof STALWART.assets];
  // An underscore can begin any generated base64url credential, including one retained in a backup.
  const generateSecret = () => "_" + randomBytes(24).toString("base64url").slice(1);
  const local = await addMailTest({ data: source, log() {}, generateSecret, loadClient: async () => ({ stalwartClient }),
    fetch: async (url: Parameters<typeof fetch>[0], opts?: RequestInit) => String(url) === releaseUrl(STALWART.version, asset.file) ? new Response(await readFile(archive!)) : fetch(url, opts) });
  assert.ok([local.secret, local.passwords.alice, local.passwords.bob].every(value => value.startsWith("_")));
  return local;
}

async function workspaceCommand(environment: Record<string, string>, args: string[]) {
  const { stdout } = await run(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, USER: process.env.USER, USERNAME: process.env.USERNAME, ...environment }, encoding: "utf8" });
  return JSON.parse(stdout);
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": recover live managed mail into an independent encrypted installation (MAT-05)", {
  skip: !archive || engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 180_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "workspace-native-mail-recovery-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "source"), target = join(root, "target"), set = join(root, "recovery"), keyFile = join(root, "offline.key");
  await writeFile(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const sourceUrl = await pg?.database(), targetUrl = await pg?.database();
  if (pg) assert.notEqual(sourceUrl, targetUrl);
  const staticEnvironment = { WORKSPACE_MODULES: "organization,authorization,admin,mail", WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64"), WORKSPACE_DATABASE: engine };
  const environment = (directory: string, databaseUrl?: string) => ({ ...staticEnvironment,
    WORKSPACE_DATA: directory, ...(databaseUrl && { WORKSPACE_DATABASE_URL: databaseUrl }) });
  const command = (directory: string, databaseUrl: string | undefined, args: string[]) => workspaceCommand(environment(directory, databaseUrl), args);
  const local = await installTestMail(source);
  let oldCookie: Who | undefined;
  let restoreId = "";
  await t.test("snapshot while the source is serving and require a key before copying local mail", async phase => {
    const mail = await managed(phase, source, local);
    const site = await accountsServer(phase, { ...environment(source, sourceUrl), ...mail });
    const { viewer, read } = await seedCopies(phase, site, mail.WORKSPACE_MAIL_STALWART_URL, local.passwords.bob);
    oldCookie = viewer;
    // Exercise the bootstrap written by earlier installations while the real server keeps its live database open.
    await writeFile(join(source, "mail", "config.json"), JSON.stringify({ "@type": "Sqlite", path: join(source, "mail/data/stalwart.sqlite3") }));
    const clear = join(root, "no-key");
    await assert.rejects(command(source, sourceUrl, ["backup", "--to", clear]), /customer-held backup key/);
    await assert.rejects(access(clear), { code: "ENOENT" });
    assert.equal((await command(source, sourceUrl, ["backup", "--to", set, "--key-file", keyFile])).encrypted, true);
    const manifest = JSON.parse(await readFile(join(set, "manifest.json"), "utf8"));
    const paths = manifest.parts.map((part: { path: string }) => part.path);
    assert.ok(paths.includes("data/mail/data/stalwart.sqlite3"));
    assert.ok(!paths.some((path: string) => /stalwart\.sqlite3-(wal|shm|journal)$|stalwart\.log$/.test(path)));
    const sealed = await readFile(join(set, "data/mail/connection.json"));
    assert.ok(!sealed.includes(local.secret) && !sealed.includes(local.passwords.bob));
    assert.equal((await command(target, targetUrl, ["backup", "verify", set, "--key-file", keyFile])).opened, true);
    const report = await command(target, targetUrl, ["restore", set, "--key-file", keyFile, "--apart", "--address", "https://restored.example.test"]);
    assert.equal(report.state, "held");
    restoreId = report.id;
    // The source still serves the exact credentials in the set. Starting the restored workspace must not attach to it.
    const collision: Record<string, string> = {};
    await assert.rejects(startMailTest(target, collision), /port is in use/);
    assert.deepEqual(collision, {});
    assert.equal((await read()).filter(message => message.subject === subject).length, 1);
  });
  assert.ok(restoreId);
  // Retain only the restored copy and its independent backup. An old absolute bootstrap path can no longer succeed.
  await rm(source, { recursive: true, force: true });
  await t.test("the normal launcher reopens the copy, its recipient and the original binary attachment", async phase => {
    const executable = join(target, "mail", "stalwart-" + STALWART.version, "stalwart");
    assert.equal((await stat(executable)).mode & 0o777, 0o700);
    await chmod(executable, 0o600);
    const unusable: Record<string, string> = {};
    await assert.rejects(startMailTest(target, unusable), /stopped before JMAP was ready/);
    assert.deepEqual(unusable, {});
    await chmod(executable, 0o700);
    const mail = await managed(phase, target, local);
    const site = await accountsServer(phase, { ...environment(target, targetUrl), ...mail });
    const admin = await session(site, "admin"), sender = await session(site, "sender"), viewer = await session(site, "viewer");
    assert.ok(oldCookie);
    await ok(site, admin, "workspace.restore.release", { id: restoreId });
    assert.equal((await site.capability("mail.mailbox.list", {}, oldCookie)).status, 401);
    await verifyCopies(phase, site, viewer, sender);
    await recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, alice, local.passwords.alice);
    const verifier = "{SHA256}" + createHash("sha256").update(local.secret).digest("base64");
    await assert.rejects(recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, local.user, verifier), { actual: 401 });
    const messages = await (await recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, bob, local.passwords.bob))();
    assert.equal(messages.filter(message => message.subject === subject).length, 1);
    await assert.rejects(recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, bob, randomBytes(24).toString("hex")), { actual: 401 });
    assert.equal(JSON.parse(await readFile(join(target, "mail/config.json"), "utf8")).path, "data/stalwart.sqlite3");
    assert.equal((await stat(join(target, "mail", "connection.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(target, "mail"))).mode & 0o777, 0o700);
    await assert.rejects(access(source), { code: "ENOENT" });
  });
});

test("restore a connected PostgreSQL mail server and its PostgreSQL workspace apart (MAT-05)", {
  skip: !archive || !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 180_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "workspace-postgres-mail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const address = process.env.WORKSPACE_TEST_DATABASE_URL!;
  checkMailDatabase(address);
  const pg = await startTestPostgres(address);
  t.after(() => pg.stop());
  const originalMail = await pg.database(), restoredMail = await pg.database();
  const shared = { WORKSPACE_MODULES: "organization,authorization,admin,mail", WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64"), WORKSPACE_DATABASE: "postgres" };
  const original = { ...shared, WORKSPACE_DATA: join(root, "workspace"), WORKSPACE_DATABASE_URL: await pg.database() };
  const restored = { ...shared, WORKSPACE_DATA: join(root, "restored"), WORKSPACE_DATABASE_URL: await pg.database() };
  assert.equal(new Set([originalMail, restoredMail, original.WORKSPACE_DATABASE_URL, restored.WORKSPACE_DATABASE_URL]).size, 4);
  const seed = join(root, "seed"), local = await installTestMail(seed);
  const provider = await postgresMail(root, seed, local, originalMail, restoredMail);
  const key = join(root, "offline.key"), set = join(root, "workspace-backup");
  await writeFile(key, randomBytes(32).toString("base64"), { mode: 0o600 });
  let originalMessageId = "";
  await t.test("deliver the original message to the company and its read-only shared mailbox", async phase => {
    const mail = await provider.start(phase, provider.original);
    const site = await accountsServer(phase, { ...original, ...mail });
    originalMessageId = (await seedCopies(phase, site, mail.WORKSPACE_MAIL_STALWART_URL, local.passwords.bob)).messageId;
  });

  // With both source services stopped, the two snapshots describe the same point in time.
  assert.equal((await workspaceCommand(original, ["backup", "--to", set, "--key-file", key])).encrypted, true);
  await copyMailDatabase(originalMail, restoredMail, join(root, "provider.dump"));
  const report = await workspaceCommand(restored, ["restore", set, "--key-file", key, "--apart", "--address", "https://restored.example.test"]);
  assert.equal(report.state, "held");
  await isolateOriginals(restoredMail, [originalMail, original.WORKSPACE_DATABASE_URL]);
  await t.test("recover account login, original attachment bytes and separate sending permissions", async phase => {
    const mail = await provider.start(phase, provider.recovered);
    const site = await accountsServer(phase, { ...restored, ...mail });
    await ok(site, await session(site, "admin"), "workspace.restore.release", { id: report.id });
    assert.equal(await verifyCopies(phase, site, await session(site, "viewer"), await session(site, "sender")), originalMessageId);
    const read = await recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, bob, local.passwords.bob);
    assert.equal((await read()).filter(message => message.subject === subject).length, 1);
    await assert.rejects(recipientInbox(mail.WORKSPACE_MAIL_STALWART_URL, bob, randomBytes(24).toString("hex")), { actual: 401 });
  });
});
