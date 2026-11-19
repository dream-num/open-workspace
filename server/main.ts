import { createServer } from "node:http";
import express from "express";
import { routes, type ServerStatus, type Session } from "../shared/api.ts";
import { readConfig } from "./core/config.ts";
import { createIdentity } from "./core/identity.ts";
import { serveTools } from "./core/mcp.ts";
import { createContext, type RunningModule, type ServerModule, type Tool } from "./core/module.ts";
import { covers } from "./modules/covers/index.ts";
import { exchange } from "./modules/exchange.ts";

/*
 * The local server of the workspace. It is put together from modules, and this file only starts them, answers
 * who is asking and what the server can do, and listens. To add a part to the server, write a module
 * (server/core/module.ts says what one is), add it to this list, and give its status a line in shared/api.ts.
 * The module's routes serve the page and its tools serve MCP clients; both are told who is asking.
 */
const modules: ServerModule[] = [exchange, covers];

const config = readConfig();
const app = express();
const http = createServer(app);
// A way of signing in that is not built yet stops the server here, with the reason on one line.
const identity = (() => {
  try { return createIdentity(config); } catch (error) {
    console.error(`Workspace server did not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
})();
const context = createContext(config, app, http, identity);
const running: { name: string; module: RunningModule }[] = [];
for (const module of modules) running.push({ name: module.name, module: await module.start(context) });

async function status() {
  const report: ServerStatus = { ok: true, modules: {} };
  for (const { name, module } of running) {
    if (module.status) (report.modules as Record<string, unknown>)[name] = await module.status();
  }
  return report;
}

// The page asks this before it offers what needs the server.
app.get(routes.status, async (_request, response) => {
  response.setHeader("Cache-Control", "no-store");
  response.json(await status());
});
// Who the caller is, and how people sign in when they have to.
app.get(routes.session, (request, response) => {
  const session: Session = { principal: identity.identify(request) ?? null, methods: identity.methods() };
  response.setHeader("Cache-Control", "no-store");
  response.json(session);
});

// The server's own tool tells a program what it can ask for; the rest are the modules'.
const about: Tool = {
  name: "workspace_status",
  description: "Reports which parts of this workspace server are running and what each can do right now, such as whether Office files can be converted and whether pages can be drawn.",
  input: { type: "object" },
  scope: "read",
  call: async () => ({ text: JSON.stringify(await status()) }),
};
serveTools(context, () => [about, ...running.flatMap(({ module }) => module.tools ?? [])]);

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
