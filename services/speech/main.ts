import { once } from "node:events";
import { installedWhisper, whisper } from "./recognizer.ts";
import { serveSpeech } from "./server.ts";

const env = process.env;
if (!env.WORKSPACE_SPEECH_MODEL_DIRECTORY) throw new Error("Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed model.");
const port = Number(env.PORT ?? 3050);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
const variant = await installedWhisper(env.WORKSPACE_SPEECH_MODEL_DIRECTORY);
const recognize = await whisper(env.WORKSPACE_SPEECH_MODEL_DIRECTORY, env.WORKSPACE_FFMPEG || "ffmpeg", variant);
if (process.argv.includes("--check-model")) process.exit(0);
const server = serveSpeech(env.WORKSPACE_SPEECH_SECRET ?? "", recognize, "sherpa-whisper-" + variant);
server.listen(port, env.HOST ?? "127.0.0.1");
await once(server, "listening");
console.log("The private speech service is listening on port " + port + ".");
if (process.send) {
  process.once("disconnect", () => process.exit(0));
  process.send("ready");
}
