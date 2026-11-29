import { createHash, randomUUID } from "node:crypto";
import { planCreate } from "@open-workspace/core/files";
import { localBlobStores } from "@open-workspace/connector-storage";
import type { WorkspaceDatabase } from "@open-workspace/database/open";
import { turnOnWithDefaults } from "./testing.ts";

// 120 ms of silence encoded with FFmpeg's Ogg/Opus muxer, the recorder's output format.
const silence = Buffer.from("T2dnUwACAAAAAAAAAADoUpjmAAAAADbUWz8BE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAOhSmOYBAAAArdm46gE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgXAAAAAAAA6FKY5gIAAADNDswsBwMDAwMDAwP4//74//74//74//74//74//74//4=", "base64");
export async function finishedRecording(db: WorkspaceDatabase, data: string, owner: string, workspace: string, microphone = { audio: silence, durationMs: 120 }) {
  const { audio, durationMs } = microphone;
  const id = randomUUID(), key = randomUUID(), now = Date.now();
  const writer = await localBlobStores(data).area("recording").begin(key);
  await writer.write([audio], { final: true });
  const digest = createHash("sha256").update(audio).digest("hex");
  await writer.commit({ size: audio.length, sha256: digest });
  const folder = randomUUID();
  await db.files.put(workspace, owner, planCreate([], { id: folder, kind: "folder", name: "Meet Recordings", parentId: null }, now));
  await db.files.put(workspace, owner, planCreate(await db.files.list(workspace, owner), { id, kind: "recording", name: "Weekly briefing", parentId: folder }, now));
  await db.recordings.add({ workspace, id, call: randomUUID(), origin: { type: "meet.meeting", id: randomUUID() }, mode: "audio", state: "ready",
    startedBy: { id: owner, name: "Organizer" }, operationId: randomUUID(), requestedAt: now, startedAt: now, endedAt: now + 1000 + durationMs, durationMs: 1000 + durationMs,
    revision: 3, updatedAt: now, marks: [], gaps: [], drive: { file: id, folder, owner, scheduled: false, shared: [], at: now },
    tracks: [{ id: "mic-1", sourceTrack: "rtp-1", source: "microphone", kind: "audio", participant: "p1", endpoint: "room-mic",
      user: { id: owner, name: "Organizer" }, mediaEpoch: 1, state: "ended", exitOperation: "capture", offsetMs: 900, object: "microphone.ogg",
      segments: [{ index: 0, startMs: 1000, endMs: 1000 + durationMs, state: "valid" }], gaps: [] }],
    objects: [{ track: "mic-1", name: "microphone.ogg", key, mediaType: "audio/ogg", size: audio.length, durationMs, sha256: digest }] });
  return { id, digest };
}

export async function configureSpeech(call: Parameters<typeof turnOnWithDefaults>[0], endpoint: { url: string; key: string; model?: string; private?: boolean }) {
  const made = await call("models.connection.create", { preset: "openai-compatible", name: "Speech fixture", address: endpoint.url, key: endpoint.key, private: endpoint.private ?? false });
  if (made.status !== 200) throw new Error(made.body.message);
  const checked = await call("models.connection.test", { id: made.body.id });
  if (!checked.body.ok) throw new Error("The test speech endpoint must be reachable.");
  const chosen = await call("models.default.set", { kind: "transcription", model: { connection: made.body.id, model: endpoint.model ?? "whisper-1" } });
  if (chosen.status !== 200) throw new Error(chosen.body.message);
  const enabled = await turnOnWithDefaults(call, ["transcription.meetings"]);
  if (!enabled.length) throw new Error("The administrator could not enable meeting transcription.");
  return made.body.id as string;
}
