import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { compose, installed } from "../../apps/api/src/server.ts";
import { AUTOMATION_REPOSITORY, type Connector } from "../../modules/automation/server/repository.ts";
import { ACCOUNTS_REPOSITORY } from "../../modules/identity/server/repository.ts";
import { ORGANIZATION_REPOSITORY } from "../../modules/organization/server/repository.ts";
import { CHAT_POSTS, type ChatPosts } from "../../platform/server-core/src/chat-posts.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { EVENTS } from "../../platform/server-core/src/events/bus.ts";
import { MENTION_TASKS, type MentionTaskStart } from "../../platform/server-core/src/mention-tasks.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { TASKS, type Tasks } from "../../platform/server-core/src/tasks/queue.ts";
import type { ChatTaskState } from "../../platform/core/src/mention-task.ts";
import { createHomeserver } from "./matrix-homeserver.mjs";

// Automation's dispatcher stands in for an outside app. The seeded queue task can be cancelled over HTTP.
const sessions: Record<string, string> = {};
const seeds = new Map<string, string>();
const mentions = new Map<string, MentionTaskStart>();
let posts: ChatPosts, tasks: Tasks;
const fixture: ServerModule = {
  manifest: {
    id: "mentionfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, provides: [MENTION_TASKS],
    requires: [ACCOUNTS_REPOSITORY, ORGANIZATION_REPOSITORY, AUTOMATION_REPOSITORY, TASKS, EVENTS],
  },
  async start(_host, services) {
    const now = Date.now();
    const accounts = services.get(ACCOUNTS_REPOSITORY);
    for (const [id, name] of [["ada", "Ada Lovelace"], ["grace", "Grace Hopper"]]) {
      await accounts.putUser({ id, name, email: id + "@example.test" }, now, true);
      await services.get(ORGANIZATION_REPOSITORY).putMember("default", id, "member", "active", "test", now);
      sessions[id] = randomUUID();
      await accounts.putSession(createHash("sha256").update(sessions[id]).digest("hex"), id, now, now + 3_600_000);
    }
    const poll: Connector = {
      id: "poll", workspace: "default", kind: "agent", name: "Poll", review: "allowed", enabled: true,
      address: "https://poll.example", signIn: { kind: "none" }, audience: { everyone: false, people: ["ada"], groups: [], places: ["chat"] },
      data: { kinds: [], private: false }, operations: [], card: { name: "Poll", description: "Create a poll in Chat", skills: [], iconUrl: "https://poll.example/icon.png", fetchedAt: now },
      version: 1, createdAt: now, changedAt: now, changedBy: "ada",
    };
    const { card, ...common } = poll;
    const repository = services.get(AUTOMATION_REPOSITORY);
    await repository.putConnector(poll);
    await repository.putConnector({ ...common, id: "notes", kind: "mcp", name: "Meeting notes", description: "Read meeting notes" });
    tasks = services.get(TASKS);
    tasks.defineQueue({ name: "mentions", concurrency: 1, timeoutMs: 10000, maxWaiting: 20, maxWaitingPerOrganization: 20, organizationShare: 1 });
    tasks.define({ kind: "mentionfixture.mention.run", queue: "mentions", description: "A seeded Chat task", async run() {} });
    services.provide(MENTION_TASKS, { async start(input) {
      const task = seeds.get(input.conversation);
      if (!task || mentions.has(task)) return;
      await posts.setState({ ...input, task, state: "waiting_for_input" });
      mentions.set(task, input);
    } });
    services.get(EVENTS).subscribe({ name: "mentionfixture.cancel", types: ["workspace.task.cancelled"], async handle(event) {
      const task = (event.data as { id: string }).id;
      const input = mentions.get(task);
      if (input) await posts.setState({ ...input, task, state: "cancelled" });
    } });
    return {};
  },
};
const receiver: ServerModule = {
  manifest: { id: "postfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [CHAT_POSTS] },
  start(_host, services) { posts = services.get(CHAT_POSTS); return {}; },
};

const key = randomUUID();
const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
const matrixPort = await matrix.listen(0);
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as AddressInfo).port;
await new Promise<void>((done) => probe.close(() => done()));
const origin = "http://127.0.0.1:" + port;
const config = readConfig({
  WORKSPACE_AUTH: "accounts", WORKSPACE_URL: origin, WORKSPACE_DATA: process.argv[2], WORKSPACE_TESTING: "1",
  WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_WEB_ROOT: "dist", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  WORKSPACE_MODULES: "files,drive,organization,authorization,chat,automation,models,copilot,mentionfixture,postfixture",
  WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + matrixPort, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
});
const server = await compose(config, [...installed, fixture, receiver]);
await server.app.listen({ port, host: "127.0.0.1" });
process.send!({ origin, sessions });
process.on("message", async (command: { conversation: string } | { task: string; state: ChatTaskState } | "stop") => {
  if (command === "stop") {
    await server.close();
    await matrix.close();
    process.disconnect();
    return;
  }
  if ("conversation" in command) {
    const queued = await tasks.enqueue("mentionfixture.mention.run", {}, {
      workspace: "default", actor: { kind: "person", id: "ada", name: "Ada Lovelace" }, scopes: ["read", "write"], channel: "page", requestId: randomUUID(),
    }, { runAfter: Date.now() + 3_600_000 });
    seeds.set(command.conversation, queued.id);
    process.send!({ task: queued.id });
  } else {
    const { task, state } = command;
    const target = mentions.get(task);
    if (!target) throw new Error("The mention did not start a task");
    await posts.setState({ ...target, task, state });
    if (state === "completed") await posts.post({ ...target, task, text: "<b>Poll results</b> https://poll.example/results" });
    process.send!({ state });
  }
});
