import { createServer } from "node:http";
import express from "express";
import { routes, type ServerStatus } from "../shared/api.ts";
import { readConfig } from "./core/config.ts";
import { createContext, type RunningModule, type ServerModule } from "./core/module.ts";
import { covers } from "./modules/covers/index.ts";
import { exchange } from "./modules/exchange.ts";

/*
 * The local server of the workspace. It is put together from modules, and this file only starts them, answers
 * what the server can do, and listens. To add a part to the server, write a module (server/core/module.ts says
 * what one is), add it to this list, and give its status a line in shared/api.ts.
 */
const modules: ServerModule[] = [exchange, covers];

const config = readConfig();
const app = express();
const http = createServer(app);
const context = createContext(config, app, http);
const running: { name: string; module: RunningModule }[] = [];
for (const module of modules) running.push({ name: module.name, module: await module.start(context) });

// The page asks this before it offers what needs the server.
app.get(routes.status, async (request, response) => {
  const status: ServerStatus = { ok: true, user: context.identify(request), modules: {} };
  for (const { name, module } of running) {
    if (module.status) (status.modules as Record<string, unknown>)[name] = await module.status();
  }
  response.setHeader("Cache-Control", "no-store");
  response.json(status);
});

// Without this a busy port ends in a stack trace. The usual cause is a second start while one is running.
http.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE"
    ? `Workspace server did not start: ${config.host}:${config.port} is in use. If a workspace server is already running (pnpm dev starts one), nothing more is needed; otherwise free the port or set PORT.`
    : `Workspace server did not start: ${error.message}`);
  process.exit(1);
});
http.listen(config.port, config.host, async () => {
  console.info(`Workspace server is running at http://${config.host}:${config.port}; data in ${config.data}`);
  // `pnpm dev` waits for this before it starts the page.
  process.send?.("ready");
  for (const { module } of running) for (const note of await module.notes?.() ?? []) console.info(note);
});

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    http.close();
    for (const { module } of running.reverse()) await module.close?.();
    process.exit(0);
  });
}
