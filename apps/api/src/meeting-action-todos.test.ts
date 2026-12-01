import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { toolName } from "@open-workspace/core/capability";
import { accountsServer } from "./testing.ts";
import { configureMinutes } from "./minutes.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": the organizer's Flow delivers each cited action once to the employee who decides it (LAT-01, LAT-07, LAT-08)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { weeklyReportActions } = await import(new URL("../../../tests/support/weekly-report-actions.ts", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,rtc,meet,recording,transcription,models,minutes,todos,calendar,automation,notifications",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner", "default", 600000), bob = await app.person("bob", "member", "default", 600000), grace = await app.person("grace", "member", "default", 600000);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (name: string, data: object) => app.capability(name, data, ada);
  const ok = async (id: string, input: object, who = ada) => {
    const result = await app.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  };
  await configureMinutes(call, stub);
  const template = (await ok("automation.template.list", {})).templates.find((entry: { id: string }) => entry.id === "meeting-action-tasks");
  assert.ok(template.definition, JSON.stringify(template.missing));
  const flow = await ok("automation.flow.create", { definition: template.definition });
  const version = { id: flow.id, revision: flow.draftRevision };
  await ok("automation.flow.verify", version);
  await ok("automation.flow.turnon", version);
  const { recording, notes, script } = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port);
  const pending = async (who: typeof ada) => (await ok("todos.item.list", { view: "pending" }, who)).items;
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 15000 });
  const { summary } = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => {
    if (!(await pending(bob)).length) {
      const runs = await ok("automation.run.list", { format: "document", flow: flow.id });
      const minutes = await ok("minutes.summary.get", { summary });
      assert.fail(JSON.stringify({ minutes: minutes.state, runs: runs.runs }));
    }
  }, { timeout: 20000 });
  const [report] = await pending(bob), [forecast] = await pending(ada);
  assert.deepEqual([report.title, report.owner.id, report.due.date], ["Deliver the weekly report", "bob", "2026-12-04"]);
  assert.deepEqual([forecast.title, forecast.owner.id, forecast.due], ["Prepare the staffing forecast", "ada", undefined]);
  assert.deepEqual(report.source, { type: "minutes.summary", available: false });
  assert.deepEqual(await pending(grace), []);
  const range = { from: "2026-11-30T00:00:00Z", to: "2026-12-07T00:00:00Z", timeZone: "UTC" };
  assert.deepEqual((await ok("todos.item.list", range, bob)).items, []);
  const draft = await ok("minutes.summary.get", { summary });
  const request = { summary, expectedRevision: draft.revision };
  const mcp = await app.app("Meeting follow-up", ada);
  const propose = () => app.mcp("tools/call", { name: toolName("minutes.summary.propose"), arguments: request }, mcp.headers);
  let answer = (await propose()).body.result;
  if (answer.isError && await app.confirm(answer.structuredContent, ada)) answer = (await propose()).body.result;
  assert.ok(!answer.isError, JSON.stringify(answer));
  assert.deepEqual(JSON.parse(answer.content[0].text), { summary, revision: draft.revision, actions: 2 });
  assert.equal(draft.structuredResult[0].todo, report.id);
  assert.deepEqual((await pending(bob)).map((item: { id: string }) => item.id), [report.id]);
  const notices = (await ok("notifications.notification.list", { app: "todos" }, bob)).notifications;
  assert.equal(notices.filter((notice: { resource?: { id: string } }) => notice.resource?.id === report.id).length, 1);
  const shareEvidence = { ...request, user: "bob", shared: true };
  assert.equal(draft.you.shareEvidence, true);
  assert.notEqual((await app.capability("minutes.summary.share", shareEvidence, bob)).status, 200);
  assert.equal((await app.capability("minutes.summary.share", { ...shareEvidence, expectedRevision: draft.revision + 1 }, ada)).status, 409);
  await ok("minutes.summary.share", shareEvidence);
  await ok("minutes.summary.share", shareEvidence);
  assert.deepEqual((await ok("todos.item.get", { item: report.id }, bob)).source, { type: "minutes.summary", id: summary,
    anchor: { kind: "action", id: "0", at: 1000 }, available: true });
  assert.equal((await ok("minutes.summary.get", { summary }, bob)).structuredResult[0].todo, report.id);
  assert.notEqual((await app.capability("minutes.summary.propose", request, bob)).status, 200);
  // A separately granted recording editor retains that role when the organizer takes back the source viewers.
  await ok("drive.access.grant", { id: recording, subject: { kind: "user", id: "bob" }, role: "editor" });
  await ok("minutes.summary.share", { ...shareEvidence, shared: false });
  assert.deepEqual((await ok("todos.item.get", { item: report.id }, bob)).source, { type: "minutes.summary", available: false });
  assert.equal((await ok("drive.access.explain", { id: recording }, bob)).role, "editor");
  assert.notEqual((await app.capability("transcription.transcript.get", { transcript }, bob)).status, 200);
  await ok("minutes.summary.share", shareEvidence);
  await ok("drive.access.revoke", { id: recording, subject: { kind: "user", id: "bob" } });
  assert.deepEqual((await ok("todos.item.get", { item: report.id }, bob)).source, { type: "minutes.summary", available: false });
  await ok("todos.item.assign", { item: forecast.id, to: "grace" });
  assert.deepEqual((await pending(grace)).map((item: { id: string }) => item.id), [forecast.id]);
  await ok("todos.item.dismiss", { item: forecast.id }, grace);
  await ok("todos.item.dismiss", { item: report.id }, bob);
  await ok("minutes.summary.propose", request);
  assert.deepEqual(await pending(bob), []);
  const { revision } = await ok("minutes.summary.edit", { ...request, item: 1, text: "Prepare the revised staffing forecast", assigneeId: "ada" });
  assert.ok(revision > draft.revision);
  await ok("minutes.summary.propose", { summary, expectedRevision: revision });
  assert.deepEqual(await pending(bob), []);
  const original = await ok("transcription.transcript.get", { transcript });
  await ok("transcription.transcript.edit", { transcript, expectedRevision: original.revision, segmentId: "mic-1:0", confirmedUserId: "bob" });
  await script("gpt-4.1", { text: JSON.stringify(notes) });
  const newer = await ok("minutes.summary.generate", { transcript });
  assert.notEqual(newer.summary, summary);
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", { summary: newer.summary })).state, "ready"), { timeout: 15000 });
  const newerDraft = await ok("minutes.summary.get", { summary: newer.summary });
  await ok("minutes.summary.propose", { summary: newer.summary, expectedRevision: newerDraft.revision });
  assert.deepEqual(await pending(bob), []);

  // A fresh occurrence uses different anchors. Editing its pending proposal retains the row and surfaces the change.
  const nextMeeting = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port, [
    { kind: "action", text: "Review the budget", segments: ["mic-1:2"], owner: { phrase: "Ada", segmentId: "mic-1:2" }, due: null },
  ]);
  const second = await ok("transcription.transcript.create", { recording: nextMeeting.recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript: second.transcript })).state, "ready"), { timeout: 15000 });
  // This separately proofread transcript includes the organizer's own named action as well as an unassigned one.
  const proofread = await ok("transcription.transcript.get", second);
  await ok("transcription.transcript.edit", { ...second, expectedRevision: proofread.revision, segmentId: "mic-1:2", text: "Ada will review the budget at noon." });
  const generated = await ok("minutes.summary.generate", { transcript: second.transcript });
  await t.waitFor(async () => assert.equal((await pending(bob)).length, 1), { timeout: 15000 });
  assert.deepEqual((await pending(ada)).map((item: { title: string }) => item.title).sort(), ["Prepare the staffing forecast", "Review the budget"]);
  const [nextReport] = await pending(bob);
  const latest = await ok("minutes.summary.get", generated);
  await ok("minutes.summary.edit", { ...generated, item: 0, expectedRevision: latest.revision, text: "Deliver the revised weekly report" });
  await t.waitFor(async () => assert.equal((await pending(bob))[0]?.sourceChanged, true), { timeout: 15000 });
  assert.equal((await pending(bob))[0].id, nextReport.id);
  await ok("todos.item.confirm", { item: nextReport.id, title: "Prepare weekly report" }, bob);
  await ok("todos.item.schedule", { item: nextReport.id, start: "2026-12-03T14:00", end: "2026-12-03T15:00", timeZone: "UTC" }, bob);
  const [planned] = (await ok("todos.item.list", range, bob)).items;
  assert.deepEqual([planned.planned.start.slice(0, 16), planned.due.date], ["2026-12-03T14:00", "2026-12-04"]);
  await ok("todos.item.complete", { item: planned.id }, bob);
  assert.deepEqual((await ok("todos.item.list", { view: "done" }, bob)).items.map((item: { id: string }) => item.id), [planned.id]);
  // Correct the unnamed action after listening. A later correction on a different passage keeps the same recipient and task.
  const selected = await ok("minutes.summary.get", generated);
  const unassigned = selected.structuredResult[1];
  await app.person("visitor", "guest");
  const editOwner = { ...generated, expectedRevision: selected.revision, item: 1, text: unassigned.text };
  assert.equal((await app.capability("minutes.summary.edit", { ...editOwner, assigneeId: "visitor" }, ada)).status, 400);
  await ok("minutes.summary.edit", { ...editOwner, assigneeId: "grace" });
  await t.waitFor(async () => assert.deepEqual((await pending(grace)).map((item: { id: string }) => item.id), [unassigned.todo]));
  const before = await ok("transcription.transcript.get", second);
  await ok("transcription.transcript.edit", { ...second, expectedRevision: before.revision, segmentId: "mic-1:2", text: "Ada will review the budget at one." });
  await nextMeeting.script("gpt-4.1", { text: JSON.stringify(nextMeeting.notes) });
  const revised = await ok("minutes.summary.generate", second);
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", revised)).state, "ready"), { timeout: 15000 });
  const repaired = await ok("minutes.summary.get", revised);
  assert.equal(repaired.structuredResult[1].assigneeId, "grace");
  await ok("minutes.summary.propose", { ...revised, expectedRevision: repaired.revision });
  assert.deepEqual((await pending(grace)).map((item: { id: string }) => item.id), [unassigned.todo]);
  assert.ok(!(await pending(ada)).some((item: { id: string }) => item.id === unassigned.todo));
  // A change to the cited words puts this action back up for review.
  const reviewed = await ok("transcription.transcript.get", second);
  await ok("transcription.transcript.edit", { ...second, expectedRevision: reviewed.revision, segmentId: "mic-1:1", text: "Our team will prepare the staffing forecast." });
  await nextMeeting.script("gpt-4.1", { text: JSON.stringify(nextMeeting.notes) });
  const changedSource = await ok("minutes.summary.generate", second);
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", changedSource)).state, "ready"), { timeout: 15000 });
  const changed = await ok("minutes.summary.get", changedSource);
  assert.equal(changed.structuredResult[1].assigneeId, undefined);
  await ok("minutes.summary.propose", { ...changedSource, expectedRevision: changed.revision });
  assert.deepEqual(await pending(grace), []);
  assert.equal((await pending(ada)).filter((item: { id: string }) => item.id === unassigned.todo).length, 1);
  // The editor can also reject a model's literal name. Repeating that suggestion after unrelated proofreading cannot reassign it.
  const thirdMeeting = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port);
  const third = await ok("transcription.transcript.create", { recording: thirdMeeting.recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", third)).state, "ready"), { timeout: 15000 });
  const initial = await ok("minutes.summary.generate", third);
  await t.waitFor(async () => assert.equal((await pending(bob)).length, 1), { timeout: 15000 });
  const suggested = await ok("minutes.summary.get", initial);
  const action = suggested.structuredResult[0];
  assert.deepEqual([action.assigneeId, action.suggestedOwner.user], [undefined, "bob"]);
  await ok("minutes.summary.edit", { ...initial, expectedRevision: suggested.revision, item: 0, text: action.text, assigneeId: null });
  await t.waitFor(async () => assert.deepEqual(await pending(bob), []));
  const text = await ok("transcription.transcript.get", third);
  await ok("transcription.transcript.edit", { ...third, expectedRevision: text.revision, segmentId: "mic-1:2", confirmedUserId: "grace" });
  await thirdMeeting.script("gpt-4.1", { text: JSON.stringify(thirdMeeting.notes) });
  const final = await ok("minutes.summary.generate", third);
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", final)).state, "ready"), { timeout: 15000 });
  const result = await ok("minutes.summary.get", final);
  assert.deepEqual([result.structuredResult[0].ownerCleared, result.structuredResult[0].suggestedOwner], [true, undefined]);
  await ok("minutes.summary.propose", { ...final, expectedRevision: result.revision });
  assert.deepEqual(await pending(bob), []);
  assert.equal((await pending(ada)).filter((item: { id: string }) => item.id === action.todo).length, 1);
  await ok("recording.recording.delete", { recording });
  assert.notEqual((await app.capability("minutes.summary.get", { summary }, bob)).status, 200);
});
