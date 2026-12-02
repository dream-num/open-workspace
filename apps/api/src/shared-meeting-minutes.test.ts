import assert from "node:assert/strict";
import { copilotScenario } from "./copilot-testing.ts";
import { configureMinutes } from "./minutes.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

copilotScenario("WAT-17 delivers one shared summary to thirty personal agents with current private tasks and evidence", async (t, db) => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { weeklyReportActions } = await import(new URL("../../../tests/support/weekly-report-actions.ts", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const app = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,rtc,meet,recording,transcription,models,minutes,todos,calendar,notifications,copilot" });
  const organizer = await app.person("ada", "owner", "default", 600000);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (id: string, input: object) => app.capability(id, input, organizer);
  async function ok(id: string, input: object, who: Headers = organizer) {
    const result = await app.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body));
    return result.body;
  }
  await configureMinutes(call, stub);
  const chat = (await ok("models.feature.list", {})).defaults.find((entry: { kind: string }) => entry.kind === "chat").model;
  await ok("models.default.set", { kind: "fast", model: { connection: chat.connection, model: "gpt-4.1-mini" } });
  assert.deepEqual(await turnOnWithDefaults(call, ["copilot.agentWork"]), ["copilot.agentWork"]);
  const people = new Map<string, Headers>([["ada", organizer]]);
  for (const id of ["bob", ...Array.from({ length: 28 }, (_, i) => "employee" + i)]) people.set(id, await app.person(id, "member", "default", 600000));
  const outsider = await app.person("outsider", "member", "default", 600000);
  const { meeting } = await ok("meet.meeting.create", { title: "Weekly review", invitees: [...people.keys()].slice(1) });
  const { recording } = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port, [
    { kind: "decision", text: "Review the figures together.", segments: ["mic-1:2"], owner: null, due: null },
  ]);
  const row = await app.database.recordings.get("default", recording);
  assert.ok(row);
  assert.ok(await app.database.recordings.atomically(store => store.put({ ...row, origin: { type: "meet.meeting", id: meeting.id }, revision: row.revision + 1 }, row.revision)));
  const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
  for (const who of people.values()) {
    await ok("copilot.agent.get", {}, who);
    await ok("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7],
      hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } }, who);
  }
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 20000 });
  const { summary } = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", { summary })).state, "ready"), { timeout: 20000 });
  const { revision } = await ok("minutes.summary.get", { summary });
  await ok("minutes.summary.propose", { summary, expectedRevision: revision });
  const share = (user: string, shared: boolean) => ok("minutes.summary.share", { summary, expectedRevision: revision, user, shared });
  type AgentNotice = { minutes?: { recording: string; points: string[]; todos?: { id: string; title: string }[] } };
  const privateMinutes = async (who: Headers) => ((await ok("copilot.agent.conversation.get", {}, who)).notices as AgentNotice[]).flatMap(notice => notice.minutes ? [notice.minutes] : []);
  const bob = people.get("bob")!, colleague = people.get("employee0")!;
  assert.deepEqual(await privateMinutes(bob), []);
  assert.notEqual((await app.capability("minutes.summary.get", { summary }, outsider)).status, 200);
  for (const id of [...people.keys()].slice(1)) await share(id, true);
  await share("bob", true);
  await ok("copilot.agent.wake", {});
  for (const [id, who] of people) {
    assert.deepEqual(await ok("minutes.summary.find", { transcript }, who), { summary });
    await t.waitFor(async () => {
      const cards = await privateMinutes(who);
      if (!cards.length) {
        const tasks = await ok("workspace.task.list", { limit: 10 }, who);
        assert.fail(id + ": " + JSON.stringify(tasks.map((item: { kind: string; state: string; error?: object }) => [item.kind, item.state, item.error])));
      }
      assert.equal(cards.length, 1, id);
      assert.deepEqual(cards[0].points, ["Review the figures together."]);
      assert.equal(cards[0].recording, recording);
      const expected = id === "ada" ? "Prepare the staffing forecast" : id === "bob" ? "Deliver the weekly report" : undefined;
      if (expected) {
        assert.deepEqual(cards[0].todos?.map(todo => todo.title), [expected]);
        assert.equal((await ok("todos.item.get", { item: cards[0].todos![0].id }, who)).owner.id, id);
      } else assert.deepEqual(cards[0].todos ?? [], []);
    }, { timeout: 30000 });
  }
  assert.deepEqual(await privateMinutes(outsider), []);
  const [report] = (await privateMinutes(bob))[0].todos!;
  await ok("todos.item.assign", { item: report.id, to: "employee0" }, bob);
  assert.deepEqual((await privateMinutes(bob))[0].todos ?? [], []);
  assert.deepEqual((await privateMinutes(colleague))[0].todos?.map(todo => todo.id), [report.id]);
  await share("bob", false);
  assert.deepEqual(await privateMinutes(bob), []);
  assert.notEqual((await app.capability("minutes.summary.find", { transcript }, bob)).status, 200);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages?: { content: unknown }[] }[];
  assert.equal(requests.filter(request => JSON.stringify(request.messages ?? []).includes("Summarize only the supplied meeting transcript")).length, 1);
});
