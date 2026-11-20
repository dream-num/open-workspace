import { join } from "node:path";
import swagger from "@fastify/swagger";
import fastify from "fastify";
import { API, routes, type ServerStatus, type Session } from "@open-workspace/core/api";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { admin } from "@open-workspace/admin-server";
import { databaseKinds, openWorkspaceDatabase, type DatabaseKind } from "@open-workspace/database/open";
import { files } from "@open-workspace/drive-server";
import { FILES_REPOSITORY } from "@open-workspace/drive-server/repository";
import { identity as accounts } from "@open-workspace/identity-server";
import { ACCOUNTS_REPOSITORY } from "@open-workspace/identity-server/repository";
import { covers } from "@open-workspace/office-server/covers";
import { exchange } from "@open-workspace/office-server/exchange";
import { COLLABORATION_STORAGE } from "@open-workspace/office-server/storage";
import { office } from "@open-workspace/office-server/tools";
import { serveCapabilities } from "@open-workspace/protocol-http";
import { serveTools } from "@open-workspace/protocol-mcp";
import { createRegistry, type Capability } from "@open-workspace/server-core/capabilities";
import type { Config } from "@open-workspace/server-core/config";
import { DeploymentError, loadDeployment, readDeploymentFile } from "@open-workspace/server-core/config/loader";
import { platformSettings } from "@open-workspace/server-core/config/platform";
import { CONFIG_REPOSITORY } from "@open-workspace/server-core/config/repository";
import { sealedSecrets, secretKey } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION, createConfiguration } from "@open-workspace/server-core/config/service";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { IDENTITY, localIdentity, type Identity } from "@open-workspace/server-core/identity";
import { createContext, SettingError, type ServerModule } from "@open-workspace/server-core/module";

/*
 * The workspace server, put together. This is the one place that names the server's modules and binds what is
 * not a module's to offer: the stores the database layer answers, and who is asking when there are no
 * accounts. To add a part to the server, write a module (platform/server-core/src/module.ts says what one is)
 * and add it to `installed`; its manifest says what it needs, and the host starts it in order (host.ts).
 *
 * What the deployment loads is its choice: WORKSPACE_MODULES lists the modules, and `none` leaves the host
 * alone, with who is asking, the catalog of capabilities and the server's status (AT-25).
 */

/** The modules this server has. Accounts are loaded by WORKSPACE_AUTH, not by this list. */
export const installed: ServerModule[] = [exchange, covers, files, office, admin];

export interface WorkspaceServer {
  app: ReturnType<typeof fastify>;
  /** Lines to print once the server listens. */
  notes(): Promise<string[]>;
  close(): Promise<void>;
}

