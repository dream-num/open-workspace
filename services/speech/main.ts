import { once } from "node:events";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { hasDiarization, runSpeakerModel, speakerTurns, superviseSpeakerModel } from "./diarization.ts";
import { installedModel, model, senseVoice, senseVoiceModel, whisper } from "./recognizer.ts";
import { serveSpeech } from "./server.ts";

if (!isMainThread) {
  parentPort!.postMessage(runSpeakerModel(workerData.directory, workerData.samples));
} else if (process.argv[2] === "--speaker-turns") {
  await superviseSpeakerModel(new URL(import.meta.url), process.argv[3]);
} else {
  await start();
}

async function start() {
  const env = process.env;
  if (!env.WORKSPACE_SPEECH_MODEL_DIRECTORY) throw new Error("Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed model.");
  const port = Number(env.PORT ?? 3050);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  const directory = env.WORKSPACE_SPEECH_MODEL_DIRECTORY;
  const speakers = await hasDiarization(directory);
  const entry = speakers ? new URL(import.meta.url) : undefined;
  const name = await installedModel(directory);
  const ffmpeg = env.WORKSPACE_FFMPEG || "ffmpeg";
  const recognize = name === senseVoiceModel ? await senseVoice(directory, ffmpeg, entry)
    : await whisper(directory, ffmpeg, name === model ? "tiny.en" : "tiny", entry);
  if (process.argv.includes("--check-model")) {
    if (entry) await speakerTurns(entry, directory, new Float32Array(0), AbortSignal.timeout(60_000));
    return;
  }
  const shutdown = new AbortController();
  const server = serveSpeech(env.WORKSPACE_SPEECH_SECRET ?? "", (file, signal, hint) =>
    recognize(file, AbortSignal.any([signal, shutdown.signal]), hint), name);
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
