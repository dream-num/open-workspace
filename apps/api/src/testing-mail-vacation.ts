import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { qualifySignature } from "./testing-mail-signature.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

interface Reply { state: string; enabled: boolean; subject?: string; text?: string; restriction?: string }
export async function qualifyVacation(t: TestContext, engine: "sqlite" | "postgres", mail: { url: string; secret: string; web?: { root: string; port: number; qualify(origin: string, cookie: string): Promise<void> }; signed?(subject: string, text: string): Promise<void>; observe?(subject: string): Promise<void> }) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const fixture = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,localization,mail",
    ...(mail.web && { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_WEB_ROOT: mail.web.root, WORKSPACE_URL: "http://127.0.0.1:" + mail.web.port }),
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const { server, person, app, confirm, mcp, capability } = fixture;
  const bob = await person("bob", "member", "default", 180_000), alice = await person("alice", "member"), admin = await person("owner", "owner");
  const call = async <T = unknown>(id: string, input: object, headers: Headers) => {
    const res = await capability(id, input, headers);
    assert.equal(res.status, 200, id + ": " + JSON.stringify(res.body));
    return res.body as T;
  };
  const box = "bob@openworkspace.test", other = "alice@openworkspace.test";
  for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", mail.url], ["mail.stalwart.secret", mail.secret]]) {
    await call("admin.setting.change", { key, value, expectedVersion: 0 }, admin);
  }
  await call("mail.admin.binding.set", { user: "bob", address: box, bound: true }, admin);
  const listed = async (headers: Headers) => (await call<{ mailboxes: { address: string; personalSettings?: boolean }[] }>("mail.mailbox.list", {}, headers)).mailboxes;
  assert.equal((await listed(bob)).find(row => row.address === box)?.personalSettings, true);
  assert.equal((await listed(admin)).find(row => row.address === box)?.personalSettings, undefined);
  const get = (headers: Headers) => capability("mail.vacation.get", { mailbox: box }, headers);
  assert.equal((await get(alice)).status, 403);
  assert.equal((await get(admin)).status, 403, "an administrator's test-mailbox shortcut gives no personal responder");
  const before = await call<Reply>("mail.vacation.get", { mailbox: box }, bob);
  assert.equal(before.enabled, false);
  const grant = kindGrant("mail.mailbox", "read", "change");
  const allowed = await app("Vacation responder", bob, { items: [{ ...grant, resource: { ...grant.resource, id: box } }] });
  const unrelated = await app("Unrelated mailbox", bob, { items: [{ ...grant, resource: { ...grant.resource, id: other } }] });
  assert.equal((await get(unrelated.headers)).status, 403);
  const subject = "Away during our " + engine + " drill";
  const input = { mailbox: box, expectedState: before.state, enabled: true, message: { subject, text: "Thank you for writing while I am away.",
    start: new Date(Date.now() - 86_400_000).toISOString(), end: new Date(Date.now() + 86_400_000).toISOString() } };
  const ordinary = await app("Send to one person", bob, { items: [{ ...kindGrant("mail.mailbox", "send_as"),
    resource: { kind: "mail.mailbox", id: box }, audience: [other] }] });
  assert.equal((await capability("mail.vacation.update", input, ordinary.headers)).status, 403);
  const save = async () => (await mcp("tools/call", { name: "mail_vacation_update", arguments: input }, allowed.headers)).body.result as {
    isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
  const waiting = await save();
  assert.ok(waiting.isError);
  assert.equal((await call<Reply>("mail.vacation.get", { mailbox: box }, bob)).enabled, false);
  assert.equal(await confirm(waiting.structuredContent, bob), true);
  const updated = await save();
  assert.ok(!updated.isError, updated.content[0]?.text);
  const current = JSON.parse(updated.content[0].text) as Reply;
  assert.equal(current.enabled, true);
  assert.equal(current.subject, subject);
  assert.equal(current.restriction, undefined, "a plain-text reply remains editable");
  assert.notEqual(current.state, before.state);
  assert.equal((await capability("mail.vacation.update", { ...input, message: { text: "An obsolete edit" } }, bob)).status, 409);
  await mail.observe?.(subject);
  const ended = await call<Reply>("mail.vacation.update", { mailbox: box, expectedState: current.state, enabled: false }, bob);
  assert.equal(ended.enabled, false);
  assert.equal(ended.subject, subject);
  await qualifySignature(fixture, bob, alice, box, other, mail.signed);
  if (mail.web) {
    const origin = await server.app.listen({ port: mail.web.port, host: "127.0.0.1" });
    await call("localization.preferences.update", { changes: { timeZone: { value: "America/New_York", expectedVersion: 0 }, followDevice: { value: false, expectedVersion: 0 } } }, bob);
    await mail.web.qualify(origin, bob.cookie);
  }
  await call("mail.admin.binding.set", { user: "bob", address: box, bound: false }, admin);
  assert.equal((await get(allowed.headers)).status, 403);
  assert.equal((await capability("mail.signature.get", { mailbox: box }, bob)).status, 403);
}
