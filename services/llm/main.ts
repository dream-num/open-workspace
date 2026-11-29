import { once } from "node:events";
import { localModels } from "./runtime.ts";
import { serveModels } from "./server.ts";

const directory = process.env.WORKSPACE_LLM_DIRECTORY?.trim();
const key = process.env.WORKSPACE_LLM_SECRET ?? "";
if (!directory) throw new Error("Set the private model directory.");
if (process.argv.includes("--check-models")) {
  const models = await localModels(directory);
  await models.close();
} else {
  if (Buffer.byteLength(key) < 32) throw new Error("Set a service secret of at least 32 bytes.");
  await start(directory, key);
}

async function start(directory: string, key: string) {
  const port = Number(process.env.PORT ?? 3060);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid model service port.");
  const models = await localModels(directory);
  const server = serveModels(key, models);
  server.listen(port, process.env.HOST ?? "127.0.0.1");
  await once(server, "listening");
  console.log("Private model service is ready.");
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await models.close();
    if (process.connected) process.disconnect();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (process.send) {
    process.once("disconnect", stop);
    process.send("ready");
  }
}
