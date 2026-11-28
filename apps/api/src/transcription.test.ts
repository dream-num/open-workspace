import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";
import { configureSpeech, finishedRecording } from "./transcription.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": authorized recorded speech becomes a private, anchored transcript over HTTP and MCP (RAT-23/24)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,rtc,recording,models,transcription",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), visitor = await app.person("visitor", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const { id: recording, digest } = await finishedRecording(app.database, app.data, "ada", "default");
  const create = (headers: typeof ada) => app.capability("transcription.transcript.create", { recording }, headers);
  assert.notEqual((await create(ada)).status, 200, "opening a recording or having no configured speech model must not transcribe it");
  await configureSpeech((id, input) => app.capability(id, input, ada), stub);
  assert.notEqual((await create(visitor)).status, 200);
  const made = await Promise.all([create(ada), create(ada)]);
  for (const answer of made) assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(made[0].body, made[1].body);
  const { transcript } = made[0].body;
  let answer;
  for (let attempt = 0; attempt < 100; attempt++) {
    answer = await app.capability("transcription.transcript.get", { transcript }, ada);
    if (answer.status !== 200 || !["queued", "running"].includes(answer.body.state)) break;
    await delay(50);
  }
  assert.equal(answer?.body.state, "ready", JSON.stringify(answer?.body) + " / " + JSON.stringify((await app.database.work.tasks.get(transcript))?.error));
  assert.deepEqual(answer?.body.segments, [{ segmentId: "mic-1:0", sourceTrack: "mic-1", speaker: { endpointId: "room-mic" }, startMs: 1010,
    endMs: 1080, text: "A short meeting.", language: "en" }]);
  assert.equal(answer?.body.sourceRevision, 3);
  assert.deepEqual(answer.body.you, { export: true });
  const expectedRevision = answer.body.revision;
  const args = { transcript, expectedRevision };
  const exported = await app.capability("transcription.transcript.export", args, ada);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  assert.deepEqual(exported.body, { revision: expectedRevision, webvtt: "WEBVTT\n\nmic-1%3A0\n00:00:01.010 --> 00:00:01.080\n<v Microphone room-mic>A short meeting.</v>\n\n" });
  assert.equal((await app.capability("transcription.transcript.export", { ...args, expectedRevision: expectedRevision + 1 }, ada)).status, 409);
  const program = await app.app("Transcript reader", ada, "read");
  const result = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, program.headers);
  assert.equal(result.body.result?.isError, undefined, JSON.stringify(result.body));
  assert.deepEqual(JSON.parse(result.body.result.content[0].text).segments, answer.body.segments);
  assert.notEqual((await app.capability("transcription.transcript.get", { transcript }, visitor)).status, 200);
  assert.deepEqual((await app.capability("transcription.transcript.find", { recording, sourceRevision: 3 }, ada)).body, { transcript });
  const mcpExport = (headers: typeof program.headers) => app.mcp("tools/call", { name: toolName("transcription.transcript.export"), arguments: args }, headers);
  const programExport = await mcpExport(program.headers);
  assert.deepEqual(JSON.parse(programExport.body.result.content[0].text), exported.body);
  for (const [type, resource] of [["drive.file", recording], ["transcription.transcript", transcript]]) {
    await app.database.access.putGrant("default", { type, resource, subject: { kind: "user", id: "visitor" }, role: "viewer", grantedBy: "ada", grantedAt: Date.now() });
  }
  const viewing = await app.capability("transcription.transcript.get", { transcript }, visitor);
  assert.deepEqual([viewing.status, viewing.body.you], [200, { export: false }]);
  assert.equal((await app.capability("transcription.transcript.export", args, visitor)).status, 403);
  const visitorProgram = await app.app("Subtitle viewer", visitor, "read");
  assert.equal((await mcpExport(visitorProgram.headers)).body.result.isError, true);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; digest: string }[];
  assert.deepEqual(requests.filter(entry => entry.path === "/v1/audio/transcriptions").map(entry => entry.digest), [digest]);
  await app.capability("recording.recording.delete", { recording }, ada);
  assert.notEqual((await app.capability("transcription.transcript.export", args, ada)).status, 200);
  assert.notEqual((await app.capability("transcription.transcript.get", { transcript }, ada)).status, 200, "losing the source also removes the derivative read");
});
