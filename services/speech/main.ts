import { once } from "node:events";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { hasDiarization, runSpeakerModel, speakerTurns, superviseSpeakerModel } from "./diarization.ts";
import { installedWhisper, whisper } from "./recognizer.ts";
import { localVoice, voiceWorker } from "./synthesis.ts";
import { serveSpeech } from "./server.ts";

if (!isMainThread) {
  parentPort!.postMessage(runSpeakerModel(workerData.directory, workerData.samples));
} else if (process.argv[2] === "--voice") {
  await voiceWorker(process.argv[3]);
} else if (process.argv[2] === "--speaker-turns") {
  await superviseSpeakerModel(new URL(import.meta.url), process.argv[3]);
} else {
  await start();
}

async function start() {
  const env = process.env;
  if (!env.WORKSPACE_SPEECH_MODEL_DIRECTORY) throw new Error("Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed model.");
  if (!process.argv.includes("--check-model") && Buffer.byteLength(env.WORKSPACE_SPEECH_SECRET ?? "") < 32) {
    throw new Error("Set a speech service secret of at least 32 bytes.");
  }
  const port = Number(env.PORT ?? 3050);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  const variant = await installedWhisper(env.WORKSPACE_SPEECH_MODEL_DIRECTORY);
  const directory = env.WORKSPACE_SPEECH_MODEL_DIRECTORY;
  const speakers = await hasDiarization(directory);
  const entry = speakers ? new URL(import.meta.url) : undefined;
  const recognize = await whisper(directory, env.WORKSPACE_FFMPEG || "ffmpeg", variant, entry);
  const shutdown = new AbortController();
  const synthesize = env.WORKSPACE_SPEECH_TTS_DIRECTORY
    ? await localVoice(new URL(import.meta.url), env.WORKSPACE_SPEECH_TTS_DIRECTORY, shutdown.signal) : undefined;
  if (process.argv.includes("--check-model")) {
    shutdown.abort();
    if (entry) await speakerTurns(entry, directory, new Float32Array(0), AbortSignal.timeout(60_000));
    return;
  }
  const server = serveSpeech(env.WORKSPACE_SPEECH_SECRET ?? "", (file, signal, hint) =>
    recognize(file, AbortSignal.any([signal, shutdown.signal]), hint), "sherpa-whisper-" + variant, synthesize);
  function stop() {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    server.close();
    server.closeAllConnections();
    if (process.connected) process.disconnect();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("disconnect", stop);
  server.listen(port, env.HOST ?? "127.0.0.1");
  await once(server, "listening");
  console.log("The private speech service is listening on port " + port + ".");
  process.send?.("ready");
}
