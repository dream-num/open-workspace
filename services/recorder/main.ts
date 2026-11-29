import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORDER_RPC } from "@open-workspace/core/recorder-service";
import { createRecorder } from "./recorder.ts";
import { serveRecorder } from "./server.ts";

/*
 * Starts the recorder from its own start-up configuration (services/recorder/README.md). The secret is the one the
 * workspace has as `recording.recorderSecret`; it is read here and never printed.
 */

const env = process.env;
const fail = (message: string): never => { console.error(message); process.exit(1); };
const secret = env.WORKSPACE_RECORDING_SECRET?.trim() ?? "";
if (Buffer.byteLength(secret) < RECORDER_RPC.secretBytes) fail(`Set WORKSPACE_RECORDING_SECRET to the secret the workspace has, of at least ${RECORDER_RPC.secretBytes} bytes.`);
const whole = (name: string, fallback: number, least = 1) => {
  const text = env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= least ? value : fail(`${name} is a whole number, ${least} or more.`);
};
function ports(): [number, number] {
  const found = /^(\d{1,5})-(\d{1,5})$/.exec(env.WORKSPACE_RECORDING_PORTS?.trim() || "52000-52999");
  const first = Number(found?.[1]), last = Number(found?.[2]);
  if (!found || first < 1024 || last > 65535 || last - first < 1) return fail("WORKSPACE_RECORDING_PORTS is a range such as 52000-52999.");
  return [first, last];
}

const log = (line: string) => console.error(line);
const recorder = createRecorder({
  directory: env.WORKSPACE_RECORDING_DIRECTORY?.trim() || join(tmpdir(), "open-workspace-recorder"),
  receiveIp: env.WORKSPACE_RECORDING_RECEIVE_IP?.trim() || "127.0.0.1",
  ports: ports(), segmentSeconds: whole("WORKSPACE_RECORDING_SEGMENT_SECONDS", 600),
  ffmpeg: env.WORKSPACE_FFMPEG?.trim() || "ffmpeg", ffprobe: env.WORKSPACE_FFPROBE?.trim() || "ffprobe",
  capacity: { sessions: whole("WORKSPACE_RECORDING_SESSIONS", 16), tracks: whole("WORKSPACE_RECORDING_TRACKS", 256) }, log,
});
const app = serveRecorder({ recorder, secret, log });
const port = await app.listen(whole("PORT", 3040, 0), env.HOST ?? "127.0.0.1");
console.log(`The recorder listens on port ${port}.`);
const stop = () => { void app.close().then(() => process.exit(0)); };
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, stop);
// A recorder launched by the one-machine installation must also stop if its parent disappears.
if (process.send) {
  process.once("disconnect", stop);
  process.send("ready");
}
