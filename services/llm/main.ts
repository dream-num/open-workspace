import { once } from "node:events";
import { catalog, fetchCatalogModels } from "./catalog.ts";
import { localModels } from "./runtime.ts";
import { serveModels } from "./server.ts";

const args = process.argv.slice(2);
const metal = args.includes("--metal");
if (args.includes("--catalog")) {
  console.log(JSON.stringify({ object: "list", data: catalog }, null, 2));
} else if (args.includes("--fetch")) {
  let directoryArg: string | undefined;
  const ids: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--fetch") continue;
    if (arg === "--directory" || arg.startsWith("--directory=")) {
      if (directoryArg !== undefined) throw new Error("Duplicate --directory option.");
      const raw = arg === "--directory" ? args[++index] : arg.slice("--directory=".length);
      if (!raw || raw.startsWith("-")) throw new Error("Option --directory requires a directory path.");
      if (raw.includes("\0") || !raw.trim()) throw new Error("Invalid --directory path.");
      directoryArg = raw.trim();
      continue;
    }
    if (arg.startsWith("-")) throw new Error("Unknown option: " + arg);
    ids.push(arg);
  }
  const directory = directoryArg ?? process.env.WORKSPACE_LLM_DIRECTORY?.trim();
  if (!directory || directory.includes("\0")) throw new Error("Set the private model directory with --directory or WORKSPACE_LLM_DIRECTORY.");
  const provenance = await fetchCatalogModels(directory, ids.length ? { ids } : {});
  console.log(JSON.stringify(provenance, null, 2));
} else {
  const directory = process.env.WORKSPACE_LLM_DIRECTORY?.trim();
  const key = process.env.WORKSPACE_LLM_SECRET ?? "";
  if (!directory) throw new Error("Set the private model directory.");
  if (args.includes("--check-models")) {
    const models = await localModels(directory, metal);
    await models.close();
  } else {
    if (Buffer.byteLength(key) < 32) throw new Error("Set a service secret of at least 32 bytes.");
    await start(directory, key);
  }
}

async function start(directory: string, key: string) {
  const port = Number(process.env.PORT ?? 3060);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid model service port.");
  const models = await localModels(directory, metal);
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
