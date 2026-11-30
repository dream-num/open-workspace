import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FlowRunView } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a team calendar change waits for the current service task owner or organization administrators", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  // Advance the real queues explicitly: approval and reassignment can be committed before the worker resumes the act.
  let tasks!: Tasks;
  let events!: Events;
  const modules = installed.map(module => module.manifest.id === "automation" ? { ...module, start(...args: Parameters<typeof module.start>) {
    const [, services] = args;
    tasks = services.get(TASKS);
    events = services.get(EVENTS);
    return module.start(...args);
  } } : module);
  async function tick() { await events.dispatch(); await tasks.tick(); await tasks.idle(); }
  const site = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,calendar,mail,notifications",
    WORKSPACE_WORKER: "off", ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, modules)
    .finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("ada", "owner"), second = await site.person("grace", "admin"), bob = await site.person("bob", "member"), custodian = await site.person("carol", "member");
  const ok = async (id: string, input: object, who = admin) => {
    const res = await site.capability(id, input, who);
    assert.equal(res.status, 200, id + ": " + JSON.stringify(res.body));
    return res.body;
  };
  const { account } = await ok("identity.serviceaccount.create", { name: "Coordination", responsible: "carol", purpose: "Arrange approved team meetings" });
  const calendar = await ok("calendar.calendar.create", { name: "Operations", timeZone: "UTC" });
  await ok("calendar.access.share", { calendar: calendar.id, subject: { kind: "user", id: account.id }, level: "write" });
  const appointment = { calendar: calendar.id, title: "Shared planning", time: { kind: "allDay", start: "2027-01-12", end: "2027-01-13" } };
  const flow = await ok("automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "planning", version: "1.0.0" },
    do: [{ schedule: { call: "calendar.event.create:1@default", with: appointment } }],
  } });
  const turnOn = { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id };
  assert.equal((await ok("automation.flow.turnon", turnOn)).service.taskOwnerVersion, 0);
  const assign = (taskOwner: string | null, expectedVersion: number) => ({ id: flow.id, serviceAccount: account.id, taskOwner, expectedVersion });
  assert.equal((await site.capability("automation.flow.taskowner.set", assign("bob", 0), custodian)).status, 403);
  await site.person("guest", "guest");
  assert.equal((await site.capability("automation.flow.taskowner.set", assign("guest", 0), admin)).status, 400);
  const assigned = (await site.mcp("tools/call", { name: "automation_flow_taskowner_set", arguments: assign("bob", 0) }, admin)).body.result;
  assert.ok(assigned && !assigned.isError, JSON.stringify(assigned));
  assert.deepEqual(JSON.parse(assigned.content[0].text).service.taskOwner, "bob");
  assert.equal((await site.capability("automation.flow.taskowner.set", assign(null, 0), admin)).status, 409);
  await ok("drive.access.grant", { id: flow.id, subject: { kind: "user", id: "carol" }, role: "editor" });
  assert.notEqual((await site.capability("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, custodian)).status, 200);

  const run = async () => (await ok("automation.flow.run", { id: flow.id, mode: "live" })).run as string;
  async function state(id: string, wanted: string) {
    const deadline = Date.now() + 12_000;
    for (;;) {
      await tick();
      const view: FlowRunView = await ok("automation.run.get", { id });
      if (view.state === wanted) return view;
      assert.ok(!["failed", "done", "cancelled"].includes(view.state) && Date.now() < deadline, JSON.stringify(view));
      await delay(40);
    }
  }
  const occurrences = async () => (await ok("calendar.event.list", { calendars: [calendar.id], from: "2027-01-11T00:00:00Z", to: "2027-01-14T00:00:00Z" })).occurrences;
  const first = await run();
  const request = (await state(first, "waiting")).steps[0].awaiting?.request;
  assert.ok(request);
  const decision = { id: request, decision: "approve" };
  assert.equal((await ok("workspace.request.get", { id: request }, bob)).mayDecide, true);
  for (const who of [custodian, second, admin]) assert.notEqual((await site.capability("workspace.request.decide", decision, who)).status, 200);
  assert.equal((await occurrences()).length, 0);
  await ok("workspace.request.decide", decision, bob);
  await state(first, "done");
  assert.equal((await occurrences()).length, 1);

  const later = await run();
  const waiting = (await state(later, "waiting")).steps[0].awaiting?.request;
  assert.ok(waiting);
  await ok("organization.member.update", { userId: "bob", state: "suspended" });
  for (const who of [admin, second]) assert.equal((await ok("workspace.request.get", { id: waiting }, who)).mayDecide, true);
  assert.notEqual((await site.capability("workspace.request.decide", { id: waiting, decision: "approve" }, custodian)).status, 200);
  const answers = await Promise.all([admin, second].map(who => site.capability("workspace.request.decide", { id: waiting, decision: "approve" }, who)));
  assert.equal(answers.filter(res => res.status === 200).length, 1);
  await state(later, "done");
  assert.equal((await occurrences()).length, 2);

  // A reviewed mutation must still be authorized when the worker claims it, even if the same person is appointed again.
  await ok("organization.member.update", { userId: "bob", state: "active" });
  const old = await run();
  const approved = (await state(old, "waiting")).steps[0].awaiting?.request;
  assert.ok(approved);
  await ok("workspace.request.decide", { id: approved, decision: "approve" }, bob);
  await ok("automation.flow.taskowner.set", assign(null, 1));
  await ok("automation.flow.taskowner.set", assign("bob", 2));
  for (let n = 0; n < 10; n++) await tick();
  assert.equal((await occurrences()).length, 2);
  assert.notEqual((await ok("automation.run.get", { id: old })).state, "done");

  // In the local mail fixture Alice is the administrator’s own mailbox. Appointing a task owner grants no right to send from it.
  const { firstDayInbox } = await import(new URL("../../../tests/support/first-day-inbox.ts", import.meta.url).href);
  const local = await firstDayInbox();
  t.after(() => local.stop());
  for (const [name, value] of [["mode", "test"], ["url", local.url], ["secret", local.secret]]) {
    await ok("admin.setting.change", { key: "mail.stalwart." + name, value, expectedVersion: 0 });
  }
  const mailbox = "alice@openworkspace.test";
  assert.ok((await ok("mail.mailbox.list", {})).mailboxes.some((entry: { address: string }) => entry.address === mailbox));
  const mail = await ok("automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "private-mail", version: "1.0.0" },
    do: [{ send: { call: "mail.message.send:1@default", with: { mailbox, to: ["bob@example.test"], subject: "Fixture", text: "Internal fixture" } } }],
  } });
  await ok("automation.flow.turnon", { id: mail.id, revision: mail.draftRevision, serviceAccount: account.id, taskOwner: "bob" });
  const sending = await ok("automation.flow.run", { id: mail.id, mode: "live" });
  for (let n = 0; n < 10; n++) await tick();
  const outcome: FlowRunView = await ok("automation.run.get", { id: sending.run });
  if (outcome.state === "waiting") {
    const review = outcome.steps[0].awaiting?.request;
    assert.ok(review);
    await ok("workspace.request.decide", { id: review, decision: "approve" }, bob);
  }
  const refused = await state(sending.run, "failed");
  assert.ok(["forbidden", "not_found"].includes(refused.error?.code ?? ""), JSON.stringify(refused));
  assert.deepEqual(await ok("admin.event.list", { type: "mail.message.sent" }), []);

  // Switching the service away and back cannot make an old editor's assignment version current again.
  const replacement = (await ok("identity.serviceaccount.create", { name: "Temporary coordinator", responsible: "carol", purpose: "Plan the next meeting" })).account;
  await ok("calendar.access.share", { calendar: calendar.id, subject: { kind: "user", id: replacement.id }, level: "write" });
  assert.equal((await ok("automation.flow.turnon", { ...turnOn, serviceAccount: replacement.id, taskOwner: "bob" })).service.taskOwnerVersion, 4);
  assert.equal((await ok("automation.flow.turnon", { ...turnOn, taskOwner: "bob" })).service.taskOwnerVersion, 5);
  assert.equal((await site.capability("automation.flow.taskowner.set", assign(null, 3), admin)).status, 409);
});
