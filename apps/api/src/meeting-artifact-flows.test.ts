import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { FlowDocument } from "@open-workspace/automation-server/flows";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Token } from "@open-workspace/server-core/module";
import { NOTIFICATIONS, type Notifications } from "@open-workspace/server-core/notifications";
import { installed } from "./modules.ts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { configureMinutes } from "./minutes.testing.ts";
import { accountsServer } from "./testing.ts";
import { finishedRecording } from "./transcription.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": personal meeting flows start only on an enabled person's ready transcript (RAT-27)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let pauseDelivery = true;
  let queue!: Tasks;
  const modules = installed.map(module => module.manifest.id !== "minutes" ? module : {
    ...module, start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
      queue = services.get(TASKS);
      const inbox = services.find(NOTIFICATIONS);
      assert.ok(inbox);
      const delivery: Notifications = { ...inbox, async notify(context, notice) {
        if (pauseDelivery) throw new WorkspaceError("conflict", "The inbox is being restored.");
        return inbox.notify(context, notice);
      } };
      return module.start(host, { ...services, find<T>(token: Token<T>) { return token.key === NOTIFICATIONS.key ? delivery as T : services.find(token); } });
    },
  });
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,rtc,recording,transcription,minutes,models,automation,admin,notifications",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, modules).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), bob = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (id: string, input: object) => app.capability(id, input, ada);
  const ok = async (id: string, input: object, headers = ada) => {
    const answer = await app.capability(id, input, headers);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  };
  await configureMinutes(call, stub);
  const request = await app.app("Meeting flow planner", ada, "read write");
  const list = await app.mcp("tools/call", { name: "automation_template_list", arguments: {} }, request.headers);
  const { templates } = JSON.parse(list.body.result.content[0].text) as { templates: { id: string; definition?: FlowDocument; missing?: string[] }[] };
  const template = templates.find(item => item.id === "meeting-minutes");
  assert.ok(template?.definition, JSON.stringify(template?.missing));
  const docTemplate = templates.find(item => item.id === "meeting-notes-doc");
  assert.ok(docTemplate?.definition, JSON.stringify(docTemplate?.missing));
  const docFlow = await ok("automation.flow.create", { definition: docTemplate.definition });
  const draft = await ok("automation.flow.create", { definition: template.definition });
  assert.equal(docFlow.enabled, false);
  assert.equal(draft.enabled, false);
  const personal = { id: draft.id, revision: draft.draftRevision };
  const program = await app.mcp("tools/call", { name: "automation_flow_turnon", arguments: personal }, request.headers);
  assert.ok(program.body.error || program.body.result?.isError);

  const script = async (model: string, responses: object[]) => {
    const result = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }),
    });
    assert.ok(result.ok);
  };
  let lastRecording = "";
  const spoken = "Please review the budget.";
  const speech = { transcript: { task: "transcribe", text: spoken, language: "en", duration: 0.12,
    segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text: spoken, tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] } };
  await script("whisper-1", [speech, speech, speech]);
  await script("gpt-4.1", [{ text: JSON.stringify({ items: [{ kind: "topic", text: "Budget review", segments: ["mic-1:0"], due: null }] }) }]);
  async function transcribe(owner: string, headers: typeof ada) {
    const { id: recording } = await finishedRecording(app.database, app.data, owner, "default");
    lastRecording = recording;
    const { transcript } = await ok("transcription.transcript.create", { recording }, headers);
    await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript }, headers)).state, "ready"), { timeout: 10000 });
    return transcript as string;
  }
  const readyEvent = async (type: string, subject: string) => {
    const event = (await app.database.work.outbox.list({ workspace: "default", type, limit: 30 })).find(entry => entry.subject === subject);
    assert.ok(event);
    return event;
  };
  const before = await transcribe("ada", ada);
  assert.deepEqual(await ok("minutes.summary.find", { transcript: before }), { canGenerate: true });
  // Both sides will bear exactly this future wall-clock value; the committed outbox sequence decides which runs.
  const sameInstant = "2040-01-01T00:00:00.000Z";
  const old = { ...await readyEvent("transcription.transcript.ready", before), id: randomUUID(), correlationid: randomUUID(), time: sameInstant };
  await app.database.work.outbox.add(old, Date.now());
  await ok("automation.flow.turnon", personal);
  await ok("automation.flow.turnon", { id: docFlow.id, revision: docFlow.draftRevision });
  const delayed = await queue.enqueue("workspace.event.deliver", { event: old.id, subscriber: "automation.documents" },
    { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
  await t.waitFor(async () => assert.equal((await queue.get(delayed.id))?.state, "done"), { timeout: 10000 });
  const other = await transcribe("bob", bob);
  const mine = await transcribe("ada", ada);
  const find = () => ok("minutes.summary.find", { transcript: mine });
  await t.waitFor(async () => assert.ok((await find()).summary, JSON.stringify(await ok("automation.run.list", { format: "document", flow: draft.id }))), { timeout: 10000 });
  const { summary } = await find();
  const minutes = () => ok("minutes.summary.get", { summary });
  await t.waitFor(async () => assert.equal((await minutes()).state, "ready"), { timeout: 10000 });
  const ready = await minutes();
  const item = ready.structuredResult[0];
  assert.ok(item);
  assert.equal(ready.transcriptRef.id, mine);
  assert.equal(item.evidence[0].transcriptRevision, ready.sourceRevision);
  assert.equal(item.text, "Budget review");
  assert.deepEqual(await ok("minutes.summary.find", { transcript: other }, bob), { canGenerate: true });
  assert.deepEqual(await ok("minutes.summary.find", { transcript: before }), { canGenerate: true });

  const flowRuns = (id: string) => ok("automation.run.list", { format: "document", flow: id });
  const notices = async (headers = ada) => (await ok("notifications.notification.list", { app: "minutes" }, headers)).notifications;
  await t.waitFor(async () => assert.equal((await flowRuns(docFlow.id))[0]?.state, "failed"), { timeout: 10000 });
  const [interrupted] = await flowRuns(docFlow.id);
  const failed = await ok("automation.run.get", { id: interrupted.id });
  assert.deepEqual(failed.steps.map((step: { state: string }) => step.state), ["done", "failed"]);
  assert.deepEqual(await notices(), []);
  const firstFile = (await minutes()).documentRef.id;
  assert.match(String(await ok("office.doc.read", { id: firstFile })), /Budget review/);
  await ok("office.doc.write", { id: firstFile, text: "My own additions" });
  pauseDelivery = false;
  await ok("automation.run.resume", { id: interrupted.id });
  await t.waitFor(async () => assert.equal((await notices()).length, 1), { timeout: 10000 });
  const resumed = await ok("automation.run.get", { id: interrupted.id });
  assert.deepEqual(resumed.steps.map((step: { attempt: number }) => step.attempt), [1, 2]);
  const { documentRef } = await minutes();
  const file = documentRef.id;
  const [notice] = await notices();
  assert.equal(notice.title, "Your meeting minutes are ready");
  assert.equal(notice.link, "/#/file/" + file);
  assert.ok(!JSON.stringify(notice).includes(item.text));
  assert.equal(file, firstFile);
  assert.match(String(await ok("office.doc.read", { id: file })), /My own additions/);
  assert.notEqual((await app.capability("office.doc.read", { id: file }, bob)).status, 200);
  assert.deepEqual(await notices(bob), []);
  const notification = { summary, document: file, expectedRevision: ready.revision };
  assert.equal((await call("minutes.summary.notify", { ...notification, expectedRevision: ready.revision + 1 })).status, 409);
  assert.equal((await call("minutes.summary.notify", { ...notification, document: "unrelated" })).status, 404);
  assert.equal((await app.capability("minutes.summary.notify", notification, bob)).status, 404);
  const programNotice = async () => (await app.mcp("tools/call", { name: "minutes_summary_notify", arguments: notification }, request.headers)).body.result;
  const asked = await programNotice();
  assert.equal(asked.isError, true);
  assert.ok(await app.confirm(asked.structuredContent, ada));
  assert.deepEqual(JSON.parse((await programNotice()).content[0].text), { summary });

  for (const [type, subject, flow] of [
    ["transcription.transcript.ready", mine, draft.id], ["minutes.summary.ready", summary, docFlow.id],
  ]) {
    const event = await readyEvent(type, subject);
    if (flow === draft.id) await ok("automation.flow.turnon", personal);
    const repeated = { ...event, id: randomUUID(), correlationid: randomUUID(), time: sameInstant };
    await app.database.work.outbox.add(repeated, Date.now());
    const delivered = await queue.enqueue("workspace.event.deliver", { event: repeated.id, subscriber: "automation.documents" },
      { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });
    await t.waitFor(async () => assert.equal((await queue.get(delivered.id))?.state, "done"), { timeout: 10000 });
    await t.waitFor(async () => {
      const runs = await flowRuns(flow);
      assert.equal(runs.filter((run: { state: string }) => run.state === "done").length, flow === draft.id ? 2 : 1, JSON.stringify(runs));
    }, { timeout: 10000 });
  }
  assert.equal((await find()).summary, summary);
  assert.equal((await minutes()).documentRef.id, file);
  assert.match(String(await ok("office.doc.read", { id: file })), /My own additions/);
  assert.equal((await app.database.files.catalog("default")).filter(row => row.name === "Meeting minutes").length, 1);
  assert.deepEqual((await notices()).map((entry: { id: string }) => entry.id), [notice.id]);
  const originalRecording = lastRecording;
  const readyEvents = await app.database.work.outbox.list({ workspace: "default", type: "minutes.summary.ready", limit: 10 });
  assert.deepEqual([...new Set(readyEvents.map(event => event.subject))], [summary]);
  await ok("recording.recording.delete", { recording: originalRecording });
  assert.notEqual((await call("minutes.summary.notify", notification)).status, 200);
  assert.equal((await notices()).length, 1);

  // A saved Doc survives withdrawal of the opt-in. An old failed delivery cannot resume under a later opt-in.
  pauseDelivery = true;
  await script("whisper-1", [speech]);
  await script("gpt-4.1", [{ text: JSON.stringify({ items: [{ kind: "topic", text: "New call", segments: ["mic-1:0"], due: null }] }) }]);
  const another = await transcribe("ada", ada);
  await t.waitFor(async () => assert.equal((await flowRuns(docFlow.id))[0]?.state, "failed"), { timeout: 10000 });
  const [previous] = await flowRuns(docFlow.id);
  const newSummary = await ok("minutes.summary.find", { transcript: another });
  const newDoc = (await ok("minutes.summary.get", newSummary)).documentRef.id;
  await ok("automation.flow.turnoff", { id: docFlow.id });
  await ok("automation.flow.turnon", { id: docFlow.id, revision: docFlow.draftRevision });
  pauseDelivery = false;
  await ok("automation.run.resume", { id: previous.id });
  await t.waitFor(async () => assert.match((await ok("automation.run.get", { id: previous.id })).error?.message ?? "", /no longer enabled/), { timeout: 10000 });
  assert.equal((await notices()).length, 1);
  assert.match(String(await ok("office.doc.read", { id: newDoc })), /New call/);
});
