import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { compose, installed } from "../../apps/api/src/server.ts";
import { ACCOUNTS_REPOSITORY } from "../../modules/identity/server/repository.ts";
import { ORGANIZATION_REPOSITORY } from "../../modules/organization/server/repository.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { createHomeserver } from "./matrix-homeserver.mjs";
import { turnOnWithDefaults } from "./features.ts";
import { STUB_KEY, startModelStub } from "./model-stub.mjs";

/*
 * Self-contained ephemeral server for tests/place-memory.spec.ts (AX3): serves the built `dist/` bundle alongside
 * real Chat (on the Matrix stand-in), Meet, Models (on model-stub), Knowledge, and Copilot with Ada (owner/manager)
 * and Grace (member) signed in.
 */

const sessions: Record<string, string> = {};
const people = [["ada", "Ada Lovelace", "owner"], ["grace", "Grace Hopper", "member"]] as const;

const seed: ServerModule = {
  manifest: { id: "placememoryseed", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY] },
  async start(_host, services) {
    const now = Date.now();
    const accounts = services.get(ACCOUNTS_REPOSITORY);
    await accounts.addAdministrator("ada@example.test", now);
    for (const [id, name, role] of people) {
      await accounts.putUser({ id, name, email: `${id}@example.test` }, now, true);
      await services.get(ORGANIZATION_REPOSITORY).putMember("default", id, role, "active", "test", now);
      sessions[id] = randomUUID();
      await accounts.putSession(createHash("sha256").update(sessions[id]).digest("hex"), id, now, now + 3_600_000);
    }
    await accounts.claimAdministrator("ada@example.test", "ada");
    return {};
  },
};

const key = randomUUID();
const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
const matrixPort = await matrix.listen(0);
const modelStub = await startModelStub();

const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as AddressInfo).port;
await new Promise<void>((done) => probe.close(() => done()));
const origin = `http://127.0.0.1:${port}`;

const config = readConfig({
  WORKSPACE_AUTH: "accounts",
  WORKSPACE_URL: origin,
  WORKSPACE_DATA: process.argv[2],
  WORKSPACE_TESTING: "1",
  WORKSPACE_WORKER: "embedded",
  WORKSPACE_WORKER_INTERVAL: "50",
  WORKSPACE_WEB_ROOT: "dist",
  WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  WORKSPACE_MODULES: "files,drive,organization,authorization,admin,models,knowledge,rtc,meet,chat,notifications,copilot,placememoryseed",
  WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${matrixPort}`,
  WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
});
const server = await compose(config, [...installed, seed]);
await server.app.listen({ port, host: "127.0.0.1" });

// Configure the model stub and enable Copilot + Knowledge answers so "Agent for this space" is ready.
const adaHeaders = { host: new URL(origin).host, cookie: `ow_session=${sessions.ada}`, origin };
const cap = async (id: string, payload: object) => {
  const res = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, headers: adaHeaders, payload });
  if (res.statusCode !== 200) throw new Error(`${id} failed (${res.statusCode}): ${res.body}`);
  return JSON.parse(res.body);
};
const conn = await cap("models.connection.create", { preset: "openai", name: "Stand-in", address: modelStub.url, key: STUB_KEY });
await cap("models.connection.test", { id: conn.id });
await cap("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
await turnOnWithDefaults((id, input) => cap(id, input), ["copilot.assistant", "knowledge.answers"]);

process.send!({ origin, sessions });

process.on("message", async (command: "stop") => {
  if (command === "stop") {
    await server.close();
    await modelStub.close();
    await matrix.close();
    process.disconnect();
  }
});
