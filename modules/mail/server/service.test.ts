import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { inOwnConversation } from "@open-workspace/server-core/capabilities";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { memoryMail } from "./memory.ts";
import { nativeClient, nativeProvider } from "./providers/native.ts";
import { createMail, OUTSIDE_ADDRESS } from "./service.ts";
import { addressProblem, mailSettings, mailSettingsOf, nativeAddressProblem } from "./settings.ts";

/*
 * The native mail provider and Mail's service against the native mail stand-in of tests/support (MAIL-001 to MAIL-004,
 * MAIL-011, MAT-01): the stand-in implements the `/internal/v1/*` contract consumed by `nativeClient` and `nativeProvider`.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const SECRET = "stand-in-admin-secret";

async function launch(context: TestContext, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET, ...env }, stdio: ["ignore", "pipe", "inherit"] });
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

function policySettings() {
  const repository = memoryConfig();
  const configuration = createConfiguration({
    definitions: mailSettings, repository, secrets: sealedSecrets(repository, Buffer.alloc(32)),
    deployment: { values: new Map(), unknown: [] },
  });
  const settings = mailSettingsOf(configuration);
  return { settings, configuration, provider: nativeProvider(workspace => settings.nativeConnection(workspace)), repository: memoryMail() };
}

test("BP25: a private assistant resolves targets once without repeating the directory for each mailbox", async () => {
  const mail = createMail({
    ...policySettings(),
    memberships: { of: async () => [], listMembersForReview: async () => [{ userId: "ada", name: "Ada", role: "admin", state: "active" }] },
  });
  const admin = context();
  const assistant = inOwnConversation({ ...admin, actor: { ...admin.actor, agent: { id: "assistant", name: "Assistant" } } });
  const organization = await mail.external.inspect(assistant, { scope: "organization" });
  const target = { scope: "user" as const, id: "ada" };
  const { targets, ...policy } = await mail.external.inspect(admin, target);
  assert.deepEqual(targets, [{ ...target, name: "Ada" }]);
  assert.deepEqual(organization.targets, targets);
  assert.deepEqual(await mail.external.inspect(assistant, target), policy);
});

test("BP25: an assistant cannot silently clear a group outbound override or activate a paused address", async () => {
  const id = "help";
  const address = "help@example.test";
  const settings = policySettings();
  const mail = createMail({
    ...settings,
    memberships: {
      of: async () => [],
      listGroupsForReview: async () => [{ id, name: "Help", kind: "standard", email: address, directUserIds: [], directChildGroupIds: [] }],
      mailGroup: async () => ({ name: "Help", email: address, manager: false, member: false, managers: [], recipients: [] }),
    },
  });
  const admin = context();
  const assistant = inOwnConversation({ ...admin, actor: { ...admin.actor, agent: { id: "assistant", name: "Assistant" } } });
  const options = { active: false, sendAs: "off", reply: "sender" } as const;
  await settings.repository.putGroupRoute({ workspace: admin.workspace, groupId: id, address, version: 1, outbound: true, ...options }, 0);
  const input = { scope: "address" as const, id, expectedAddress: address, version: "1", options };
  await assert.rejects(mail.external.change(assistant, input), { code: "invalid_input" });
  await assert.rejects(mail.external.change(assistant, { ...input, outbound: true, expectedAddress: undefined }), { code: "invalid_input" });
  await assert.rejects(mail.external.change(assistant, { ...input, outbound: true, options: { ...options, active: undefined } }), { code: "invalid_input" });
  await assert.rejects(mail.external.change(assistant, { ...input, outbound: true, inheritOutbound: true }), { code: "invalid_input" });
  assert.equal((await mail.external.inspect(admin, input)).version, "1");
  const denied = await mail.external.change(assistant, { ...input, outbound: false });
  assert.equal(denied.own.outbound, false);
  await assert.rejects(mail.external.change(assistant, { ...input, version: denied.version }), { code: "invalid_input" });
  const cleared = await mail.external.change(assistant, { ...input, version: denied.version, inheritOutbound: true });
  assert.equal(cleared.own.outbound, undefined);
  assert.equal(cleared.options?.active, false);
  const kept = await mail.external.change(assistant, { ...input, version: cleared.version });
  assert.equal(kept.sources.outbound.layer, "default");
  // Existing clients retain replacement semantics.
  const custom = await mail.external.change(admin, { ...input, version: kept.version, outbound: true });
  const restored = await mail.external.change(admin, { ...input, expectedAddress: undefined, version: custom.version });
  assert.equal(restored.own.outbound, undefined);
});

test("BP25: exact address review honors membership visibility and reports partial coverage", async () => {
  const groups = ["help", "help-east"].map(id => ({
    id, name: "Support", kind: "standard" as const, email: id + "@example.test", directUserIds: [], directChildGroupIds: [],
  }));
  const members = Array.from({ length: 12 }, (_, index) => ({ userId: String(index), name: "Person " + index }));
  let visible = false;
  const mail = createMail({
    ...policySettings(),
    memberships: {
      of: async () => [], listGroupsForReview: async () => groups,
      groupAllowsSelfJoin: async () => true, canSeeGroupMembers: async () => visible,
      mailGroup: async (_, id) => ({
        name: "Support", email: id + "@example.test", manager: false, member: false, managers: [], recipients: [],
        members, moderationPolicy: "all_messages", distributionEnabled: false,
      }),
    },
  });
  const query = { scope: "address" as const, id: "help-east@example.test" };
  const admin = context();
  const hidden = await mail.external.inspect(admin, query);
  assert.equal(hidden.groupId, "help-east");
  assert.deepEqual(hidden.matchedGroup, { name: "Support", by: "exactEmail", sameNameCount: 2 });
  assert.equal((await mail.external.inspect(admin, { ...query, id: hidden.groupId })).matchedGroup?.by, "id");
  assert.equal(hidden.review, undefined);
  visible = true;
  const { review } = await mail.external.inspect(admin, query);
  assert.equal(review?.total, members.length);
  assert.equal(review?.complete, false);
  assert.equal(review?.members.length, 10);
  assert.equal(review?.selfJoin, true);
  assert.equal(review?.distributionEnabled, false);
  assert.equal(review?.moderationPolicy, "all_messages");
  assert.ok(review?.members.every(m => !m.hasMailbox && !m.subscribed && m.sendAs === "off"));
  groups[0].email = query.id;
  await assert.rejects(mail.external.inspect(admin, query), { code: "invalid_input" });
});

test("the native provider connects with the internal bearer secret, sends, reads and refuses outside the domain", async (t) => {
  const url = await launch(t);
  const client = nativeClient({ url, secret: SECRET }, { workspace: "default" });
  assert.deepEqual((await client.domains()).map((domain) => domain.name), ["openworkspace.test"]);
  assert.deepEqual((await client.accounts()).map((account) => account.address).sort(), ["alice@openworkspace.test", "bob@openworkspace.test"]);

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
  assert.equal((await client.list("bob@openworkspace.test", 10)).filter((message) => message.messageId === mixed.messageId).length, 1);

  // A wrong secret and an instance that does not answer are said as such, without the secret.
  await assert.rejects(nativeClient({ url, secret: "wrong" }, { workspace: "default" }).domains(), (error: Error & { code?: string }) => error.code === "unavailable" && !error.message.includes("wrong"));
  await assert.rejects(nativeClient({ url: "http://127.0.0.1:9", secret: SECRET }, { workspace: "default", timeoutMs: 2000 }).domains(), { code: "unavailable" });
});

test("a test instance's address stays on the machine, and a connected one's goes over HTTPS or unix:// (MAIL-063)", () => {
  assert.equal(addressProblem("test", "http://127.0.0.1:8025"), undefined);
  assert.equal(addressProblem("test", "http://localhost:8025"), undefined);
  assert.match(addressProblem("test", "http://mail.example.com") ?? "", /this machine/);
  assert.equal(addressProblem("connected", "https://mail.example.com"), undefined);
  assert.match(addressProblem("connected", "http://mail.example.com") ?? "", /HTTPS/);
  assert.match(addressProblem("connected", "ftp://mail.example.com") ?? "", /HTTP/);
  assert.equal(nativeAddressProblem("test", "unix:///var/run/open-workspace-mail.sock"), undefined);
  assert.equal(nativeAddressProblem("connected", "unix:///var/run/open-workspace-mail.sock"), undefined);
  assert.match(nativeAddressProblem("connected", "http://mail.example.com") ?? "", /HTTPS/);
});

test("Mail says it is not configured, shows its instance to administrators, tests it and lists the test mailboxes (MAT-01)", async (t) => {
  const url = await launch(t);
  const published: { type: string; data: unknown }[] = [];
  const events = { publish: async (_context: unknown, type: string, data: unknown) => { published.push({ type, data }); } };
  const make = (values: Record<string, ConfigValue | undefined>, secret?: string) => {
    const settings = mailSettingsOf(reader(values, secret));
    return createMail({ settings, provider: nativeProvider((workspace) => settings.nativeConnection(workspace)), repository: memoryMail(), events: events as never, wait: async () => {} });
  };

  // Nothing set: Mail is off and says what to do.
  const off = make({});
  const status = await off.status(context());
  assert.equal(status.mode, "off");
  assert.equal(status.configured, false);
  assert.match(status.reason ?? "", /Admin › Apps › Mail/);
  assert.ok(status.abilities.every((ability) => !ability.available && ability.reason));
  const overview = await off.overview(context());
  assert.equal(overview.testCommand, "ows add mail --test");
  assert.deepEqual(overview.domains, []);
  await assert.rejects(off.testConnection(context()), { code: "not_configured" });
  assert.deepEqual(await off.mailboxes(context()), []);

  // The deployment turned self-hosted mail off: the mode is off whatever the organization chose.
  assert.equal((await make({ "mail.selfHosted": false, "mail.native.mode": "test", "mail.native.url": url }, SECRET).status(context())).mode, "off");
  // A test instance named on another machine is refused with why.
  const elsewhere = await make({ "mail.native.mode": "test", "mail.native.url": "http://mail.example.com" }, SECRET).status(context());
  assert.equal(elsewhere.ready, false);
  assert.match(elsewhere.reason ?? "", /this machine/);

  const mail = make({ "mail.native.mode": "test", "mail.native.url": url }, SECRET);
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

  // An instance without the demonstration domain fails the test, which says so.
  const empty = await launch(t, { NATIVE_MAIL_SEED: "0" });
  const admin = nativeClient({ url: empty, secret: SECRET }, { workspace: "default" });
  assert.deepEqual(await admin.domains(), []);
  const failing = await make({ "mail.native.mode": "test", "mail.native.url": empty }, SECRET).testConnection(context());
  assert.equal(failing.ok, false);
  assert.deepEqual(failing.checks.map((check) => [check.step, check.ok]), [["session", true], ["domains", false]]);
});