export async function compose(config: Config, available: ServerModule[] = installed): Promise<WorkspaceServer> {
  if (!databaseKinds.includes(config.database as DatabaseKind)) {
    throw new SettingError(`WORKSPACE_DATABASE=${config.database} is not a database this server has. Choose "sqlite", the default, or "postgres".`);
  }
  if (config.database === "postgres" && !config.databaseUrl) {
    throw new SettingError("WORKSPACE_DATABASE=postgres needs WORKSPACE_DATABASE_URL, the address of its database, such as postgres://workspace:…@db.example.com:5432/workspace.");
  }
  const unknown = (config.modules ?? []).filter((id) => !available.some((module) => module.manifest.id === id));
  if (unknown.length) {
    throw new SettingError(`WORKSPACE_MODULES names ${unknown.join(", ")}, which this server does not have. It has ${available.map((module) => module.manifest.id).join(", ")}, or none.`);
  }
  const loaded = config.modules ? available.filter((module) => config.modules!.includes(module.manifest.id)) : [...available];

  // The workspace's data. A module that stores something is handed the database's answer to its repository
  // interface, so the module itself holds no SQL and another database is another set of answers.
  const database = await openWorkspaceDatabase(config.database as DatabaseKind, { directory: config.data, url: config.databaseUrl })
    .catch((error: unknown) => {
      // The address may hold a password, so the reason is the driver's and the address is not repeated.
      throw new SettingError(`The ${config.database === "postgres" ? "PostgreSQL database WORKSPACE_DATABASE_URL names" : "SQLite database in WORKSPACE_DATA"} could not be opened: ${error instanceof Error ? error.message : String(error)}`);
    });
  // The settings of the platform and of every module the server has, loaded or not, so that a variable meant for
  // a module that is not loaded is not reported as unknown. A value that does not fit stops the server.
  const all = [...available, accounts];
  const wrong = all.flatMap(({ manifest }) => (manifest.configuration ?? []).filter((definition) => !definition.key.startsWith(`${manifest.id}.`))
    .map((definition) => `${manifest.id} declares ${definition.key}, which does not start with its id.`));
  if (wrong.length) throw new SettingError(wrong.join(" "));
  const definitions = [...platformSettings, ...all.flatMap(({ manifest }) => manifest.configuration ?? [])];
  let configuration;
  try {
    configuration = createConfiguration({
      definitions, deployment: loadDeployment(definitions, config.variables, readDeploymentFile(config.configFile)), repository: database.config,
      secrets: sealedSecrets(database.config, () => secretKey(config.secretKey, join(config.data, "secret.key"))),
    });
  } catch (error) {
    await database.close();
    throw new SettingError(error instanceof DeploymentError || error instanceof Error ? error.message : String(error));
  }
  const bindings = new Bindings()
    .bind(FILES_REPOSITORY, database.files)
    .bind(ACCOUNTS_REPOSITORY, database.accounts)
    .bind(CONFIG_REPOSITORY, database.config)
    .bind(CONFIGURATION, configuration);
  // The Univer Server SDK's storage, in the same database, for the modules that use it.
  const uses = (module: ServerModule) => [...module.manifest.requires ?? [], ...module.manifest.optional ?? []].some((token) => token.key === COLLABORATION_STORAGE.key);
  if (loaded.some(uses)) bindings.bind(COLLABORATION_STORAGE, await database.collaboration());
  // A workspace of one's own has one person and nothing to sign in to. Any other setting brings accounts, which
  // provide who is asking.
  if (config.auth === "local") bindings.bind(IDENTITY, localIdentity());
  else loaded.push(accounts);

  const app = fastify();
  // Collects the schema of every route declared from here on into one description of the interface.
  await app.register(swagger, { openapi: { info: { title: "Open Workspace server", version: "0.1.0" } } });
  let identity: Identity | undefined;
  const context = createContext(config, app, () => identity!);
  // The catalog of capabilities. In the tests every output is checked against its schema as well.
  const registry = createRegistry({ checkOutputs: config.testing });

  const host = await startModules(loaded, bindings, context, [IDENTITY]).catch(async (error: unknown) => {
    await database.close();
    throw error;
  });
  identity = host.find(IDENTITY)!;

  async function status() {
    const report: ServerStatus = { ok: true, modules: {} };
    for (const { module, running } of host.started) {
      if (running.status) (report.modules as Record<string, unknown>)[module.manifest.id] = await running.status();
    }
    return report;
  }

  // The host's own capabilities: what the server can do, and which modules it has.
  const hostQuery: CapabilityDefinition = {
    id: "", version: 1, module: "workspace", kind: "query", effect: "none", idempotent: true,
    channels: ["http", "mcp"], execution: "inline", requires: { scopes: ["read"] }, description: "", input: { type: "object" }, output: {},
  };
  const own: Capability[] = [{
    definition: {
      ...hostQuery, id: "workspace.status.get",
      description: "Reports which parts of this workspace server are running and what each can do right now, such as whether Office files can be converted and whether pages can be drawn.",
      output: { type: "object", properties: { ok: { type: "boolean" }, modules: { type: "object" } }, required: ["ok", "modules"] },
    },
    run: () => status(),
  }, {
    definition: {
      ...hostQuery, id: "workspace.module.list",
      description: "Lists the modules this server has: each with its version, whether this deployment loaded it, and the services it needs and provides.",
      output: {
        type: "array",
        items: {
          type: "object", required: ["id", "version", "state", "requires", "provides"],
          properties: {
            id: { type: "string" }, version: { type: "string" },
            state: { type: "string", enum: ["running", "not_loaded"], description: "not_loaded: this deployment left it out (WORKSPACE_MODULES)." },
            requires: { type: "array", items: { type: "string" } }, provides: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    run: () => [...available, ...(config.auth === "local" ? [] : [accounts])].map(({ manifest }) => ({
      id: manifest.id, version: manifest.version,
      state: host.started.some(({ module }) => module.manifest.id === manifest.id) ? "running" : "not_loaded",
      requires: (manifest.requires ?? []).map((entry) => entry.key), provides: (manifest.provides ?? []).map((entry) => entry.key),
    })),
  }];
  try {
    registry.register(own);
    // A capability that breaks the catalog's rules stops the server here, with the reasons.
    for (const { running } of host.started) registry.register(running.capabilities ?? []);
  } catch (error) {
    await host.close();
    await database.close();
    throw error;
  }

  // The page asks this before it offers what needs the server.
  app.get(routes.status, { schema: { summary: "What the server can do right now", tags: ["server"] } }, async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send(await status()));
  // Who the caller is, and how people sign in when they have to.
  app.get(routes.session, { schema: { summary: "Who is asking, and how people sign in", tags: ["server"] } }, async (request, reply) => {
    const session: Session = { principal: await identity!.identify(request.raw) ?? null, methods: identity!.methods() };
    return reply.header("Cache-Control", "no-store").send(session);
  });
  app.get(`${API}/openapi.json`, { schema: { hide: true } }, () => app.swagger());
  // The capabilities over HTTP and to MCP clients.
  serveCapabilities(context, registry);
  serveTools(context, registry);

  return {
    app,
    notes: async () => [...configuration.unknownVariables(), ...(await Promise.all(host.started.map(({ running }) => running.notes?.() ?? []))).flat()],
    async close() {
      await app.close();
      await host.close();
      await database.close();
    },
  };
}
