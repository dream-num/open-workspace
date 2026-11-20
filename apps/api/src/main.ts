import swagger from "@fastify/swagger";
import fastify from "fastify";
import { API, routes, type ServerStatus, type Session } from "../../../platform/core/src/api.ts";
import { readConfig } from "../../../platform/server-core/src/config.ts";
import { localIdentity } from "../../../platform/server-core/src/identity.ts";
import { serveTools } from "../../../protocols/mcp/src/mcp.ts";
import { createContext, SettingError, type RunningModule, type ServerModule, type Tool } from "../../../platform/server-core/src/module.ts";
import { accountsMigrations, sqliteAccounts } from "../../../platform/database/src/sqlite/accounts.ts";
import { openDatabase } from "../../../platform/database/src/sqlite/database.ts";
import { filesMigrations, sqliteFiles } from "../../../platform/database/src/sqlite/files.ts";
import { covers } from "../../../modules/office/server/covers/index.ts";
import { exchange } from "../../../modules/office/server/exchange.ts";
import { documentsOf } from "../../../modules/drive/server/documents.ts";
import { files } from "../../../modules/drive/server/index.ts";
import { accounts } from "../../../modules/identity/server/index.ts";
import { office } from "../../../modules/office/server/tools/index.ts";

/*
 * The local server of the workspace. It is put together from modules, and this file only starts them, answers
 * who is asking and what the server can do, and listens. To add a part to the server, write a module
 * (platform/server-core/src/module.ts says what one is), add it to this list, and give its status a line in platform/core/src/api.ts.
 * The module's routes serve the page and its tools serve MCP clients; both are told who is asking.
 */
const config = (() => {
  try {
    return readConfig();
  } catch (error) {
    console.error(`Workspace server did not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
})();
if (config.database !== "sqlite") {
  console.error(`Workspace server did not start: WORKSPACE_DATABASE=${config.database} is not available. Only "sqlite" is built; PostgreSQL is planned.`);
  process.exit(1);
}
// The workspace's own data. A module that stores something is handed the database's answer to its repository
// interface, so the module itself holds no SQL and another database is another set of answers.
const database = openDatabase(config.data, [...filesMigrations, ...accountsMigrations]);
const fileStore = sqliteFiles(database);
// The office module works on the files through the port the files module answers, not through the database.
const modules: ServerModule[] = [exchange, covers, files(fileStore), office(documentsOf(fileStore))];

// A workspace of one's own has one person and nothing to sign in to. Any other setting brings accounts, and
// settings that do not add up to a way of signing in stop the server here, with the reason on one line.
const identity = (() => {
  if (config.auth === "local") return localIdentity();
  try {
    const signIn = accounts(config, sqliteAccounts(database));
    modules.push(signIn.module);
    return signIn.identity;
  } catch (error) {
    console.error(`Workspace server did not start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
})();

const app = fastify();
// Collects the schema of every route declared from here on into one description of the interface.
await app.register(swagger, { openapi: { info: { title: "Open Workspace server", version: "0.1.0" } } });
const context = createContext(config, app, identity);
const running: { name: string; module: RunningModule }[] = [];
for (const module of modules) {
  try {
    running.push({ name: module.name, module: await module.start(context) });
  } catch (error) {
    if (!(error instanceof SettingError)) throw error;
    console.error(`Workspace server did not start: ${error.message}`);
    process.exit(1);
  }
}

async function status() {
  const report: ServerStatus = { ok: true, modules: {} };
  for (const { name, module } of running) {
    if (module.status) (report.modules as Record<string, unknown>)[name] = await module.status();
  }
  return report;
}

// The page asks this before it offers what needs the server.
app.get(routes.status, { schema: { summary: "What the server can do right now", tags: ["server"] } }, async (_request, reply) =>
  reply.header("Cache-Control", "no-store").send(await status()));
// Who the caller is, and how people sign in when they have to.
app.get(routes.session, { schema: { summary: "Who is asking, and how people sign in", tags: ["server"] } }, async (request, reply) => {
  const session: Session = { principal: await identity.identify(request.raw) ?? null, methods: identity.methods() };
  return reply.header("Cache-Control", "no-store").send(session);
});
app.get(`${API}/openapi.json`, { schema: { hide: true } }, () => app.swagger());

// The server's own tool tells a program what it can ask for; the rest are the modules'.
const about: Tool = {
  name: "workspace_status",
  description: "Reports which parts of this workspace server are running and what each can do right now, such as whether Office files can be converted and whether pages can be drawn.",
  input: { type: "object" },
  scope: "read",
  call: async () => ({ text: JSON.stringify(await status()) }),
};
serveTools(context, () => [about, ...running.flatMap(({ module }) => module.tools ?? [])]);

try {
  await app.listen({ port: config.port, host: config.host });
} catch (error) {
  // Without this a busy port ends in a stack trace. The usual cause is a second start while one is running.
  console.error((error as NodeJS.ErrnoException).code === "EADDRINUSE"
    ? `Workspace server did not start: ${config.host}:${config.port} is in use. If a workspace server is already running (pnpm dev starts one), nothing more is needed; otherwise free the port or set PORT.`
    : `Workspace server did not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
console.info(`Workspace server is running at http://${config.host}:${config.port}; data in ${config.data}`);
// `pnpm dev` waits for this before it starts the page.
process.send?.("ready");
for (const { module } of running) for (const note of await module.notes?.() ?? []) console.info(note);

let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    await app.close();
    for (const { module } of running.reverse()) await module.close?.();
    database.close();
    process.exit(0);
  });
}
