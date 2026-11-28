import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { memoryMail } from "./memory.ts";
import { stalwartClient, stalwartProvider } from "./providers/stalwart.ts";
import { createMail, OUTSIDE_ADDRESS } from "./service.ts";
import { addressProblem, mailSettingsOf } from "./settings.ts";

/*
 * The Stalwart provider and Mail's service against the JMAP stand-in of tests/support (MAIL-001 to MAIL-004, MAIL-011,
 * MAT-01), not against a running Stalwart: the stand-in answers the requests the provider makes as Stalwart 1.2.0's
 * sources say it does.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const SECRET = "stand-in-admin-secret";

async function launch(context: TestContext, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}`, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

const context = (role: "owner" | "admin" | "member" = "admin"): ExecutionContext => ({
  workspace: "default", role, actor: { kind: "person", id: "ada" }, scopes: ["read", "write"], channel: "http", requestId: "test",
} as unknown as ExecutionContext);

/** Settings as an organization would have them, without the configuration service. */
function reader(values: Record<string, ConfigValue | undefined>, secret?: string) {
  return {
    value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined,
    secret: async () => secret,
  };
}

test("the provider signs in as each person with the administrator's master login, sends, reads and is refused outside the domain", async (t) => {
  const url = await launch(t);
  const client = stalwartClient({ url, user: "admin", secret: SECRET });
  assert.deepEqual((await client.domains()).map((domain) => domain.name), ["openworkspace.test"]);
  assert.deepEqual((await client.accounts()).map((account) => account.address).sort(), ["alice@openworkspace.test", "bob@openworkspace.test"]);

  // Stalwart names its public address in the session; the provider keeps to the one it was given.
  const sent = await client.send("alice@openworkspace.test", { send: "s1", messageId: "<m1@openworkspace.test>", from: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Hello Bob", text: "From Alice" });
  assert.equal(sent.state, "submitted");
  assert.ok(sent.submission);
  const inbox = await client.list("bob@openworkspace.test", 10);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].subject, "Hello Bob");
  assert.equal(inbox[0].from, "alice@openworkspace.test");
  assert.equal(inbox[0].messageId, "m1@openworkspace.test");
  assert.equal(inbox[0].unread, true);
  // Alice's copy went to Sent, not to her inbox.
  assert.equal((await client.list("alice@openworkspace.test", 10)).length, 0);

  const mixed = { send: "s2", messageId: "m2@openworkspace.test", from: "alice@openworkspace.test", to: [OUTSIDE_ADDRESS, "bob@openworkspace.test"], subject: "Mixed", text: "" };
  const outside = await client.send("alice@openworkspace.test", mixed);
  assert.equal(outside.state, "partial");
  assert.deepEqual(outside.recipients.map((recipient) => recipient.state), ["refused", "accepted"]);
  assert.match(outside.recipients[0].reply ?? "", /^5/);
  const replay = await client.send("alice@openworkspace.test", mixed, { retry: true });
  assert.equal(replay.found, true);
  assert.equal(replay.state, "partial");
  assert.deepEqual(replay.recipients, outside.recipients);
  assert.equal((await client.list("bob@openworkspace.test", 10)).filter((message) => message.messageId === mixed.messageId).length, 1);

  // Sending as someone else is refused by the instance's identities.
  await assert.rejects(client.send("alice@openworkspace.test", { send: "s3", messageId: "m3@openworkspace.test", from: "bob@openworkspace.test", to: ["alice@openworkspace.test"], subject: "", text: "" }), { code: "forbidden" });
  // A wrong secret and an instance that does not answer are said as such, without the secret.
  await assert.rejects(stalwartClient({ url, user: "admin", secret: "wrong" }).domains(), (error: Error & { code?: string }) => error.code === "unavailable" && !error.message.includes("wrong"));
  await assert.rejects(stalwartClient({ url: "http://127.0.0.1:9", user: "admin", secret: SECRET }, { timeoutMs: 2000 }).domains(), { code: "unavailable" });
});

