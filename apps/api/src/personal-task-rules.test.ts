import assert from "node:assert/strict";
import { createTimeService, fixedClock } from "@open-workspace/automation-server/flows";
import type { ExecutionContext } from "@open-workspace/core/context";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PERSONAL_TASK_RULES, PERSONAL_TODO_AGENT } from "@open-workspace/server-core/agent-runs";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { TIME } from "@open-workspace/server-core/time";
import { MODELS } from "@open-workspace/server-core/models";
import type { ServerModule } from "@open-workspace/server-core/module";
import { copilotScenario } from "./copilot-testing.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";
import { finishedRecording } from "./transcription.testing.ts";

copilotScenario("LAT-21 and LAT-22 respect employee rules, calendar conflicts, organizer evidence and undo", async (t, db) => {
  let observeRuns!: () => void, successfulRuns = 0, bobRuns = 0;
  let catalog!: CapabilityRegistry, asAgent!: (context: ExecutionContext) => Promise<ExecutionContext>;
  const fixture: ServerModule = { manifest: { id: "taskrulesfixture", version: "1", platform: 1, testing: true, requires: [MODELS, CAPABILITIES], optional: [PERSONAL_TASK_RULES, PERSONAL_TODO_AGENT, LOCALIZATION], provides: [TIME] }, start(_, services) {
    services.provide(TIME, createTimeService({ clock: fixedClock("2026-11-23T08:00:00Z") }));
    t.mock.method(services.get(MODELS), "available", async () => ({ state: "ready" }));
    catalog = services.get(CAPABILITIES);
    asAgent = async context => services.find(PERSONAL_TODO_AGENT)!.forTaskRules!({ ...context,
      localization: await services.find(LOCALIZATION)?.resolve({ workspace: context.workspace, user: context.actor.id }) });
    observeRuns = () => {
      const worker = services.find(PERSONAL_TASK_RULES)!, run = worker.run;
      t.mock.method(worker, "run", async (...args: Parameters<typeof run>) => { await run(...args); if (args[0].actor.id === "ada") successfulRuns++; else if (args[0].actor.id === "bob") bobRuns++; });
    };
    return {};
  } };
  const api = await accountsServer(t, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "admin,files,drive,organization,authorization,localization,rtc,meet,recording,transcription,minutes,todos,calendar,models,copilot,taskrulesfixture" }, [...installed, fixture]);
  observeRuns();
  const ada = await api.person("ada", "owner", "default", 600000), bob = await api.person("bob", "member", "default", 600000);
  async function call(who: Headers, id: string, input = {}) {
    const result = await api.capability(id, input, who);
    assert.equal(result.status, 200, id + ": " + JSON.stringify(result.body)); return result.body;
  }
  const get = (item: string) => call(ada, "todos.item.get", { item });
  const rules = await call(ada, "todos.rules.settings");
  assert.deepEqual(rules.enabled, []);
  await call(ada, "localization.preferences.update", { changes: { timeZone: { value: "UTC", expectedVersion: 0 } } });
  await call(ada, "calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5],
    hours: [{ start: "09:00", end: "17:00" }], holidays: [], exceptions: [{ date: "2026-11-23", working: true, hours: [{ start: "13:00", end: "16:00" }] }] } });
  const task = await call(ada, "todos.item.create", { title: "Prepare the estimate", due: "2026-11-23T16:00", dueTimeZone: "UTC" });
  const manual = await call(ada, "todos.item.create", { title: "My own block", due: "2026-11-23", planned: { start: "2026-11-23T13:00", end: "2026-11-23T13:30", timeZone: "UTC" } });
  const suggestion = (await call(ada, "todos.rules.suggest", { item: task.id })).proposal;
  assert.equal(suggestion.start, "2026-11-23T13:30:00.000Z");
  assert.equal((await get(task.id)).planned, undefined);
  assert.equal((await api.capability("todos.rules.accept", suggestion, bob)).status, 404);
  await call(ada, "todos.rules.accept", suggestion);
  assert.equal((await get(task.id)).ruleChanges[0].rule, "weeklyPlan");
  assert.ok((await get(task.id)).ruleChanges[0].agent.id);
  await call(ada, "calendar.event.create", { title: "Finance meeting", time: { kind: "instant", start: suggestion.start, end: suggestion.end } });
  assert.equal((await get(task.id)).planned.startAt, suggestion.start);

  // The supported Minutes entry ties a cited action to its organizer. A title or caller-supplied source alone is insufficient.
  const { id: recording } = await finishedRecording(api.database, api.data, "ada", "default");
  const original = (await api.database.recordings.get("default", recording))!;
  const common = { workspace: "default", owner: "ada", call: original.call, revision: 1, state: "ready" as const };
  const evidence = [{ transcriptRevision: 1, segmentId: "mic-1:0", startMs: 0, endMs: 80 }];
  await api.database.transcripts.add({ ...common, id: "tr-budget", task: "tr-budget", language: "en", completedTracks: ["mic-1"],
    recordingRef: { type: "recording.recording", workspace: "default", id: recording }, sourceRevision: original.revision,
    segments: [{ segmentId: "mic-1:0", sourceTrack: "mic-1", startMs: 0, endMs: 80, speaker: {}, text: "Review the numbers and follow up.", language: "en" }] });
  await api.database.minutes.add({ ...common, id: "minutes-budget", task: "minutes-budget", transcriptRef: { workspace: "default", type: "transcription.transcript", id: "tr-budget" },
    sourceRevision: 1, structuredResult: [{ kind: "action", text: "Review the budget", assigneeId: "ada", dueDate: "2026-11-24", evidence, actionSlot: 0 },
      { kind: "action", text: "Review open questions", assigneeId: "ada", evidence, actionSlot: 1 },
      { kind: "action", text: "Bob's review", assigneeId: "bob", dueDate: "2026-11-24", evidence, actionSlot: 2 },
      { kind: "action", text: "Revisit terms", assigneeId: "ada", dueDate: "2026-11-24", evidence, actionSlot: 3 }] });
  await call(ada, "minutes.summary.propose", { summary: "minutes-budget", expectedRevision: 1 });
  const pending = (await call(ada, "todos.item.list", { view: "pending" })).items;
  const dated = pending.find((x: { title: string }) => x.title === "Review the budget").id;
  const undated = pending.find((x: { title: string }) => x.title === "Review open questions").id;
  const revised = pending.find((x: { title: string }) => x.title === "Revisit terms").id;
  const initialOffer = (await call(ada, "todos.rules.suggest", { item: revised })).proposal;
  assert.equal(initialOffer.rule, "organizedMeeting");
  await call(ada, "minutes.summary.edit", { summary: "minutes-budget", expectedRevision: 1, item: 3, text: "Revisit terms", dueDate: null });
  assert.deepEqual(await call(ada, "todos.rules.suggest", { item: revised }), {});
  assert.equal((await api.capability("todos.rules.accept", initialOffer, ada)).status, 409);
  const forged = await call(ada, "todos.item.create", { title: "Loose minutes reference", proposed: true, due: "2026-11-24", source: { type: "minutes.summary", id: "minutes-budget" } });
  await call(ada, "todos.rules.configure", { expectedVersion: rules.version, enabled: ["weeklyPlan", "organizedMeeting"] });
  assert.deepEqual((await call(bob, "todos.rules.settings")).enabled, []);
  await call(bob, "todos.rules.configure", { expectedVersion: 0, enabled: ["organizedMeeting"] });
  await call(bob, "copilot.agent.wake");
  await call(ada, "copilot.agent.wake");
  await t.waitFor(async () => {
    const planned = await get(task.id), confirmed = await get(dated);
    assert.equal(planned.planned.startAt, "2026-11-23T14:00:00.000Z", JSON.stringify((await call(ada, "copilot.agent.status")).failures));
    assert.equal(confirmed.ruleChanges?.[0].rule, "organizedMeeting", JSON.stringify((await call(ada, "copilot.agent.status")).failures));
  }, { timeout: 20000 });
  assert.equal((await get(undated)).state, "pending");
  assert.equal((await get(revised)).state, "pending");
  assert.equal((await get(forged.id)).state, "pending");
  assert.equal((await get(manual.id)).planned.startAt, "2026-11-23T13:00:00.000Z");
  assert.equal((await call(bob, "todos.item.list", { view: "pending" })).items[0].state, "pending");
  const changed = await get(task.id);
  const mcp = await api.mcp("tools/call", { name: "todos_rules_undo", arguments: { item: task.id, expectedVersion: changed.version } }, ada);
  assert.ok(!mcp.body.result.isError, JSON.stringify(mcp.body.result));
  assert.equal((await get(task.id)).planned.startAt, suggestion.start);
  await call(ada, "copilot.agent.wake");
  await t.waitFor(async () => assert.equal((await get(dated)).ruleChanges?.length, 2), { timeout: 20000 });
  await call(ada, "todos.rules.undo", { item: dated, expectedVersion: (await get(dated)).version, rule: "organizedMeeting" });
  assert.equal((await get(dated)).planned, undefined);
  const before = successfulRuns;
  await call(ada, "copilot.agent.wake");
  await t.waitFor(() => assert.ok(successfulRuns > before), { timeout: 20000 });
  assert.equal((await get(dated)).state, "pending");
  assert.equal((await get(task.id)).planned.startAt, suggestion.start);

  // A member once approved and actually used this exact scheduling operation. They later removed
  // the block by hand. Its spent receipt still answers a registry preflight, but gives a rule no authority.
  await call(bob, "localization.preferences.update", { changes: { timeZone: { value: "UTC", expectedVersion: 0 } } });
  const restricted = await call(bob, "todos.item.create", { title: "My reviewed appointment", due: "2026-11-23" });
  const reschedule = (await call(bob, "todos.rules.suggest", { item: restricted.id })).proposal;
  const fields = { item: restricted.id, start: reschedule.start.slice(0, 19), end: reschedule.end.slice(0, 19), timeZone: "UTC" };
  await call(bob, "copilot.policy.update", { key: "copilot.agentWriteActions", value: "ask", expectedVersion: 0 });
  const acting = await asAgent({ workspace: "default", actor: { kind: "person", id: "bob", name: "bob" }, role: "member", channel: "http", scopes: ["read", "write"], requestId: "bob-reviews-his-block" });
  const request = await catalog.ask("todos.item.schedule", fields, acting);
  assert.ok(request);
  await call(bob, "workspace.request.decide", { id: request.id, decision: "approve" });
  await catalog.execute("todos.item.schedule", fields, acting);
  await call(bob, "todos.item.unschedule", { item: restricted.id });
  assert.equal((await catalog.check("todos.item.schedule", fields, acting)).refusal, undefined);
  const ownRules = await call(bob, "todos.rules.settings");
  await call(bob, "todos.rules.configure", { enabled: ["weeklyPlan"], expectedVersion: ownRules.version });
  const beforeBob = bobRuns;
  await call(bob, "copilot.agent.wake");
  await t.waitFor(() => assert.ok(bobRuns > beforeBob), { timeout: 20000 });
  assert.equal((await call(bob, "todos.item.get", { item: restricted.id })).planned, undefined);

  // The independent read rule also needs direct permission for the task and its source calendar.
  await call(bob, "copilot.policy.update", { key: "copilot.agentWriteActions", value: "allowed", expectedVersion: 1 });
  await call(bob, "copilot.policy.update", { key: "copilot.agentReadActions", value: "ask", expectedVersion: 0 });
  for (const [operation, input] of [["todos.item.get", { item: restricted.id }], ["calendar.scheduling.personal", { date: "2026-11-23", durationMinutes: 30 }]] as const) {
    const readRequest = await catalog.ask(operation, input, acting);
    assert.ok(readRequest);
    await call(bob, "workspace.request.decide", { id: readRequest.id, decision: "approve" });
    await catalog.execute(operation, input, acting);
    assert.equal((await catalog.check(operation, input, acting)).refusal, undefined);
  }
  const beforeReads = bobRuns;
  await call(bob, "copilot.agent.wake");
  await t.waitFor(() => assert.ok(bobRuns > beforeReads), { timeout: 20000 });
  assert.equal((await call(bob, "todos.item.get", { item: restricted.id })).planned, undefined);

  await call(ada, "admin.setting.change", { key: "todos.allowPersonalTaskRules", expectedVersion: 0, value: ["organizedMeeting"] });
  const limited = await call(ada, "todos.rules.settings");
  assert.deepEqual(limited.allowed, ["organizedMeeting"]);
  await call(ada, "todos.rules.configure", { expectedVersion: limited.version, enabled: [] });
  assert.equal((await api.capability("todos.rules.configure", { expectedVersion: limited.version + 1, enabled: ["weeklyPlan"] }, ada)).status, 403);
});
