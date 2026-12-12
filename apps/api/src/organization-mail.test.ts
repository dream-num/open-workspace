import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FlowRunView } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { accountsServer, bearer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a reviewed organization send uses only its assigned native mail address", async t => {
  const { firstDayInbox } = await import(new URL("../../../tests/support/first-day-inbox.ts", import.meta.url).href);
  const inbox = await firstDayInbox();
  t.after(() => inbox.stop());
  const web = process.env.WORKSPACE_TEST_MAIL_WEB_ROOT;
  const { freePort } = await import(new URL("../../../tests/support/first-run.ts", import.meta.url).href);
  const port = web ? await freePort() : undefined;
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let events!: Events, tasks!: Tasks;
  const modules = installed.map(module => module.manifest.id !== "automation" ? module : { ...module, start(...args: Parameters<typeof module.start>) {
    events = args[1].get(EVENTS); tasks = args[1].get(TASKS);
    return module.start(...args);
  } });
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,mail,notifications",
    WORKSPACE_WORKER: "off", ...(web && { WORKSPACE_WEB_ROOT: web, WORKSPACE_URL: "http://127.0.0.1:" + port }), ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, modules).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("owner", "owner"), reviewer = await site.person("reviewer", "member"), employee = await site.person("employee", "member");
  async function ok(id: string, input: object, who: Headers = admin) {
    const value = await site.capability(id, input, who);
    assert.equal(value.status, 200, id + ": " + JSON.stringify(value.body));
    return value.body;
  }
  for (const [name, value] of [["mode", "test"], ["url", inbox.url], ["secret", inbox.secret]]) {
    await ok("admin.setting.change", { key: "mail.native." + name, value, expectedVersion: 0 });
  }
  const { account, credential } = await ok("identity.serviceaccount.create", { name: "Operations", responsible: "employee", purpose: "Reviewed organization mail" });
  const signed = await site.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret });
  const raw = bearer(signed.body.access_token);
  const address = "alice@openworkspace.test", recipient = "bob@openworkspace.test";
  const assign = { serviceAccount: account.id, address, bound: true };
  assert.equal((await site.capability("mail.admin.binding.set", assign, employee)).status, 403);
  await site.organization("separate", "Other organization");
  const foreignAdmin = await site.person("foreign-admin", "owner", "separate");
  assert.equal((await site.capability("mail.admin.binding.set", assign, foreignAdmin)).status, 400);
  const invalid = await site.capability("mail.admin.binding.set", { ...assign, user: "reviewer" }, admin);
  assert.equal(invalid.status, 400);
  await ok("mail.admin.binding.set", { user: "reviewer", address: recipient, bound: true });
  assert.equal((await site.capability("mail.admin.binding.set", { ...assign, address: recipient }, admin)).status, 409);
  const origin = port ? await site.server.app.listen({ host: "127.0.0.1", port }) : undefined;
  async function grant(bound: boolean) {
    if (!origin) return ok("mail.admin.binding.set", { ...assign, bound });
    const { assignOrganizationSender } = await import(new URL("../../../tests/support/organization-mail-browser.ts", import.meta.url).href);
    await assignOrganizationSender(origin, admin.cookie, account.id, address, bound, process.env.WORKSPACE_TEST_MAIL_SCREENSHOT);
  }
  await grant(true);
  await ok("mail.admin.binding.set", assign);
  const changes = await ok("admin.event.list", { type: "mail.sender.changed" });
  assert.equal(changes.length, 1);
  assert.equal((await site.capability("mail.admin.binding.set", { user: "employee", address, bound: true }, admin)).status, 409);
  assert.equal((await ok("mail.admin.overview.get", {})).serviceSenders[0].serviceAccount, account.id);
  assert.deepEqual((await ok("mail.mailbox.list", {}, raw)).mailboxes, []);
  assert.ok([403, 404].includes((await site.capability("mail.message.search", { mailbox: address }, raw)).status));
  assert.ok([403, 404].includes((await site.capability("mail.message.search", { mailbox: address }, reviewer)).status));
  const denied = (await site.mcp("tools/call", { name: "mail_message_search", arguments: { mailbox: address } }, raw)).body;
  assert.ok(denied.result?.isError || denied.error);
  const message = { mailbox: address, to: [recipient], subject: "Internal organization update", text: "Reviewed report paragraph.\n".repeat(335) + "Final signed-off figure: 47." };
  const received = async () => (await ok("mail.message.search", { mailbox: recipient, folder: "inbox", subject: message.subject }, reviewer)).messages as { id: string; subject: string; from: string }[];
  assert.notEqual((await site.capability("mail.message.send", message, raw)).status, 200);
  const flow = await ok("automation.flow.create", { definition: { document: { dsl: "1.0.0", namespace: "default", name: "reviewed-mail", version: "1.0.0" },
    do: [{ send: { call: "mail.message.send:1@default", with: message } }] } });
  await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id, taskOwner: "reviewer" });
  const start = async () => (await ok("automation.flow.run", { id: flow.id, mode: "live" })).run as string;
  async function until(id: string, state: string) {
    const deadline = Date.now() + 15_000;
    for (;;) {
      await events.dispatch(); await tasks.tick(); await tasks.idle();
      const view: FlowRunView = await ok("automation.run.get", { id });
      if (view.state === state) return view;
      assert.ok(!["failed", "done", "cancelled"].includes(view.state) && Date.now() < deadline, JSON.stringify(view));
      await delay(40);
    }
  }
  const first = await start();
  const request = (await until(first, "waiting")).steps[0].awaiting?.request;
  assert.ok(request);
  const review = await ok("workspace.request.get", { id: request }, reviewer);
  assert.deepEqual(review.shown.recipients, [recipient]);
  assert.deepEqual(review.input, message);
  const list = await ok("workspace.request.list", { role: "decider" }, reviewer);
  assert.equal(list.find((row: { id: string }) => row.id === request).input, undefined);
  assert.equal((await site.capability("workspace.request.get", { id: request }, employee)).status, 404);
  assert.deepEqual(await received(), []);
  assert.notEqual((await site.capability("workspace.request.decide", { id: request, decision: "approve" }, employee)).status, 200);
  await ok("workspace.request.decide", { id: request, decision: "approve" }, reviewer);
  await until(first, "done");
  await t.waitFor(async () => assert.equal((await received()).length, 1), { timeout: 10_000 });
  const [summary] = await received();
  assert.equal(summary.from, address);
  const thread = await ok("mail.thread.get", { mailbox: recipient, message: summary.id }, reviewer);
  assert.equal(thread.messages[0].text.trim(), message.text);
  assert.deepEqual(thread.messages[0].to, [recipient]);
  const audit = await ok("admin.audit.list", { capability: "mail.message.send" }) as { outcome: string; actor: { id: string }; operation?: { confirmedBy?: string } }[];
  assert.deepEqual(audit.filter(entry => entry.outcome === "done").map(entry => [entry.actor.id, entry.operation?.confirmedBy]), [[account.id, request]]);
  assert.equal((await ok("workspace.request.get", { id: request }, reviewer)).decidedBy.id, "reviewer");
  const second = await start();
  const waiting = (await until(second, "waiting")).steps[0].awaiting?.request;
  assert.ok(waiting);
  await ok("workspace.request.decide", { id: waiting, decision: "approve" }, reviewer);
  await grant(false);
  await ok("mail.admin.binding.set", { user: "employee", address, bound: true });
  await until(second, "failed");
  await ok("mail.admin.binding.set", { user: "employee", address, bound: false });
  await ok("mail.admin.binding.set", assign);
  const third = await start();
  const old = (await until(third, "waiting")).steps[0].awaiting?.request;
  assert.ok(old);
  await ok("workspace.request.decide", { id: old, decision: "approve" }, reviewer);
  await ok("mail.admin.binding.set", { ...assign, bound: false });
  await ok("mail.admin.binding.set", assign);
  const renewed = (await until(third, "waiting")).steps[0].awaiting?.request;
  assert.ok(renewed && renewed !== old);
  await ok("workspace.request.decide", { id: renewed, decision: "decline" }, reviewer);
  await until(third, "failed");
  assert.equal((await received()).length, 1);
});
