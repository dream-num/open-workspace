import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION, type Authorization } from "@open-workspace/server-core/authorization";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant } from "./testing.ts";
import { configureSpeech, finishedRecording } from "./transcription.testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": authorized recorded speech becomes a private, anchored transcript over HTTP and MCP (RAT-23/24)", async t => {
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let authorization!: Authorization;
  const fixture: ServerModule = {
    manifest: { id: "speechfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AUTHORIZATION] },
    start(_host, services) { authorization = services.get(AUTHORIZATION); return {}; },
  };
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,rtc,recording,models,transcription,knowledge,speechfixture",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await app.person("ada", "owner"), visitor = await app.person("visitor", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const { id: recording, digest } = await finishedRecording(app.database, app.data, "ada", "default");
  const create = (headers: typeof ada) => app.capability("transcription.transcript.create", { recording }, headers);
  assert.notEqual((await create(ada)).status, 200, "opening a recording or having no configured speech model must not transcribe it");
  await configureSpeech((id, input) => app.capability(id, input, ada), stub);
  const response = { task: "transcribe", text: "A short meeting. Agreed.", language: "en", duration: 0.12,
    segments: [
      { type: "transcript.text.segment", id: "a", start: 0.01, end: 0.08, text: "A short meeting.", speaker: "ada", marks: ["unknownFlag", "overlap", "overlap"] },
      { id: 1, seek: 1, start: 0.05, end: 0.11, text: "Agreed.", tokens: [14], temperature: 0, avg_logprob: -1.75, compression_ratio: 1, no_speech_prob: 1 },
      { type: "transcript.text.segment", id: "c", start: 0.11, end: 0.12, text: "", speaker: "unknown", marks: ["inaudible", "uncertainSpeaker"] },
      { id: 3, seek: 0, start: 0.115, end: 0.12, text: "OK.", tokens: [], temperature: 0, avg_logprob: 0.5, compression_ratio: 1, no_speech_prob: -0.1, marks: ["unsupported"] },
      { type: "transcript.text.segment", id: "d", start: 0.11, end: 0.12, text: "", speaker: "unknown" },
    ] };
  assert.ok((await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses: [{ transcript: response }] }) })).ok);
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
  const overlapping = { segmentId: "mic-1:1", sourceTrack: "mic-1", speaker: { endpointId: "room-mic" }, startMs: 1050, endMs: 1110, text: "Agreed.", language: "en",
    evidence: { model: "whisper-1", whisper: { avg_logprob: -1.75, no_speech_prob: 1 } } };
  const inaudible = { segmentId: "mic-1:2", sourceTrack: "mic-1", speaker: { endpointId: "room-mic" }, startMs: 1110, endMs: 1120, text: "", language: "en",
    evidence: { model: "whisper-1", marks: ["inaudible", "uncertainSpeaker"] } };
  const plain = { segmentId: "mic-1:3", sourceTrack: "mic-1", speaker: { endpointId: "room-mic" }, startMs: 1115, endMs: 1120, text: "OK.", language: "en" };
  assert.deepEqual(answer?.body.segments, [{ segmentId: "mic-1:0", sourceTrack: "mic-1", speaker: { endpointId: "room-mic", label: "1" }, startMs: 1010,
    endMs: 1080, text: "A short meeting.", language: "en", evidence: { model: "whisper-1", marks: ["overlap"] } }, overlapping, inaudible, plain]);
  assert.equal(answer?.body.sourceRevision, 3);
  assert.deepEqual(answer.body.you, { export: true, edit: true });
  const expectedRevision = answer.body.revision;
  const args = { transcript, expectedRevision };
  const exported = await app.capability("transcription.transcript.export", args, ada);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  assert.deepEqual(exported.body, { revision: expectedRevision, webvtt: "WEBVTT\n\nmic-1%3A0\n00:00:01.010 --> 00:00:01.080\n<v Microphone room-mic>A short meeting.</v>\n\nmic-1%3A1\n00:00:01.050 --> 00:00:01.110\n<v Microphone room-mic>Agreed.</v>\n\nmic-1%3A2\n00:00:01.110 --> 00:00:01.120\n<v Microphone room-mic>[inaudible]</v>\n\nmic-1%3A3\n00:00:01.115 --> 00:00:01.120\n<v Microphone room-mic>OK.</v>\n\n" });
  assert.equal((await app.capability("transcription.transcript.export", { ...args, expectedRevision: expectedRevision + 1 }, ada)).status, 409);
  const program = await app.app("Transcript reader", ada, "read");
  const result = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, program.headers);
  assert.equal(result.body.result?.isError, undefined, JSON.stringify(result.body));
  assert.deepEqual(JSON.parse(result.body.result.content[0].text).segments, answer.body.segments);
  for (const allowed of [transcript, "different-transcript"]) {
    const delegated = await app.app("One transcript " + allowed, ada, { scope: "read", items: [
      { ...kindGrant("transcription.transcript", "read"), resource: { kind: "transcription.transcript", id: allowed } },
    ] });
    const get = await app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript } }, delegated.headers);
    if (allowed === transcript) assert.deepEqual(JSON.parse(get.body.result.content[0].text).segments, answer.body.segments);
    else {
      assert.equal(get.body.result.isError, true);
      assert.ok(!JSON.stringify(get.body).includes("avg_logprob"));
    }
  }
  assert.notEqual((await app.capability("transcription.transcript.get", { transcript }, visitor)).status, 200);
  assert.deepEqual((await app.capability("transcription.transcript.find", { recording, sourceRevision: 3 }, ada)).body, { transcript });
  const mcpExport = (headers: typeof program.headers) => app.mcp("tools/call", { name: toolName("transcription.transcript.export"), arguments: args }, headers);
  const programExport = await mcpExport(program.headers);
  assert.deepEqual(JSON.parse(programExport.body.result.content[0].text), exported.body);
  const subject = { kind: "user", id: "visitor" } as const;
  assert.equal((await app.capability("drive.access.grant", { id: recording, subject, role: "viewer" }, ada)).status, 200);
  await authorization.grant({ workspace: "default", actor: { kind: "person", id: "ada", name: "ada" },
    role: "owner", scopes: ["read", "write"], channel: "http", requestId: "speech-share" },
    { workspace: "default", type: "transcription.transcript", id: transcript }, subject, "viewer");
  const viewing = await app.capability("transcription.transcript.get", { transcript }, visitor);
  assert.deepEqual([viewing.status, viewing.body.you], [200, { export: false, edit: false }]);
  assert.equal((await app.capability("transcription.transcript.export", args, visitor)).status, 403);
  const visitorProgram = await app.app("Subtitle viewer", visitor, "read");
  assert.equal((await mcpExport(visitorProgram.headers)).body.result.isError, true);
  const speechSearch = async (query: string, extra: object = {}, who = visitor) => {
    const result = await app.capability("knowledge.search", { query, ranking: "keyword", module: "transcription", ...extra }, who);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return (result.body as KnowledgeSearchPage).passages;
  };
  const indexedSegment = async (query: string, extra: object = {}) => {
    let hits: KnowledgeSearchPage["passages"] = [];
    await t.waitFor(async () => {
      hits = await speechSearch(query, extra);
      assert.equal(hits.length, 1);
      assert.ok(!hits[0].id.startsWith("source."));
    }, { timeout: 20_000 });
    return hits[0];
  };
  const spoken = await indexedSegment("meeting");
  assert.equal(spoken.resource.id, transcript);
  assert.equal(spoken.anchor.kind, "transcriptSegment");
  assert.equal(spoken.anchor.transcriptRevision, String(expectedRevision));
  assert.equal(spoken.anchor.segmentId, "mic-1:0");
  assert.deepEqual(await speechSearch("meeting", { person: "ada" }), [], "a microphone or unconfirmed model label does not identify the speaker");
  const place = { workspace: "default", type: "recording.recording", id: recording };
  assert.equal((await speechSearch("meeting", { place, from: spoken.updatedAt, to: spoken.updatedAt + 1 }))[0].id, spoken.id);
  assert.deepEqual(await speechSearch("meeting", { place: { ...place, id: "another-recording" } }), []);
  const originalSegment = answer.body.segments[0], base = { transcript, expectedRevision, segmentId: originalSegment.segmentId };
  const correct = (input: object) => app.capability("transcription.transcript.edit", { ...base, ...input }, ada);
  assert.equal((await app.capability("transcription.transcript.edit", { ...base, text: "Hidden" }, visitor)).status, 403);
  assert.equal((await correct({ confirmedUserId: "outside" })).status, 400);
  const written = await Promise.all(["A short greeting.", "A short briefing."].map(text => correct({ text, confirmedUserId: "visitor" })));
  assert.deepEqual(written.map(result => result.status).sort(), [200, 409], JSON.stringify(written));
  const winner = ["A short greeting.", "A short briefing."][written.findIndex(result => result.status === 200)];
  const first = (await app.capability("transcription.transcript.get", { transcript }, ada)).body;
  assert.deepEqual(first.segments, [{ ...originalSegment, text: winner, speaker: { ...originalSegment.speaker, confirmedUserId: "visitor" } }, overlapping, inaudible, plain]);
  assert.deepEqual([first.originalRevision, first.revision, first.edited.by], [expectedRevision, expectedRevision + 1, "ada"]);
  const confirmed = await indexedSegment(winner, { person: "visitor" });
  assert.equal(confirmed.revision, String(first.revision));
  assert.deepEqual(confirmed.people, ["visitor"]);
  assert.deepEqual(await speechSearch("meeting"), [], "older corrected words are excluded from discovery");
  const writer = await app.app("Transcript editor", ada, "read write");
  const editMcp = await app.mcp("tools/call", { name: toolName("transcription.transcript.edit"), arguments: { ...base, expectedRevision: first.revision, confirmedUserId: null } }, writer.headers);
  assert.equal(editMcp.body.result?.isError, undefined, JSON.stringify(editMcp.body));
  const last = (await app.capability("transcription.transcript.get", { transcript }, ada)).body;
  assert.deepEqual(last.segments, [{ ...originalSegment, text: winner }, overlapping, inaudible, plain]);
  assert.equal(last.revision, expectedRevision + 2);
  const historical = async (revision: number) => app.mcp("tools/call", { name: toolName("transcription.transcript.get"), arguments: { transcript, revision } }, program.headers);
  const original = JSON.parse((await historical(expectedRevision)).body.result.content[0].text);
  assert.deepEqual(original.segments, [originalSegment, overlapping, inaudible, plain]); assert.equal(original.edited, undefined);
  assert.deepEqual([original.revision, original.latestRevision, original.you.edit], [expectedRevision, last.revision, false]);
  const middle = JSON.parse((await historical(first.revision)).body.result.content[0].text);
  assert.deepEqual(middle.edited, first.edited); assert.deepEqual(middle.segments, first.segments);
  assert.equal((await historical(expectedRevision - 1)).body.result.isError, true);
  const lookup = (query: string, revision = expectedRevision, cursor?: string) =>
    app.capability("transcription.transcript.search", { transcript, revision, query, limit: 1, cursor }, ada);
  const hits = await lookup("a");
  assert.equal(hits.status, 200, JSON.stringify(hits.body));
  assert.deepEqual(hits.body.segments, [originalSegment]);
  assert.equal(typeof hits.body.nextCursor, "string");
  const moreInput = { transcript, revision: expectedRevision, query: "a", cursor: hits.body.nextCursor, limit: 1 };
  const more = await app.mcp("tools/call", { name: toolName("transcription.transcript.search"), arguments: moreInput }, program.headers);
  assert.deepEqual(JSON.parse(more.body.result.content[0].text), { revision: expectedRevision, segments: [overlapping] });
  assert.equal((await lookup("a", last.revision, hits.body.nextCursor)).status, 412);
  assert.equal((await lookup("meeting", expectedRevision, hits.body.nextCursor)).status, 412);
  assert.equal((await lookup(" ")).status, 400);
  assert.deepEqual((await lookup("meeting", last.revision)).body.segments, []);
  assert.deepEqual((await lookup("meeting")).body.segments, [originalSegment]);
  const named = await lookup(winner, first.revision);
  assert.deepEqual(named.body.segments[0], first.segments[0]);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; digest: string }[];
  assert.deepEqual(requests.filter(entry => entry.path === "/v1/audio/transcriptions").map(entry => entry.digest), [digest]);
  await app.capability("recording.recording.delete", { recording }, ada);
  assert.deepEqual(await speechSearch(winner), []);
  assert.equal((await app.capability("knowledge.passage.get", { id: spoken.id }, visitor)).status, 404);
  assert.equal((await historical(expectedRevision)).body.result.isError, true);
  assert.equal((await app.mcp("tools/call", { name: toolName("transcription.transcript.search"), arguments: moreInput }, program.headers)).body.result.isError, true);
  assert.notEqual((await lookup("a")).status, 200);
  assert.notEqual((await correct({ expectedRevision: last.revision, text: "Revoked edit" })).status, 200);
  assert.notEqual((await app.capability("transcription.transcript.export", args, ada)).status, 200);
  assert.notEqual((await app.capability("transcription.transcript.get", { transcript }, ada)).status, 200, "losing the source also removes the derivative read");
});
