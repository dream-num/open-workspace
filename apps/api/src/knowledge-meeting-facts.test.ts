import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import type { EntityNeighbourhood, KnowledgeEntity } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { configureMinutes } from "./minutes.testing.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": cited meeting decisions and actions follow the current minutes and the reader's grants (KAT-07)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const { weeklyReportActions } = await import(new URL("../../../tests/support/weekly-report-actions.ts", import.meta.url).href);
  let gate: (() => Promise<void>) | undefined;
  const stub = await startModelStub({ onChat: () => gate?.() });
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,models,files,drive,rtc,meet,recording,transcription,minutes,todos,calendar,knowledge",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member"), grace = await app.person("grace", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (name: string, input: object, who = ada) => {
    const reply = await app.capability(name, input, who);
    assert.equal(reply.status, 200, name + " " + JSON.stringify(reply.body));
    return reply.body;
  };
  await configureMinutes((name, input) => app.capability(name, input, ada), stub);
  const { id: connection } = await ok("models.connection.create", { name: "Private knowledge model", preset: "openai-compatible", address: stub.url, key: stub.key, private: true });
  assert.equal((await ok("models.connection.test", { id: connection })).ok, true);
  const model = "gpt-4.1-mini";
  await ok("models.use.update", { use: "knowledge.extract", expectedVersion: 0, model: { connection, model }, fallbacks: [] });
  await ok("models.feature.enable", { feature: "knowledge.meetingFacts", expectedVersion: 0 });
  await ok("models.use.update", { use: "knowledge.answer", expectedVersion: 0, model: { connection, model: "gpt-4.1" }, fallbacks: [] });
  await ok("models.feature.enable", { feature: "knowledge.answers", expectedVersion: 0 });
  const { meeting } = await ok("meet.meeting.create", { access: "trusted" });
  const join = (who: typeof ada) => ok("meet.session.join", { code: meeting.code }, who);
  const { join: host } = await join(ada);
  const occurrence = { meeting: meeting.id, call: host.call.id };
  await ok("meet.attendance.set", { ...occurrence, expectedVersion: 0, enabled: true });
  await join(bob);
  await join(grace);
  await ok("rtc.call.end", { call: occurrence.call });
  const attendance = await ok("meet.attendance.get", occurrence);
  assert.equal(attendance.state, "ready");
  assert.ok(attendance.attendees.some((attendee: { user: string }) => attendee.user === "grace"));

  const decision = "The budget review moved to noon.";
  const { recording, script, notes: fixtureNotes } = await weeklyReportActions(app.database, app.data, "ada", "default", stub.port,
    [{ kind: "decision", text: decision, segments: ["mic-1:2"], due: null, owner: null },
      { kind: "disagreement", text: "A proposal to close the office is still disputed.", segments: ["mic-1:2"], due: null, owner: null }], occurrence);
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 15000 });
  const unreviewed = await ok("transcription.transcript.get", { transcript });
  await ok("transcription.transcript.edit", { transcript, expectedRevision: unreviewed.revision, segmentId: "mic-1:0", confirmedUserId: "bob" });
  // This action cites two passages. Only the second one contains the person's name.
  assert.ok((await fetch("http://127.0.0.1:" + stub.port + "/stub/reset", { method: "POST" })).ok);
  fixtureNotes.items[0].segments = ["mic-1:2", "mic-1:0"];
  await script("gpt-4.1", { text: JSON.stringify(fixtureNotes) });
  const { summary } = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", { summary })).state, "ready"), { timeout: 15000 });
  const notes = await ok("minutes.summary.get", { summary });
  const phrases = [notes.structuredResult[0].text, notes.structuredResult[1].text, decision] as string[];
  const respond = async () => script(model, { text: JSON.stringify({ observations: [
    ...phrases.map((quote, i) => ({ point: i + 1, kind: i === 2 ? "Decision" : "ActionItem", quote, confidence: 0.91 })),
    { point: 3, kind: "ActionItem", quote: "Send payroll to the whole organization", confidence: 1 },
    { point: 15, kind: "Decision", quote: decision, confidence: 0.8 },
    { point: 3, kind: "ActionItem", quote: decision, confidence: 1 },
    { point: 4, kind: "Decision", quote: "close the office", confidence: 1 },
  ] }) });
  const asks = async () => ((await (await fetch("http://127.0.0.1:" + stub.port + "/stub/requests")).json()) as { model?: string }[]).filter(r => r.model === model);
  const search = async (type: string, query: string, who = ada): Promise<KnowledgeEntity[]> => (await ok("knowledge.entity.search", { type, query }, who)).entities;
  await t.waitFor(async () => assert.equal((await ok("knowledge.search", { module: "minutes", query: "noon" })).passages.length, 1), { timeout: 15000 });
  assert.equal((await asks()).length, 0);
  await respond();
  gate = async () => {
    gate = undefined;
    await ok("admin.setting.change", { key: "knowledge.privateEmbeddings", value: false, expectedVersion: 0 });
    await t.waitFor(async () => {
      const jobs = await app.database.work.tasks.list({ workspace: "default", queue: "knowledge.index", limit: 100 });
      assert.ok(jobs.some(job => job.state === "done" && (job.input as { type?: string; version?: string }).type === "minutes.summary"
        && (job.input as { version?: string }).version === "privacy:1"));
    }, { timeout: 15000 });
  };
  await ok("admin.setting.change", { key: "knowledge.extractMeetings", value: true, expectedVersion: 0 });
  await t.waitFor(async () => assert.equal((await search("Decision", "noon")).length, 1), { timeout: 20000 });
  assert.equal((await asks()).length, 1);
  assert.equal((await app.database.work.tasks.list({ workspace: "default", queue: "knowledge.extract", limit: 10 })).length, 1);
  const [decided] = await search("Decision", "noon");
  const [report] = await search("ActionItem", "report");
  const [forecast] = await search("ActionItem", "staffing");
  const graph = (id: string, who = ada): Promise<EntityNeighbourhood> => ok("knowledge.entity.related", { id }, who);
  const d = await graph(decided.id), a = await graph(report.id);
  assert.equal(decided.name, decision);
  assert.deepEqual(d.relations.map(r => r.type), ["decidedIn"]);
  assert.equal(d.entities[0].type, "Meeting");
  assert.deepEqual(a.relations.map(r => r.type).sort(), ["assignedTo", "followsFrom"]);
  assert.deepEqual(a.entities.filter(e => e.type === "Person").map(e => e.principal), ["bob"]);
  const ownerAnchor = a.relations.find(r => r.type === "assignedTo")?.sources[0].passage?.anchor;
  assert.ok(ownerAnchor?.kind === "minutes");
  assert.deepEqual([ownerAnchor.segmentId, ownerAnchor.href], ["mic-1:0", "#/meet/minutes/" + summary + "/0/" + notes.revision + "/1"]);
  assert.deepEqual((await graph(forecast.id)).relations.map(r => r.type), ["followsFrom"]);
  assert.deepEqual(await search("ActionItem", "noon"), []);
  assert.deepEqual(await search("Decision", "office"), []);
  const source = d.relations[0].sources[0];
  assert.deepEqual([source.origin, source.confidence, source.resource.id, source.passage?.revision], ["model", 0.91, summary, String(notes.revision)]);
  const passage = await ok("knowledge.passage.get", { id: source.passage!.id });
  assert.deepEqual([passage.text, passage.anchor.segmentId, passage.anchor.href], [decision, "mic-1:2", "#/meet/minutes/" + summary + "/2/" + notes.revision]);
  assert.deepEqual(await search("Decision", "noon", bob), []);
  const statements = async (word: string, who = ada) => (await ok("knowledge.expertise.search", { query: word }, who)).entries.filter((entry: { role: string }) => entry.role === "minutes.speakerOf");
  assert.deepEqual(await statements("weekly"), []);
  await ok("admin.setting.change", { key: "knowledge.expertise", value: true, expectedVersion: 0 });
  await t.waitFor(async () => assert.equal((await statements("weekly")).length, 1), { timeout: 15000 });
  const [statement] = await statements("weekly");
  assert.equal(statement.person.id, "bob");
  const expertise = await ok("knowledge.expertise.search", { query: "weekly" });
  assert.ok(!expertise.entries.some((entry: { person: { id: string } }) => entry.person.id === "grace"),
    "even the organizer who can see Grace on this meeting’s attendance report cannot recommend her from attendance");
  assert.equal(statement.subject, "Bob will deliver the weekly report by Friday.");
  assert.equal(statement.source.origin, "module");
  assert.equal(statement.source.passage.anchor.segmentId, "mic-1:0");
  assert.equal(statement.source.passage.anchor.href, "#/meet/minutes/" + summary + "/0/" + notes.revision + "/1");
  assert.deepEqual(await statements("forecast"), []);
  assert.deepEqual(await statements("noon"), []);
  assert.deepEqual(await statements("weekly", grace), []);
  assert.deepEqual(await statements("weekly", bob), []);
  const share = { summary, expectedRevision: notes.revision, user: "bob" };
  await ok("minutes.summary.share", { ...share, shared: true });
  const profile = (await app.mcp("tools/call", { name: toolName("knowledge.expertise.mine"), arguments: {} }, bob)).body.result;
  assert.ok(!profile.isError, JSON.stringify(profile));
  assert.ok(JSON.parse(profile.content[0].text).entries.some((entry: { relation: string }) => entry.relation === statement.relation));
  await ok("knowledge.expertise.correct", { relation: statement.relation, hidden: true }, bob);
  assert.deepEqual(await statements("weekly"), []);
  const attributed = (await search("minutes.SpokenPassage", "weekly"))[0];
  assert.ok(attributed);
  await ok("admin.setting.change", { key: "knowledge.expertise", value: false, expectedVersion: 1 });
  assert.equal((await app.capability("knowledge.entity.get", { id: attributed.id }, ada)).status, 404);
  await ok("admin.setting.change", { key: "knowledge.expertise", value: true, expectedVersion: 2 });
  await t.waitFor(async () => assert.ok((await search("minutes.SpokenPassage", "weekly")).length), { timeout: 15000 });
  assert.deepEqual(await statements("weekly"), [], "a reindex preserves the employee's correction");
  await ok("knowledge.expertise.correct", { relation: statement.relation, hidden: false }, bob);
  assert.equal((await statements("weekly", bob))[0].person.id, "bob");
  const client = await app.app("Meeting reader", bob, "read");
  const program = () => app.mcp("tools/call", { name: toolName("knowledge.entity.related"), arguments: { id: decided.id } }, client.headers);
  const viaMcp = (await program()).body.result;
  assert.ok(!viaMcp.isError, JSON.stringify(viaMcp));
  assert.deepEqual(JSON.parse(viaMcp.content[0].text), d);
  const answer = { text: JSON.stringify({ found: true, answer: decision, used: [1] }) };
  await script("gpt-4.1", answer);
  const question = { question: "When was the budget review moved to noon?", module: "minutes", limit: 1 };
  const reply = await ok("knowledge.answer", question, bob);
  assert.equal(reply.answer, decision);
  assert.equal(reply.sources[0].anchor.href, passage.anchor.href);
  gate = async () => { gate = undefined; await ok("minutes.summary.share", { ...share, shared: false }); };
  await script("gpt-4.1", answer);
  const withdrawn = await app.capability("knowledge.answer", question, bob);
  assert.ok([403, 404].includes(withdrawn.status), JSON.stringify(withdrawn.body));
  assert.deepEqual(await ok("knowledge.answer", question, bob), { found: false, sources: [] });
  assert.equal((await program()).body.result.isError, true);
  assert.deepEqual(await statements("weekly", bob), []);
  assert.notEqual((await app.capability("knowledge.passage.get", { id: passage.id }, bob)).status, 200);
  assert.deepEqual(await search("ActionItem", "report", grace), []);
  // Text read by the extractor creates no task. The organizer's ordinary submission creates one for each intended owner.
  const pending = async (who: typeof ada) => (await ok("todos.item.list", { view: "pending" }, who)).items;
  await ok("minutes.summary.propose", { summary, expectedRevision: notes.revision });
  await ok("minutes.summary.propose", { summary, expectedRevision: notes.revision });
  assert.deepEqual((await pending(bob)).map((item: { title: string }) => item.title), [phrases[0]]);
  assert.deepEqual((await pending(ada)).map((item: { title: string }) => item.title), [phrases[1]]);
  await respond();
  const edited = await ok("minutes.summary.edit", { summary, expectedRevision: notes.revision, item: 0, text: phrases[0], assigneeId: "grace" });
  await t.waitFor(async () => {
    const revision = await graph(report.id);
    assert.deepEqual(revision.entities.filter(e => e.type === "Person").map(e => e.principal), ["grace"]);
    assert.equal(revision.relations[0].sources[0].passage?.revision, String(edited.revision));
  }, { timeout: 20000 });
  assert.equal((await asks()).length, 2);
  await ok("admin.setting.change", { key: "knowledge.extractMeetings", value: false, expectedVersion: 1 });
  assert.deepEqual(await search("Decision", "noon"), []);
  assert.equal((await ok("knowledge.search", { query: "noon", module: "minutes" })).passages.length, 1);
  const original = await ok("transcription.transcript.get", { transcript });
  await ok("transcription.transcript.edit", { transcript, expectedRevision: original.revision, segmentId: "mic-1:1", text: "Prepare the revised staffing forecast." });
  assert.deepEqual(await statements("weekly"), [], "a new transcript revision withdraws prior attributed speech immediately");
  assert.deepEqual((await ok("knowledge.search", { query: "noon", module: "minutes" })).passages, []);
  await t.waitFor(async () => assert.equal(await app.database.knowledge.passage("default", passage.id), undefined), { timeout: 15000 });
  await script("gpt-4.1", { text: JSON.stringify(fixtureNotes) });
  const next = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => assert.equal((await ok("knowledge.search", { query: "noon", module: "minutes" })).passages[0]?.resource.id, next.summary), { timeout: 15000 });
  await ok("recording.recording.delete", { recording });
  assert.deepEqual((await ok("knowledge.search", { query: "noon", module: "minutes" })).passages, []);
});
