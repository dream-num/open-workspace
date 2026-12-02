import assert from "node:assert/strict";
import { copilotScenario } from "./copilot-testing.ts";
import { configureMinutes } from "./minutes.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

copilotScenario("WAT-06 asks the meeting organizer to share exact highlights with actual attending employees only", async (t, db) => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { weeklyReportActions } = await import(new URL("../../../tests/support/weekly-report-actions.ts", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,rtc,meet,recording,transcription,models,minutes,todos,calendar,notifications,copilot" });
  const admin = await app.person("admin", "owner", "default", 600000);
  const ada = await app.person("ada", "member", "default", 600000), bob = await app.person("bob", "member", "default", 600000);
  const grace = await app.person("grace", "member", "default", 600000), absent = await app.person("absent", "member", "default", 600000);
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  const settings = (id: string, input: object) => app.capability(id, input, admin);
  async function ok(id: string, input: object, who: Headers = ada) {
    const result = await app.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  }
  await configureMinutes(settings, stub);
  const chat = (await ok("models.feature.list", {}, admin)).defaults.find((entry: { kind: string }) => entry.kind === "chat").model;
  await ok("models.default.set", { kind: "fast", model: { connection: chat.connection, model: "gpt-4.1-mini" } }, admin);
  assert.deepEqual(await turnOnWithDefaults(settings, ["copilot.agentWork"]), ["copilot.agentWork"]);
  const { meeting } = await ok("meet.meeting.create", { title: "Budget review", access: "trusted", invitees: ["bob", "grace", "absent"] });
  const joined = (await ok("meet.session.join", { code: meeting.code })).join;
  const selection = { call: joined.call.id, meeting: meeting.id };
  await ok("meet.attendance.set", { ...selection, enabled: true, expectedVersion: 0 });
  await ok("meet.session.join", { code: meeting.code }, bob);
  await ok("meet.session.join", { code: meeting.code }, grace);
  await ok("rtc.call.end", { call: selection.call });
  assert.equal((await ok("meet.attendance.get", selection)).state, "ready");
  await ok("copilot.agent.get", {});
  const { recording } = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port);
  const row = await app.database.recordings.get("default", recording);
  assert.ok(row);
  assert.ok(await app.database.recordings.atomically(store => store.put({ ...row, origin: { type: "meet.meeting", id: meeting.id }, call: selection.call, revision: row.revision + 1 }, row.revision)));
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 20000 });
  const { summary } = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", { summary })).state, "ready"), { timeout: 20000 });
  const ready = await ok("minutes.summary.get", { summary });
  const delivered = async (who: Headers) => (await ok("notifications.notification.list", { app: "copilot" }, who)).notifications.filter((notice: { body?: string }) => notice.body?.includes("staffing forecast"));
  await ok("copilot.agent.wake", {});
  const requested = async () => (await ok("workspace.request.list", { role: "decider", states: ["waiting"] })).find((entry: { capability: string }) => entry.capability === "copilot.meeting.distribute");
  const blocked = async () => assert.fail(JSON.stringify({
    requests: (await ok("workspace.request.list", { role: "decider" })).map((row: { id: string; capability: string; state: string }) => [row.id, row.capability, row.state]),
    jobs: (await ok("workspace.task.list", { limit: 10 })).map((row: { kind: string; state: string; error?: object }) => [row.kind, row.state, row.error]),
  }));
  await t.waitFor(async () => assert.ok(await requested()), { timeout: 15000 }).catch(blocked);
  const first = await ok("workspace.request.get", { id: (await requested()).id });
  assert.equal(first.mayDecide, true);
  assert.deepEqual(first.input.recipients, ["bob", "grace"]);
  assert.ok(first.input.text.includes("Deliver the weekly report"));
  assert.ok(first.shown.recipients.some((person: string) => person.includes("bob")));
  const stored = await app.database.work.requests.get(first.id);
  assert.ok(stored);
  const incomplete = await app.database.work.requests.add({ ...stored, id: "incomplete-" + stored.id, key: "incomplete:" + stored.key, input: undefined, task: undefined });
  assert.equal((await app.capability("workspace.request.decide", { id: incomplete.id, decision: "approve" }, ada)).status, 412);
  await ok("workspace.request.decide", { id: incomplete.id, decision: "decline" });
  assert.equal((await delivered(bob)).length, 0);
  assert.notEqual((await app.capability("workspace.request.decide", { id: first.id, decision: "approve" }, admin)).status, 200);
  await ok("minutes.summary.edit", { summary, expectedRevision: ready.revision, item: 0, text: "Deliver the revised weekly report" });
  await ok("workspace.request.decide", { id: first.id, decision: "approve" });
  const second = await ok("copilot.meeting.reviewdistribution", { summary });
  assert.notEqual(second.request, first.id);
  const current = await ok("workspace.request.get", { id: second.request });
  assert.ok(current.input.text.includes("Deliver the revised weekly report"));
  assert.equal((await delivered(grace)).length, 0);
  await ok("workspace.request.decide", { id: second.request, decision: "approve" });
  await ok("workspace.request.decide", { id: second.request, decision: "approve" });
  for (const who of [bob, grace]) {
    await t.waitFor(async () => assert.equal((await delivered(who)).length, 1), { timeout: 15000 }).catch(blocked);
    assert.equal((await delivered(who))[0].body, current.input.text);
    assert.notEqual((await app.capability("minutes.summary.get", { summary }, who)).status, 200);
  }
  assert.equal((await delivered(absent)).length, 0);
  assert.equal((await delivered(admin)).length, 0);
});
