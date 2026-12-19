import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { planCreate } from "@open-workspace/core/files";
import { localBlobStores } from "@open-workspace/connector-storage";
import type { BlobStores } from "@open-workspace/server-core/storage";
import type { StoredObject } from "@open-workspace/recording-server/repository";
import type { WorkspaceDatabase } from "@open-workspace/database/open";
import { PAGE, turnOnWithDefaults } from "./testing.ts";

// 120 ms of silence encoded with FFmpeg's Ogg/Opus muxer, the recorder's output format.
const silence = readFileSync(new URL("../../../tests/support/silent-microphone.ogg", import.meta.url));
export interface SpeechFixturePart { audio: Buffer; durationMs: number; startMs: number }
export async function finishedRecording(db: WorkspaceDatabase, storage: string | BlobStores, owner: string, workspace: string, microphone: { audio: Buffer; durationMs: number; occurrence?: { meeting: string; call: string } } = { audio: silence, durationMs: 120 }, parts?: SpeechFixturePart[], windows?: SpeechFixturePart[]) {
  const { audio, durationMs } = microphone;
  const id = randomUUID(), now = Date.now();
  const store = (typeof storage === "string" ? localBlobStores(storage) : storage).area("recording");
  async function keep(name: string, bytes: Buffer, durationMs: number) {
    const key = randomUUID();
    const writer = await store.begin(key);
    await writer.write([bytes], { final: true });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writer.commit({ size: bytes.length, sha256 });
    return { track: "mic-1", name, key, mediaType: "audio/ogg", size: bytes.length, durationMs, sha256 };
  }
  const output = await keep("microphone.ogg", audio, durationMs);
  const objects: StoredObject[] = [output];
  const segments = [];
  for (const [index, part] of (parts ?? []).entries()) {
    const object = await keep("microphone." + index + ".ogg", part.audio, part.durationMs);
    objects.push(object);
    segments.push({ index, startMs: part.startMs, endMs: part.startMs + part.durationMs, state: "valid" as const, object: object.name });
  }
  for (const [index, part] of (windows ?? []).entries()) {
    const stored = await keep("window." + index + ".flac", part.audio, part.durationMs);
    const sourceDurationMs = windows!.at(-1)!.startMs + windows!.at(-1)!.durationMs;
    objects.push({ ...stored, mediaType: "audio/flac", speech: { index, count: windows!.length, original: output.sha256, startMs: part.startMs, sourceDurationMs } });
  }
  const meetingDuration = segments.length ? segments.at(-1)!.endMs : 1000 + durationMs;
  const folder = randomUUID();
  await db.files.put(workspace, owner, planCreate([], { id: folder, kind: "folder", name: "Meet Recordings", parentId: null }, now));
  await db.files.put(workspace, owner, planCreate(await db.files.list(workspace, owner), { id, kind: "recording", name: "Weekly briefing", parentId: folder }, now));
  await db.recordings.add({ workspace, id, call: microphone.occurrence?.call ?? randomUUID(), origin: { type: "meet.meeting", id: microphone.occurrence?.meeting ?? randomUUID() }, mode: "audio", state: "ready",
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

export async function transcriptionWorker(t: TestContext, data: string, settings: Record<string, string>) {
  const child = fork(fileURLToPath(new URL("./main.ts", import.meta.url)), [], {
    execArgv: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, ...settings, WORKSPACE_DATA: data, WORKSPACE_AUTH: "oidc", WORKSPACE_URL: PAGE,
      WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_WORKER: "only" },
  });
  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32" && child.connected) child.disconnect();
      else child.kill("SIGTERM");
    }
    const limit = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(limit); }
  };
  t.after(stop);
  // Give a cold API process the same startup budget as the worker-role tests. Queue deadlines start after ready.
  const [status] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(90_000) }), exited]);
  assert.equal(status, "ready");
  return stop;
}
