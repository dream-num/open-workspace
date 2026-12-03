import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { configureMinutes } from "../../apps/api/src/minutes.testing.ts";
import { configureSpeech } from "../../apps/api/src/transcription.testing.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { startModelStub } from "../support/model-stub.mjs";

// The same real room stays joined while the recorder captures RTP and the workspace processes its bytes.
// The model is a controlled HTTP service. Its response verifies delivery and citations, not recognition quality.
export async function recordingProfile(t, mode, people) {
  const engine = process.env.MEET_DATABASE ?? "sqlite";
  assert.ok(engine === "sqlite" || engine === "postgres", "Select sqlite or postgres for the recording profile");
  const settings = { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,rtc,meet,recording,models,transcription,minutes",
    WORKSPACE_RECORDING_ALLOWED: "true", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "100" };
  let recorder, model, native;
  let speechReceived = false;
  const speechReply = Promise.withResolvers<void>();
  if (mode === "configured") {
    const { createRecorder } = await import("../../services/recorder/recorder.ts");
    const { serveRecorder } = await import("../../services/recorder/server.ts");
    const recorderSecret = randomBytes(32).toString("hex");
    // Chrome already has UDP sockets when capture starts. Use a range below the Linux ephemeral ports.
    const first = 22000 + 2 * Math.floor(Math.random() * 1000);
    const directory = await mkdtemp(join(tmpdir(), "meet-recorder-"));
    recorder = createRecorder({ directory, receiveIp: "127.0.0.1", ports: [first, first + 15],
      segmentSeconds: 600, ffmpeg: process.env.WORKSPACE_FFMPEG || "ffmpeg", ffprobe: process.env.WORKSPACE_FFPROBE || "ffprobe", capacity: { sessions: 1, tracks: 4 } });
    const service = serveRecorder({ recorder, secret: recorderSecret });
    const port = await service.listen(0, "127.0.0.1");
    t.after(async () => {
      try { await service.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    });
    Object.assign(settings, { WORKSPACE_RECORDING_URL: `http://127.0.0.1:${port}`, WORKSPACE_RECORDING_SECRET: recorderSecret });
    model = await startModelStub({ onTranscription: async () => { speechReceived = true; await speechReply.promise; } });
    t.after(async () => { speechReply.resolve(); await model.close(); });
    if (process.env.MEET_SPEECH_MODEL_DIRECTORY) native = await (await import("./meet-room-speech.mts")).nativeSpeech(t, process.env.MEET_SPEECH_MODEL_DIRECTORY);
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
      if (native) await configureSpeech((id, input) => request(0, id, input), native.connection);
      const waits = { timeout: 60_000, intervals: [150, 300, 500] };
      const view = recording => ok("recording.recording.get", { recording });
      async function start() {
        const id = (await ok("recording.recording.start", { call })).recording.id;
        await expect.poll(async () => {
          const mic = (await view(id)).tracks.find(track => track.source === "microphone");
          if (mic?.state === "failed") throw new Error(mic.reason);
          return mic?.state;
        }, waits).toBe("receiving");
        return id;
      }
      const recording = await start();
      for (let i = 1; i < people; i++) assert.equal((await capability(i, "recording.call.get", { call })).recording.id, recording);
      return async measureWhileProcessing => {
        await ok("recording.recording.stop", { call });
        await expect.poll(async () => (await view(recording)).drive?.file, waits).toBe(recording);
        const filed = await view(recording);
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
        const next = await start();
        assert.notEqual(next, recording);
        const { transcript } = await ok("transcription.transcript.create", { recording });
        let overlap;
        try {
          if (native) await native.started;
          else await expect.poll(() => speechReceived, waits).toBe(true);
          assert.equal((await view(next)).state, "recording");
          overlap = await measureWhileProcessing(native ? 150 : 1000);
          assert.equal((await view(next)).state, "recording");
        } finally { speechReply.resolve(); }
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
        const controlled = calls.filter(row => row.path === "/v1/audio/transcriptions");
        if (native) assert.equal(controlled.length, 0);
        assert.ok(controlled.every(row => row.keyed));
        const uploads = native?.uploads ?? controlled.map(row => row.digest);
        assert.equal(uploads.length, 1);
        assert.ok(filed.objects.some(object => object.sha256 === uploads[0]));
        const recognition = native?.evidence(overlap, spoken.segments.map(segment => segment.text).join(" "));
        assert.equal(calls.filter(row => row.path === "/v1/chat/completions" && row.keyed).length, 1);
        await ok("recording.recording.stop", { call });
        await expect.poll(async () => (await view(next)).drive?.file, waits).toBe(next);
        const second = await view(next);
        assert.equal(second.state, "ready");
        const joined = second.objects.find(object => object.name === second.tracks[0].object);
        assert.ok(joined.durationMs >= overlap.ms, "the second microphone capture covers the measured overlap");
        assert.deepEqual(await ok("recording.recording.delete", { recording: next }), { deleted: true });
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
          overlap: { ms: overlap.ms, listeners: overlap.listeners }, ...(recognition && { recognition }), nextMicrophoneMs: joined.durationMs,
          transcriptPassages: spoken.segments.length, citedItems: 1, verifiedSpeechUploads: uploads.length, liveRecorderSessionsAfterFiling: node.sessions,
          deletedExportStatus: 404, model: native ? "local CPU speech and controlled HTTP chat" : "controlled HTTP speech and chat" };
      };
    },
  };
}
