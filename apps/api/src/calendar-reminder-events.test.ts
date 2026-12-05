import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import type { EventEnvelope } from "@open-workspace/core/event";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await delay(50);
  }
}

copilotScenario("only the person changing a Calendar reminder can see its history or start a Flow", async (t, db) => {
  let authorization!: Authorization;
  const modules = installed.map(module => module.manifest.id !== "calendar" ? module : { ...module, start(context, services) {
    authorization = services.find(AUTHORIZATION)!;
    return module.start(context, services);
  } } satisfies ServerModule);
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "admin,organization,authorization,files,drive,calendar,notifications,automation" }, modules);
  const admin = await app.person("owner", "owner"), guest = await app.person("guest", "member"), colleague = await app.person("colleague", "member");
  const visitor = await app.person("visitor", "guest");
  const type = "calendar.reminder.changed";
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body));
    return answer.body;
  };
  const program = await app.app("Personal planner", guest);
  const tool = async (name: string, args: object) => {
    const { body } = await app.mcp("tools/call", { name, arguments: args }, program.headers);
    assert.ok(body.result && !body.result.isError, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text);
  };
  const agenda = await ok("calendar.event.create", { title: "Private notes for Tuesday", attendees: ["guest", "colleague", "visitor"],
    time: { kind: "zoned", timeZone: "UTC", start: "2032-10-12T09:00", end: "2032-10-12T09:30" } }, admin);
  const target = { event: agenda.id };
  assert.ok((await ok("automation.starter.list", {}, guest)).some((starter: { type: string }) => starter.type === type));
  async function watch(who: Headers, pause = false) {
    const flow = await ok("automation.flow.create", { definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: pause ? "reminders-after-wait" : "reminders", version: "1.0.0", title: "Read my changed Calendar reminder" },
      schedule: { on: { one: { with: { type } } } },
      do: pause ? [{ hold: { wait: { seconds: 3 } } }, { finish: { set: { event: "${ $workflow.input[0].data.event }" } } }]
        : [{ read: { call: "calendar.event.get:1@default", with: { event: "${ $workflow.input[0].data.event }" } } }],
    } }, who);
    const revision = { id: flow.id, revision: flow.draftRevision };
    const report = await ok("automation.flow.verify", revision, who);
    assert.deepEqual(report.findings.filter((finding: { severity: string }) => finding.severity === "error"), []);
    await ok("automation.flow.turnon", revision, who);
    return () => ok("automation.run.list", { format: "document", flow: flow.id }, who);
  }
  const ownRuns = await watch(guest), otherRuns = await watch(colleague);
  await ok("calendar.reminder.set", { ...target, minutes: null }, guest);
  await tool("calendar_reminder_set", { ...target, minutes: 37 });
  await ok("calendar.reminder.set", { ...target, minutes: 37 }, guest);
  await ok("calendar.reminder.set", { ...target, minutes: 61 }, guest);
  await tool("calendar_reminder_set", { ...target, minutes: 61 });
  assert.equal((await tool("calendar_event_get", target)).reminderMinutes, 61);
  assert.equal((await ok("calendar.event.get", target, admin)).reminderMinutes, null);
  await tool("calendar_reminder_set", { ...target, minutes: null });
  await ok("calendar.reminder.set", { ...target, minutes: null }, guest);
  const history = { types: [type] };
  // Outbox reads on PostgreSQL stop behind any concurrent publisher (such as the embedded worker's flow runs),
  // so wait until the committed reminder events are visible before asserting their counts.
  const own = await until(() => ok("workspace.event.list", history, guest), page => page.events.length === 3);
  assert.equal(own.events.length, 3);
  assert.equal((await until(() => tool("workspace_event_list", history), page => page.events.length === 3)).events.length, 3);
  for (const who of [admin, colleague]) assert.deepEqual((await ok("workspace.event.list", history, who)).events, []);
  assert.deepEqual(await ok("admin.event.list", { type, limit: 10 }, admin), []);
  const rows: EventEnvelope[] = await app.database.work.outbox.list({ workspace: "default", type, limit: 10 });
  assert.deepEqual(rows.map(row => row.data).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ["disabled", "enabled", "updated"].map(change => ({ event: agenda.id, change })));
  assert.ok(rows.every(row => row.audience === "actor" && row.subject === "guest" && row.resourcetype === "calendar.reminders"));
  let runs = await ownRuns();
  for (let tries = 0; tries < 150 && runs.filter((run: { state: string }) => run.state === "done").length < 3; tries++) {
    await delay(50); runs = await ownRuns();
  }
  assert.deepEqual(runs.map((run: { state: string }) => run.state), ["done", "done", "done"]);
  assert.deepEqual(await otherRuns(), []);

  // An active guest may use a reminder for an event they are invited to.
  await ok("calendar.reminder.set", { ...target, minutes: 15 }, visitor);
  assert.equal((await until(() => ok("workspace.event.list", history, visitor), page => page.events.length === 1)).events.length, 1);

  const delayed = await watch(colleague, true);
  await ok("calendar.reminder.set", { ...target, minutes: 15 }, colleague);
  let waiting = await delayed();
  for (let attempt = 0; attempt < 100 && waiting[0]?.state !== "waiting"; attempt++) { await delay(60); waiting = await delayed(); }
  assert.equal(waiting[0]?.state, "waiting");

  // Suspend after a worker has its principal but before the private source check on resumption.
  const check = authorization.check.bind(authorization);
  let held = false, release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(authorization, "check", async (...args: Parameters<typeof check>) => {
    if (!held && args[0].actor.id === "colleague" && args[0].channel === "automation" && args[1].type === "calendar.reminders") {
      held = true;
      await released;
    }
    return check(...args);
  });
  try {
    for (let attempt = 0; attempt < 100 && !held; attempt++) await delay(75);
    assert.ok(held, "the waiting run did not reach its private source");
    await ok("organization.member.update", { userId: "colleague", state: "suspended" }, admin);
  } finally { release(); }
  let run = await app.database.automation.documentRun("default", waiting[0].id);
  for (let attempt = 0; attempt < 100 && run?.state !== "failed"; attempt++) { await delay(75); run = await app.database.automation.documentRun("default", waiting[0].id); }
  assert.equal(run?.state, "failed", JSON.stringify(run));
  assert.equal(run.error?.code, "forbidden");
});

copilotScenario("the local person can replay a reminder in an accountless workspace", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_AUTH: "local", WORKSPACE_MODULES: "organization,authorization,calendar,notifications" });
  const result = await app.capability("calendar.event.create", { title: "Local planning", reminderMinutes: 0,
    time: { kind: "instant", start: "2032-10-12T09:00:00Z", end: "2032-10-12T09:30:00Z" } }, {});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const history = await app.capability("workspace.event.list", { types: ["calendar.reminder.changed"] }, {});
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.equal(history.body.events.length, 1);
  assert.equal(history.body.events[0].subject, "local-user");
});
