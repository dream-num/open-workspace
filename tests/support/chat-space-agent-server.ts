import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { knowledgeStandIn, spaceAgentFixture } from "../../apps/api/src/chat-space-agent.testing.ts";
import { standInModels } from "../../modules/chat/server/space-agent.testing.ts";
import { compose, installed } from "../../apps/api/src/server.ts";
import { CHAT_REPOSITORY } from "../../modules/chat/server/repository.ts";
import { ACCOUNTS_REPOSITORY } from "../../modules/identity/server/repository.ts";
import { ORGANIZATION_REPOSITORY } from "../../modules/organization/server/repository.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { createHomeserver } from "./matrix-homeserver.mjs";

/*
 * The server tests/chat-space-agent.spec.ts runs against (CA1): the workspace with Chat on the Matrix stand-in, its
 * people signed in, Ada's and Grace's Workspace Agents, and the module made for the tests that provides the keeper of
 * appointments and the agent's run as the chat module's stand-ins (apps/api/src/chat-space-agent.testing.ts). The
 * stand-in agent answers a mention in its thread. The spec asks it, by messages, for what only the server can do.
 */

const sessions: Record<string, string> = {};
let chat!: ReturnType<typeof seeded>;
let reminderRelease: (() => void) | undefined;
const people = [["ada", "Ada Lovelace", "member"], ["grace", "Grace Hopper", "member"], ["bob", "Bob Kahn", "member"], ["gus", "Gus Guest", "guest"], ["owner", "Olive Owner", "owner"]] as const;
function seeded(services: Parameters<ServerModule["start"]>[1]) {
  return { chat: services.get(CHAT_REPOSITORY), organization: services.get(ORGANIZATION_REPOSITORY) };
}
const seed: ServerModule = {
  manifest: { id: "spaceagentseed", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY, CHAT_REPOSITORY] },
  async start(_host, services) {
    const now = Date.now();
    const accounts = services.get(ACCOUNTS_REPOSITORY);
    for (const [id, name, role] of people) {
      const email = id + "@example.test";
      await accounts.putUser({ id, name, email }, now, true);
      await services.get(ORGANIZATION_REPOSITORY).putMember("default", id, role, "active", "test", now);
      sessions[id] = randomUUID();
      // Thirty days: the digests' spec moves the clock on by days.
      await accounts.putSession(createHash("sha256").update(sessions[id]).digest("hex"), id, now, now + 30 * 86_400_000);
    }
    for (const [person, name] of [["ada", "Mochi"], ["grace", "Pico"]] as const) {
      await accounts.putAgentAccount({ workspace: "default", id: "agent-" + person, person, name, createdAt: now, updatedAt: now });
    }
    chat = seeded(services);
    return {};
  },
};

// With "answers" the stand-in run gives the public answer through Chat from a stand-in of Knowledge's answers (CA2), and
// the refund policy and board minutes are named by the spec; else it posts a fixed reply in the thread (CA1).
const files = { refund: "", board: "" };
const mode = process.argv[3];
const answering = mode === "answers" || mode === "management";
const summariesMode = mode === "summaries";
const todosMode = mode === "todos";
const meetings = mode === "meetings";
const asyncMode = mode === "async";
// With "summaries", "todos", "meetings" or "async", the models module is a stand-in (CA5, CA4, CA6, CA7).
const models = summariesMode || todosMode || meetings || asyncMode ? standInModels() : undefined;
// With summaries or meetings, Office keeps documents, and people's agents may change files in Drive as Copilot's rules let them.
const fixture = spaceAgentFixture({
  ...(answering ? { answers: knowledgeStandIn(() => files) } : {}),
  ...(models ? { models: models.port, ...(summariesMode || meetings ? { agentsChangeFiles: true } : {}) } : {}),
  ...(todosMode || asyncMode ? { useAnswer: true } : {}),
});
if (!answering && !todosMode && !asyncMode) fixture.state.answers = (wake) => `The refund window is 30 days (asked by ${wake.author}).`;

// The clock runs on from where the spec moves it, so that a digest's 09:00 falls due without waiting (CA5).
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

