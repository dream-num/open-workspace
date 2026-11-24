// A browser loads the lazy, production-built VoiceInput through the workspace server. All accounts and audio are synthetic.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "vite";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { compose } from "../../apps/api/src/server.ts";
import { startSpeechStub } from "./speech-stub.mjs";

const directory = await mkdtemp(join(tmpdir(), "workspace-voice-browser-"));
const assets = join(directory, "web");
await build({ configFile: false, logLevel: "error", esbuild: { jsx: "automatic" }, build: {
  outDir: assets, target: "es2022", rollupOptions: { input: resolve("tests/support/voice-composer.html") },
} });
const database = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres() : undefined;
const server = await compose(readConfig({
  WORKSPACE_DATA: directory, WORKSPACE_DATABASE: database ? "postgres" : "sqlite", WORKSPACE_DATABASE_URL: await database?.database(),
  WORKSPACE_WEB_ROOT: assets, WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,models,modelsfixture", WORKSPACE_WORKER_INTERVAL: "50",
  // tests/voice-device.spec.ts runs a deployment that lists the vendor's service among its engines.
  ...(process.env.VOICE_FIXTURE_ENGINES ? { WORKSPACE_MODELS_VOICE_ENGINES: process.env.VOICE_FIXTURE_ENGINES } : {}),
}));
const origin = await server.app.listen({ port: 0, host: "127.0.0.1" });
const speech = await startSpeechStub();
const microphones = new Set();
// How many sockets were opened for audio, for a test that says none was (tests/voice-device.spec.ts).
const heard = { sockets: 0 };
server.app.server.on("upgrade", (request, socket) => {
  if (request.url !== "/workspace-api/models/voice") return;
  heard.sockets++;
  microphones.add(socket);
  socket.once("close", () => microphones.delete(socket));
});
process.send({ origin, speech: speech.url });
process.on("message", async message => {
  if (message === "disconnect") { for (const socket of microphones) socket.destroy(); return; }
  if (message === "heard") { process.send({ heard: { ...heard } }); heard.sockets = 0; return; }
  if (message !== "stop") return;
  await server.close();
  await speech.close();
  await database?.stop();
  await rm(directory, { recursive: true, force: true });
  process.disconnect();
});
