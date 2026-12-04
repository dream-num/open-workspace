import { once } from "node:events";
import { catalog, fetchCatalogModels } from "./catalog.ts";
import { localModels } from "./runtime.ts";
import { serveModels } from "./server.ts";

const args = process.argv.slice(2);
if (args.includes("--catalog")) {
  console.log(JSON.stringify({ object: "list", data: catalog }, null, 2));
} else if (args.includes("--fetch")) {
  const dirFlag = args.indexOf("--directory");
  const directory = (dirFlag >= 0 ? args[dirFlag + 1] : undefined)?.trim() || process.env.WORKSPACE_LLM_DIRECTORY?.trim();
  if (!directory) throw new Error("Set the private model directory with --directory or WORKSPACE_LLM_DIRECTORY.");
  const ids: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--fetch") continue;
    if (arg === "--directory") { index++; continue; }
    if (arg.startsWith("--")) throw new Error("Unknown option: " + arg);
    ids.push(arg);
  }
  const provenance = await fetchCatalogModels(directory, ids.length ? { ids } : {});
  console.log(JSON.stringify(provenance, null, 2));
} else {
  const directory = process.env.WORKSPACE_LLM_DIRECTORY?.trim();
  const key = process.env.WORKSPACE_LLM_SECRET ?? "";
  if (!directory) throw new Error("Set the private model directory.");
  if (args.includes("--check-models")) {
    const models = await localModels(directory);
    await models.close();
  } else {
    if (Buffer.byteLength(key) < 32) throw new Error("Set a service secret of at least 32 bytes.");
    await start(directory, key);
  }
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
