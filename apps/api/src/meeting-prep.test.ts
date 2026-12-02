import assert from "node:assert/strict";
import { MODELS } from "@open-workspace/server-core/models";
import type { ServerModule } from "@open-workspace/server-core/module";
import { copilotScenario } from "./copilot-testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

copilotScenario("WAT-07 links a sourced private brief only from its attendee's own event view", async (t, db) => {
  const fixture: ServerModule = { manifest: { id: "briefmodels", platform: 1, version: "1", requires: [MODELS] }, start(_, services) {
    t.mock.method(services.get(MODELS), "available", async () => ({ state: "ready" }));
    return {};
  } };
  const api = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,organization,authorization,calendar,todos,localization,models,copilot,briefmodels" }, [...installed, fixture]);
  const ada = await api.person("ada", "member"), bob = await api.person("bob", "owner");
  async function call(who: Headers, id: string, input = {}) {
    const result = await api.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  }
  await call(ada, "copilot.agent.get");
  await call(bob, "copilot.agent.get");
  const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
  await call(ada, "calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7],
    hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
  const action = await call(ada, "todos.item.create", { title: "Acme estimate for Ada" });
  await call(bob, "todos.item.create", { title: "Acme confidential acquisition" });
  const hidden = await call(bob, "office.document.create", { kind: "doc", name: "Private Acme budget" });
  const start = new Date(Date.now() + 15 * 60_000).toISOString(), end = new Date(Date.parse(start) + 45 * 60_000).toISOString();
  const event = await call(bob, "calendar.event.create", { title: "Acme", recurrence: "FREQ=DAILY;COUNT=2", time: { kind: "instant", start, end }, attendees: ["ada"], attachments: [{ type: "drive.file", id: hidden.id }] });
  const listed = await call(ada, "calendar.event.list", { from: start, to: end });
  const occurrence = listed.occurrences.find((item: { event: string }) => item.event === event.id);
  const slot = { event: event.id, start: occurrence.start, recurrenceId: occurrence.recurrenceId };
  assert.deepEqual(await call(ada, "copilot.meetingprep.get", slot), {});
  await call(ada, "copilot.meetingprep.configure", { enabled: true, expectedVersion: 0 });
  let file: string;
  await t.waitFor(async () => {
    file = (await call(ada, "copilot.meetingprep.get", slot)).file;
    assert.ok(file, JSON.stringify((await call(ada, "workspace.task.list", { limit: 15 })).map((task: { kind: string; state: string; error?: unknown }) => [task.kind, task.state, task.error])));
  }, { timeout: 20000 });
  const read = await api.mcp("tools/call", { name: "office_doc_read", arguments: { id: file! } }, ada);
  assert.ok(!read.body.result?.isError && JSON.stringify(read.body.result).includes("Acme estimate for Ada"));
  const snapshot = await call(ada, "drive.file.read", { id: file! });
  assert.ok(snapshot.includes(action.id), "the saved smart document retains its action-item link");
  assert.doesNotMatch(snapshot, /confidential acquisition|Private Acme budget/);
  assert.deepEqual(await call(bob, "copilot.meetingprep.get", slot), {});
  assert.notEqual((await api.capability("office.doc.read", { id: file! }, bob)).status, 200);
  assert.ok(!JSON.stringify((await call(bob, "calendar.event.get", { event: event.id })).attachments).includes(file!));

  const movedStart = new Date(Date.parse(slot.start) + 4 * 60_000).toISOString();
  const movedEnd = new Date(Date.parse(movedStart) + 45 * 60_000).toISOString();
  await call(bob, "calendar.event.update", { event: event.id, expectedVersion: event.version, scope: "this", recurrenceId: slot.recurrenceId,
    time: { kind: "instant", start: movedStart, end: movedEnd } });
  const moved = (await call(ada, "calendar.event.list", { from: movedStart, to: movedEnd })).occurrences.find((item: { event: string }) => item.event === event.id);
  assert.equal(moved.recurrenceId, slot.recurrenceId);
  const nextSlot = { ...slot, start: moved.start };
  assert.deepEqual(await call(ada, "copilot.meetingprep.get", slot), {});
  assert.notEqual((await call(ada, "copilot.meetingprep.get", nextSlot)).file, file!);
  await t.waitFor(async () => {
    const current = (await call(ada, "copilot.meetingprep.get", nextSlot)).file;
    assert.ok(current && current !== file!);
    assert.ok((await call(ada, "drive.file.read", { id: current })).includes(encodeURIComponent(moved.start)));
  }, { timeout: 20000 });

  await call(ada, "copilot.meetingprep.format", { lightweight: true, expectedVersion: 0 });
  await call(bob, "drive.access.grant", { id: hidden.id, subject: { kind: "user", id: "ada" }, role: "viewer" });
  const before = (await api.database.files.list("default", "ada")).length;
  const shortMeeting = await call(bob, "calendar.event.create", { title: "Acme", time: { kind: "instant", start, end }, attendees: ["ada"], attachments: [{ type: "drive.file", id: hidden.id }] });
  const shortOccurrence = (await call(ada, "calendar.event.list", { from: start, to: end })).occurrences.find((item: { event: string }) => item.event === shortMeeting.id);
  const shortSlot = { event: shortMeeting.id, start: shortOccurrence.start, recurrenceId: shortOccurrence.recurrenceId };
  const preview = async () => (await call(ada, "copilot.agent.conversation.get")).notices.find((notice: { preparation?: { event: string } }) => notice.preparation?.event === shortSlot.event)?.preparation;
  await t.waitFor(async () => assert.equal((await preview())?.points.length, 3), { timeout: 20000 });
  assert.deepEqual((await preview()).points.map((point: { text: string }) => point.text), ["Acme", "Acme estimate for Ada", "Private Acme budget"]);
  assert.equal((await api.database.files.list("default", "ada")).length, before, "a preview creates no personal file");
  assert.deepEqual(await call(bob, "copilot.meetingprep.get", shortSlot), {});
  assert.notEqual((await api.capability("copilot.meetingprep.expand", shortSlot, bob)).status, 200);
  await call(bob, "drive.access.revoke", { id: hidden.id, subject: { kind: "user", id: "ada" } });
  assert.deepEqual((await preview()).points.map((point: { text: string }) => point.text), ["Acme", "Acme estimate for Ada"]);
  const expanded = await call(ada, "copilot.meetingprep.expand", shortSlot);
  assert.equal((await call(ada, "copilot.meetingprep.expand", shortSlot)).file, expanded.file);
  assert.equal((await preview()).file, expanded.file);
  const contents = await call(ada, "drive.file.read", { id: expanded.file });
  assert.ok(contents.includes("Acme estimate for Ada"));
  assert.ok(!contents.includes("Private Acme budget"));
  await call(bob, "calendar.event.delete", { event: shortSlot.event, expectedVersion: shortMeeting.version });
  assert.deepEqual(await call(ada, "copilot.meetingprep.get", shortSlot), {});
  assert.equal(await preview(), undefined);
});