test("a test instance's address stays on the machine, and a connected one's goes over HTTPS (MAIL-063)", () => {
  assert.equal(addressProblem("test", "http://127.0.0.1:8025"), undefined);
  assert.equal(addressProblem("test", "http://localhost:8025"), undefined);
  assert.match(addressProblem("test", "http://mail.example.com") ?? "", /this machine/);
  assert.equal(addressProblem("connected", "https://mail.example.com"), undefined);
  assert.match(addressProblem("connected", "http://mail.example.com") ?? "", /HTTPS/);
  assert.match(addressProblem("connected", "ftp://mail.example.com") ?? "", /HTTP/);
});

test("Mail says it is not configured, shows its instance to administrators, tests it and lists the test mailboxes (MAT-01)", async (t) => {
  const url = await launch(t);
  const published: { type: string; data: unknown }[] = [];
  const events = { publish: async (_context: unknown, type: string, data: unknown) => { published.push({ type, data }); } };
  const make = (values: Record<string, ConfigValue | undefined>, secret?: string) => {
    const settings = mailSettingsOf(reader(values, secret));
    return createMail({ settings, provider: stalwartProvider((workspace) => settings.connection(workspace)), repository: memoryMail(), events: events as never, wait: async () => {} });
  };

  // Nothing set: Mail is off and says what to do.
  const off = make({});
  const status = await off.status(context());
  assert.equal(status.mode, "off");
  assert.equal(status.configured, false);
  assert.match(status.reason ?? "", /Admin › Apps › Mail/);
  assert.ok(status.abilities.every((ability) => !ability.available && ability.reason));
  const overview = await off.overview(context());
  assert.equal(overview.testCommand, "open-workspace add mail --test");
  assert.deepEqual(overview.domains, []);
  await assert.rejects(off.testConnection(context()), { code: "not_configured" });
  assert.deepEqual(await off.mailboxes(context()), []);

  // The deployment turned self-hosted mail off: the mode is off whatever the organization chose.
  assert.equal((await make({ "mail.selfHosted": false, "mail.stalwart.mode": "test", "mail.stalwart.url": url }, SECRET).status(context())).mode, "off");
  // A test instance named on another machine is refused with why.
  const elsewhere = await make({ "mail.stalwart.mode": "test", "mail.stalwart.url": "http://mail.example.com" }, SECRET).status(context());
  assert.equal(elsewhere.ready, false);
  assert.match(elsewhere.reason ?? "", /this machine/);

  const mail = make({ "mail.stalwart.mode": "test", "mail.stalwart.url": url }, SECRET);
  const ready = await mail.overview(context());
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.domains, ["openworkspace.test"]);
  assert.equal(ready.accounts, 2);
  assert.deepEqual(ready.testMailboxes, [{ address: "alice@openworkspace.test", name: "Alice" }, { address: "bob@openworkspace.test", name: "Bob" }]);
  assert.ok(ready.abilities.every((ability) => ability.available));

  const tested = await mail.testConnection(context());
  assert.deepEqual(tested.checks.map((check) => [check.step, check.ok]), [["session", true], ["domains", true], ["send", true], ["receive", true], ["outside", true]], JSON.stringify(tested));
  assert.equal(tested.ok, true);
  assert.deepEqual(published, [{ type: "mail.connection.tested", data: { mode: "test", ok: true, failed: [], address: url } }]);

  // MAIL-011: the administrators have Alice and Bob, Alice first; a member has none.
  assert.deepEqual((await mail.mailboxes(context("owner"))).map((mailbox) => mailbox.address), ["alice@openworkspace.test", "bob@openworkspace.test"]);
  assert.deepEqual(await mail.mailboxes(context("member")), []);

  // An instance that would relay outside the demonstration domain fails the test, which says so.
  const relaying = await launch(t, { JMAP_SEED: "0" });
  const admin = stalwartClient({ url: relaying, user: "admin", secret: SECRET });
  assert.deepEqual(await admin.domains(), []);
  const failing = await make({ "mail.stalwart.mode": "test", "mail.stalwart.url": relaying }, SECRET).testConnection(context());
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.checks.map((check) => [check.step, check.ok]), [["session", true], ["domains", false]]);
});
