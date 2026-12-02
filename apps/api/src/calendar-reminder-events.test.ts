import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { flowDslVersion } from "@open-workspace/automation-server/flows";
import type { EventEnvelope } from "@open-workspace/core/event";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

copilotScenario("only the person changing a Calendar reminder can see its history or start a Flow", async (t, db) => {
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "admin,organization,authorization,files,drive,calendar,notifications,automation" });
  const admin = await app.person("owner", "owner"), guest = await app.person("guest", "member"), colleague = await app.person("colleague", "member");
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
  const agenda = await ok("calendar.event.create", { title: "Private notes for Tuesday", attendees: ["guest", "colleague"],
    time: { kind: "zoned", timeZone: "UTC", start: "2032-10-12T09:00", end: "2032-10-12T09:30" } }, admin);
  const target = { event: agenda.id };
  assert.ok((await ok("automation.starter.list", {}, guest)).some((starter: { type: string }) => starter.type === type));
  async function watch(who: Headers) {
    const flow = await ok("automation.flow.create", { definition: {
      document: { dsl: flowDslVersion, namespace: "default", name: "reminders", version: "1.0.0", title: "Read my changed Calendar reminder" },
      schedule: { on: { one: { with: { type } } } },
      do: [{ read: { call: "calendar.event.get:1@default", with: { event: "${ $workflow.input[0].data.event }" } } }],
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
  const own = await ok("workspace.event.list", history, guest);
  assert.equal(own.events.length, 3);
  assert.equal((await tool("workspace_event_list", history)).events.length, 3);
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
});
