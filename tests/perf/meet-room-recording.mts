import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { configureMinutes } from "../../apps/api/src/minutes.testing.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { startModelStub } from "../support/model-stub.mjs";

// The same real room stays joined while the recorder captures RTP and the workspace processes its bytes.
// The model is a controlled HTTP service. Its response verifies delivery and citations, not recognition quality.
export async function recordingProfile(t, directory, mode) {
  const engine = process.env.MEET_DATABASE ?? "sqlite";
  assert.ok(engine === "sqlite" || engine === "postgres", "Select sqlite or postgres for the recording profile");
  const settings = { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,meet,recording,models,transcription,minutes",
    WORKSPACE_RECORDING_ALLOWED: "true", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "100" };
  let recorder, model;
  if (mode === "configured") {
    const { createRecorder } = await import("../../services/recorder/recorder.ts");
    const { serveRecorder } = await import("../../services/recorder/server.ts");
    const recorderSecret = randomBytes(32).toString("hex");
    const first = 52000 + 2 * Math.floor(Math.random() * 1000);
    recorder = createRecorder({ directory: join(directory, "recordings"), receiveIp: "127.0.0.1", ports: [first, first + 15],
      segmentSeconds: 600, ffmpeg: process.env.WORKSPACE_FFMPEG || "ffmpeg", ffprobe: process.env.WORKSPACE_FFPROBE || "ffprobe", capacity: { sessions: 1, tracks: 4 } });
    const service = serveRecorder({ recorder, secret: recorderSecret });
    const port = await service.listen(0, "127.0.0.1");
    t.after(() => service.close());
    Object.assign(settings, { WORKSPACE_RECORDING_URL: `http://127.0.0.1:${port}`, WORKSPACE_RECORDING_SECRET: recorderSecret });
    model = await startModelStub();
    t.after(() => model.close());
  }
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) Object.assign(settings, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() });
  return {
    settings, releaseDatabaseAfterServer() { if (pg) t.after(() => pg.stop()); },
    async begin(app, request, capability, call, meeting, download) {
      const ok = (id, data) => capability(0, id, data);
      if (mode === "absent") {
        const status = await ok("recording.call.get", { call });
        assert.equal(status.start.allowed, false);
        assert.match(status.start.reason, /recorder service/i);
        const attempt = await request(0, "recording.recording.start", { call });
        assert.equal(attempt.status, 503);
        assert.match(attempt.body.message, /recorder service/i);
        return async () => ({ engine, recorder: "absent", startStatus: attempt.status, reason: status.start.reason });
      }
      await app.database.accounts.addAdministrator("bench-0@example.com", Date.now());
      await app.database.accounts.claimAdministrator("bench-0@example.com", "bench-0");
      await configureMinutes((id, input) => request(0, id, input), model);
      const recording = (await ok("recording.recording.start", { call })).recording.id;
      const view = () => ok("recording.recording.get", { recording });
      const waits = { timeout: 60_000, intervals: [150, 300, 500] };
      await expect.poll(async () => (await view()).tracks.some(track => track.source === "microphone" && track.state === "receiving"), waits).toBe(true);
      for (let i = 1; i < 4; i++) assert.equal((await capability(i, "recording.call.get", { call })).recording.id, recording);
      return async () => {
        await ok("recording.recording.stop", { call });
        await expect.poll(async () => (await view()).drive?.file, waits).toBe(recording);
        const filed = await view();
        assert.equal(filed.state, "ready");
        assert.equal(filed.callId, call);
        assert.deepEqual(filed.origin, { type: "meet.meeting", id: meeting });
        assert.equal(filed.drive.owner, "bench-0");
        assert.equal(filed.tracks.length, 1);
        const [mic] = filed.tracks;
        assert.equal(mic.user.id, "bench-0");
        const [source] = (await ok("recording.recording.export", { recording, object: mic.object })).objects;
        assert.equal(source.mediaType, "audio/ogg");
        assert.ok(source.durationMs >= 4000);
        const response = await download(source.url);
        assert.equal(response.status, 200);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.toString("ascii", 0, 4), "OggS");
        assert.equal(createHash("sha256").update(bytes).digest("hex"), source.sha256);
        const { transcript } = await ok("transcription.transcript.create", { recording });
        const speech = () => ok("transcription.transcript.get", { transcript });
        await expect.poll(async () => (await speech()).state, waits).toBe("ready");
        const spoken = await speech();
        const [passage] = spoken.segments;
        assert.equal(spoken.recordingRef.id, recording);
        assert.equal(passage.sourceTrack, mic.id);
        assert.ok(passage.startMs >= 0 && passage.endMs > passage.startMs && passage.endMs <= filed.timeline.durationMs);
        const item = { kind: "topic", text: passage.text, segments: [passage.segmentId], due: null };
        const scripted = await fetch(`http://127.0.0.1:${model.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [item] }) }] }) });
        assert.ok(scripted.ok);
        const { summary } = await ok("minutes.summary.generate", { transcript, expectedRevision: spoken.revision });
        const notes = () => ok("minutes.summary.get", { summary });
        await expect.poll(async () => (await notes()).state, waits).toBe("ready");
        const [topic] = (await notes()).structuredResult;
        assert.equal(topic.text, passage.text);
        assert.deepEqual(topic.evidence, [{ segmentId: passage.segmentId, transcriptRevision: spoken.revision, startMs: passage.startMs, endMs: passage.endMs }]);
        assert.ok([403, 404].includes((await request(1, "minutes.summary.get", { summary })).status));
        const calls = await (await fetch(`http://127.0.0.1:${model.port}/stub/requests`)).json();
        const uploads = calls.filter(row => row.path === "/v1/audio/transcriptions");
        assert.equal(uploads.length, 1);
        assert.ok(uploads[0].keyed && filed.objects.some(object => object.sha256 === uploads[0].digest));
        assert.equal(calls.filter(row => row.path === "/v1/chat/completions" && row.keyed).length, 1);
        // The output and its derivatives become inaccessible after deletion, including a previously issued export URL.
        assert.deepEqual(await ok("recording.recording.delete", { recording }), { deleted: true });
        assert.equal((await download(source.url)).status, 404);
        for (const [id, input] of [["transcription.transcript.get", { transcript }], ["minutes.summary.get", { summary }]]) {
          assert.ok([403, 404].includes((await request(0, id, input)).status));
        }
        const node = await recorder.handle("node.describe", {});
        assert.equal(node.sessions, 0);
        assert.equal(node.tracks, 0);
        return { engine, recorder: node.engine.version, microphoneMs: source.durationMs, microphoneBytes: bytes.length,
          transcriptPassages: spoken.segments.length, citedItems: 1, verifiedSpeechUploads: uploads.length, liveRecorderSessionsAfterFiling: node.sessions,
          deletedExportStatus: 404, model: "controlled HTTP speech and chat" };
      };
    },
  };
}