const key = randomUUID();
const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
const matrixPort = await matrix.listen(0);
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as AddressInfo).port;
await new Promise<void>((done) => probe.close(() => done()));
const origin = "http://127.0.0.1:" + port;
const postgres = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres(process.env.WORKSPACE_TEST_DATABASE_URL ?? process.env.WORKSPACE_DATABASE_URL) : undefined;
const config = readConfig({
  WORKSPACE_AUTH: "accounts", WORKSPACE_URL: origin, WORKSPACE_DATA: process.argv[2], WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: postgres ? "postgres" : "sqlite",
  WORKSPACE_DATABASE_URL: await postgres?.database(), WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_WEB_ROOT: "dist",
  WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  WORKSPACE_MODULES: `files,drive,organization,authorization,admin,chat,notifications,spaceagentfixture,spaceagentseed${summariesMode || meetings ? ",exchange,office,features" : ""}${todosMode ? ",todos,calendar" : ""}${meetings ? ",localization,calendar,rtc,meet" : ""}${asyncMode ? ",localization,calendar" : ""}`,
  WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + matrixPort, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
});
const server = await compose(config, [...installed, fixture.module, seed]);
await server.app.listen({ port, host: "127.0.0.1" });
process.send!({ origin, sessions });

process.on("message", async (command: "stop" | "holdReminder" | "releaseReminder" | { encrypt: string } | { leave: string } | { files: { refund: string; board: string } } | { use: string; off?: string } | { until: number } | { allow: string; conversation: string } | { backdate: { conversation: string; user: string; days: number } }) => {
  try {
    if (command === "stop") {
      reminderRelease?.();
      await server.close();
      await postgres?.stop();
      await matrix.close();
      process.disconnect();
    } else if (command === "holdReminder") {
      // Expose the real interval between posting a public message and recording its task metadata.
      const recorded = Promise.withResolvers<void>();
      const put = chat.chat.putTodoReminder.bind(chat.chat);
      chat.chat.putTodoReminder = async (entry) => {
        if (entry.message) await recorded.promise;
        return put(entry);
      };
      reminderRelease = () => { chat.chat.putTodoReminder = put; recorded.resolve(); };
      process.send!({ ok: true });
    } else if (command === "releaseReminder") {
      reminderRelease?.();
      reminderRelease = undefined;
      process.send!({ ok: true });
    } else if ("backdate" in command) {
      const { conversation, user, days } = command.backdate;
      const member = await chat.chat.member("default", conversation, user);
      if (member) await chat.chat.putMember({ ...member, addedAt: Date.now() - days * 86_400_000 });
      process.send!({ ok: true });
    } else if ("allow" in command) {
      // A manager sets an act of the space's agent to be done, as AX1's My agents will let its appointer (AGH-227).
      const delegation = (await fixture.delegations().inForce("default", { type: "chat.conversation", id: command.conversation }))[0]!;
      const appointer = { workspace: "default", role: "member" as const, actor: { id: delegation.appointedBy, name: delegation.appointedBy, kind: "person" as const }, scopes: ["read", "write"], channel: "http" as const, requestId: "allow" };
      await fixture.delegations().update(appointer, delegation.id, delegation.revision,
        { free: [...delegation.free, command.allow], ask: delegation.ask.filter((each) => each !== command.allow) });
      process.send!({ ok: true });
    } else if ("until" in command) {
      // Moves the clock to just past a time, as if it had come.
      offset += Math.max(0, command.until + 1_000 - Date.now());
      process.send!({ ok: true });
    } else if ("use" in command) {
      // A use of the models module turned off, or on again, as an administrator would.
      if (command.off) models!.state.available[command.use] = { state: "not_enabled", reason: command.off };
      else delete models!.state.available[command.use];
      process.send!({ ok: true });
    } else if ("files" in command) {
      Object.assign(files, command.files);
      process.send!({ ok: true });
    } else if ("encrypt" in command) {
      // Encrypted conversations are not made by Chat yet (its README, "Later"): the store is told, as the server tests do.
      const stored = await chat.chat.conversation("default", command.encrypt);
      await chat.chat.putConversation({ ...stored!, encrypted: true });
      process.send!({ ok: true });
    } else if ("leave" in command) {
      // Someone leaves the organization, as its owner removes them.
      const reply = await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/organization.member.remove",
        headers: { host: new URL(origin).host, cookie: "ow_session=" + sessions.owner, origin }, payload: { userId: command.leave } });
      process.send!(reply.statusCode === 200 ? { ok: true } : { error: reply.body });
    }
  } catch (error) { process.send!({ error: error instanceof Error ? error.message : "Fixture command failed" }); }
});
