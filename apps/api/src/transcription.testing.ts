import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { planCreate } from "@open-workspace/core/files";
import { localBlobStores } from "@open-workspace/connector-storage";
import type { WorkspaceDatabase } from "@open-workspace/database/open";
import { turnOnWithDefaults } from "./testing.ts";

// 120 ms of silence encoded with FFmpeg's Ogg/Opus muxer, the recorder's output format.
const silence = readFileSync(new URL("../../../tests/support/silent-microphone.ogg", import.meta.url));
export interface SpeechFixturePart { audio: Buffer; durationMs: number; startMs: number }
export async function finishedRecording(db: WorkspaceDatabase, data: string, owner: string, workspace: string, microphone = { audio: silence, durationMs: 120 }, parts?: SpeechFixturePart[]) {
  const { audio, durationMs } = microphone;
  const id = randomUUID(), now = Date.now();
  const store = localBlobStores(data).area("recording");
  async function keep(name: string, bytes: Buffer, durationMs: number) {
    const key = randomUUID();
    const writer = await store.begin(key);
    await writer.write([bytes], { final: true });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writer.commit({ size: bytes.length, sha256 });
    return { track: "mic-1", name, key, mediaType: "audio/ogg", size: bytes.length, durationMs, sha256 };
  }
  const output = await keep("microphone.ogg", audio, durationMs);
  const objects = [output];
  const segments = [];
  for (const [index, part] of (parts ?? []).entries()) {
    const object = await keep("microphone." + index + ".ogg", part.audio, part.durationMs);
    objects.push(object);
    segments.push({ index, startMs: part.startMs, endMs: part.startMs + part.durationMs, state: "valid" as const, object: object.name });
  }
  const meetingDuration = segments.length ? segments.at(-1)!.endMs : 1000 + durationMs;
  const folder = randomUUID();
  await db.files.put(workspace, owner, planCreate([], { id: folder, kind: "folder", name: "Meet Recordings", parentId: null }, now));
  await db.files.put(workspace, owner, planCreate(await db.files.list(workspace, owner), { id, kind: "recording", name: "Weekly briefing", parentId: folder }, now));
  await db.recordings.add({ workspace, id, call: randomUUID(), origin: { type: "meet.meeting", id: randomUUID() }, mode: "audio", state: "ready",
    startedBy: { id: owner, name: "Organizer" }, operationId: randomUUID(), requestedAt: now, startedAt: now, endedAt: now + meetingDuration, durationMs: meetingDuration,
    revision: 3, updatedAt: now, marks: [], gaps: [], drive: { file: id, folder, owner, scheduled: false, shared: [], at: now },
    tracks: [{ id: "mic-1", sourceTrack: "rtp-1", source: "microphone", kind: "audio", participant: "p1", endpoint: "room-mic",
      user: { id: owner, name: "Organizer" }, mediaEpoch: 1, state: "ended", exitOperation: "capture", offsetMs: 900, object: "microphone.ogg",
      segments: segments.length ? segments : [{ index: 0, startMs: 1000, endMs: 1000 + durationMs, state: "valid" }], gaps: [] }],
    objects });
  return { id, digest: output.sha256 };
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
