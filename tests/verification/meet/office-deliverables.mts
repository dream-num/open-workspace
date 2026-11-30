import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { configureMinutes } from "../../../apps/api/src/minutes.testing.ts";
import { accountsServer, kindGrant } from "../../../apps/api/src/testing.ts";
import { finishedRecording } from "../../../apps/api/src/transcription.testing.ts";
import type { MeetingSummary, Transcript } from "../../../platform/core/src/call-artifacts.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { startModelStub } from "../../support/model-stub.mjs";

// Synthetic recording and scripted model replies. The meeting pipeline, employee OAuth grant and native Office units are real.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an employee's agent makes private native files from the cited minutes", async t => {
  const model = await startModelStub();
  t.after(() => model.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,recording,models,transcription,minutes",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await app.person("admin", "owner");
  await app.database.accounts.addAdministrator("admin@example.com", Date.now());
  await app.database.accounts.claimAdministrator("admin@example.com", "admin");
  await configureMinutes((id, input) => app.capability(id, input, admin), model);
  const employee = await app.person("ada", "member"), colleague = await app.person("bob", "member");
  const program = await app.app("Meeting follow-up", employee, "read write");
  async function text(id: string, args: object): Promise<string> {
    const response = await app.mcp("tools/call", { name: toolName(id), arguments: args }, program.headers);
    assert.equal(response.status, 200);
    const result = response.body.result;
    assert.ok(result && !result.isError, id + ": " + JSON.stringify(response.body));
    return result.content[0].text;
  }
  const tool = async (id: string, args: object) => JSON.parse(await text(id, args));
  async function ready(id: string, args: object) {
    const until = Date.now() + 30_000;
    do {
      const view = await tool(id, args);
      if (view.state === "ready") return view;
      assert.ok(["queued", "running"].includes(view.state), JSON.stringify(view));
      await wait(75);
    } while (Date.now() < until);
    assert.fail(id + " did not become ready");
  }
  async function script(id: string, response: object) {
    const answer = await fetch(`http://127.0.0.1:${model.port}/stub/script`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: id, responses: [response] }),
    });
    assert.ok(answer.ok);
  }

  const guide = await tool("workspace.skills.get", { name: "documents" });
  for (const id of ["minutes.summary.export", "office.slide.add", "office.board.add", "office.board.change"]) {
    assert.ok(guide.text.includes(toolName(id)), id + " must be discoverable in the employee's skill");
  }
  const decision = "Keep the east entrance.", action = "Check the exit signs for the east entrance.";
  await script("whisper-1", { transcript: { task: "transcribe", language: "en", duration: 0.12, text: decision + " " + action,
    segments: [
      { type: "transcript.text.segment", id: "first", start: 0.01, end: 0.06, speaker: "provider-a", text: decision },
      { type: "transcript.text.segment", id: "second", start: 0.07, end: 0.11, speaker: "provider-b", text: action },
    ] } });
  const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default");
  const { transcript } = await tool("transcription.transcript.create", { recording });
  const original: Transcript = await ready("transcription.transcript.get", { transcript });
  assert.deepEqual(original.segments.map(p => [p.text, p.speaker.label, p.speaker.confirmedUserId]), [[decision, "1", undefined], [action, "2", undefined]]);
  assert.deepEqual(original.segments.map(p => [p.startMs, p.endMs]), [[1010, 1060], [1070, 1110]]);
  const correction = await app.capability("transcription.transcript.edit", { transcript, expectedRevision: original.revision,
    segmentId: original.segments[0].segmentId, confirmedUserId: "ada" }, employee);
  assert.equal(correction.status, 200, JSON.stringify(correction.body));
  const source: Transcript = await tool("transcription.transcript.get", { transcript });
  assert.deepEqual(source.segments.map(p => p.speaker.confirmedUserId), ["ada", undefined]);
  await script("gpt-4.1", { text: JSON.stringify({ items: [
    { kind: "decision", text: decision, segments: [source.segments[0].segmentId], due: null },
    { kind: "action", text: action, segments: [source.segments[1].segmentId], due: null },
  ] }) });
  const { summary } = await tool("minutes.summary.generate", { transcript, expectedRevision: source.revision });
  const minutes: MeetingSummary = await ready("minutes.summary.get", { summary });
  const exported = await tool("minutes.summary.export", { summary });
  assert.equal(exported.revision, minutes.revision);
  const { file: doc } = await tool("office.minutes.create", { summary, expectedRevision: minutes.revision });
  const docText = await text("office.doc.read", { id: doc });
  for (const excerpt of [decision, action, "0:01.010–0:01.060 · mic-1:0", "0:01.070–0:01.110 · mic-1:1"]) {
    assert.ok(docText.includes(excerpt), "Saved Smart Doc must include " + excerpt);
  }
  assert.match(exported.markdown, /`0:01\.010–0:01\.060`/);
  assert.match(exported.markdown, /`0:01\.070–0:01\.110`/);
  const reader = await app.app("Minutes reader", employee, { scope: "read", items: [
    { ...kindGrant("minutes.summary", "read"), resource: { kind: "minutes.summary", id: summary } },
  ] });
  const limited = (id: string) => app.mcp("tools/call", { name: toolName(id), arguments: { summary } }, reader.headers);
  assert.equal((await limited("minutes.summary.get")).body.result.isError, undefined);
  assert.equal((await limited("minutes.summary.export")).body.result.isError, true);
  assert.deepEqual(minutes.structuredResult.map(item => item.text), [decision, action]);
  const [point, task] = minutes.structuredResult;
  assert.equal(task.assigneeId, undefined);
  assert.equal(task.dueDate, undefined);
  const citations = minutes.structuredResult.map((item, i) => {
    const segment = source.segments[i];
    assert.deepEqual(item.evidence, [{ transcriptRevision: source.revision, segmentId: segment.segmentId, startMs: segment.startMs, endMs: segment.endMs }]);
    return `Transcript ${transcript}, revision ${source.revision}, ${segment.segmentId}, ${segment.startMs}–${segment.endMs} ms`;
  });
  const create = async (kind: string, name: string) => (await tool("office.document.create", { kind, name })).id as string;
  const sheet = await create("sheet", "Entrance action tracker");
  const rows = [["Action", "Owner", "Due", "Evidence"], [task.text, null, null, citations[1]]];
  await tool("office.sheet.write", { id: sheet, cell: "A1", rows });
  assert.deepEqual((await tool("office.sheet.read", { id: sheet, range: "A1:D2" })).values, rows);
  const slides = await create("slide", "Entrance decision");
  const notes = citations[0] + " · Confirmed speaker: " + source.segments[0].speaker.confirmedUserId;
  await tool("office.slide.add", { id: slides, slides: [{ title: "Decision", body: point.text, notes }] });
  const [page] = (await tool("office.slide.read", { id: slides })).slides;
  assert.ok(page.elements.some((el: { text?: string }) => el.text === point.text));
  assert.equal(page.notes, notes);
  const board = await create("board", "Entrance follow-up");
  const { added } = await tool("office.board.add", { id: board, items: [
    { type: "sticky", key: "decision", text: point.text + "\n" + citations[0] },
    { type: "sticky", key: "action", text: task.text + "\n" + citations[1] },
    { type: "connector", from: "decision", to: "action", text: "Follow-up" },
  ] });
  await tool("office.board.change", { id: board, change: "move", element: added[1], left: 350, top: 110 });
  const { elements } = await tool("office.board.read", { id: board });
  assert.deepEqual(elements.map((el: { id: string }) => el.id), added);
  assert.deepEqual(elements.map((el: { text: string }) => el.text), [point.text + "\n" + citations[0], task.text + "\n" + citations[1], "Follow-up"]);
  assert.deepEqual([elements[2].from, elements[2].to], added.slice(0, 2));
  assert.deepEqual([elements[1].left, elements[1].top], [350, 110]);
  for (const [name, input] of [
    ["transcription.transcript.get", { transcript }], ["minutes.summary.get", { summary }],
    ["office.doc.read", { id: doc }], ["office.sheet.read", { id: sheet }], ["office.slide.read", { id: slides }], ["office.board.read", { id: board }],
  ] as const) {
    const refused = await app.capability(name, input, colleague);
    assert.ok([403, 404].includes(refused.status), name + ": " + refused.status);
  }
});
