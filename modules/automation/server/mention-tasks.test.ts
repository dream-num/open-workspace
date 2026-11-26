import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { MentionTaskView } from "@open-workspace/core/mention-task";
import type { AgentRunStartRequest } from "@open-workspace/server-core/agent-runs";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryAutomation } from "./memory.ts";
import { mentionReach, startMentionDispatch } from "./mention-dispatch.ts";
import { mentionChanged, startMentionTasks } from "./mention-tasks.ts";
import { mentionViews } from "./mention-view.ts";
import { mentionableConnectors } from "./mentionable.ts";
import type { Connector } from "./repository.ts";

test("mention details and answers follow the reader and the current source", async () => {
  const repository = memoryAutomation();
  const registry = createRegistry();
  const person: ExecutionContext = { workspace: "org", actor: { id: "ada", name: "Ada", kind: "person" },
    channel: "mcp", requestId: "request", scopes: ["read", "write"] };
  const app = { ...person, delegation: { client: "app", grant: "grant", name: "App" } };
  const record = { id: "task", author: "ada", workspace: "org", conversation: "room", thread: "root", message: "root", connector: "outside",
    files: [], reach: mentionReach("org", "root", []), state: "waiting_for_input" as const, waitReason: "grant" as const,
    grantUrl: "/#/authorize", sequence: 0, createdAt: 0, grantExpiresAt: 100 };
  await repository.addMentionTask(record);
  let removed = false;
  registry.register([{ definition: { id: "chat.message.get", module: "chat", version: 1, kind: "query", execution: "inline", effect: "none",
    openWorld: false, idempotent: true, channels: ["mcp"], requires: { scopes: ["read"] }, description: "Read the source message.",
    input: { type: "object" }, output: { type: "object" } }, run: () => ({ files: [], removed }) }]);
  registry.register(mentionViews(repository, registry, undefined, async () => assert.fail("The app must not submit an answer"), () => undefined));
  const read = async (caller: ExecutionContext) => await registry.execute(mentionTaskCapabilities.get, { id: record.id }, caller) as MentionTaskView;
  assert.equal((await read(person)).grantUrl, record.grantUrl);
  const privateView = await read(app);
  assert.equal(privateView.grantUrl, undefined);
  assert.equal(privateView.authorization_details, undefined);
  assert.equal(privateView.canCancel, false);

  await repository.updateMentionTask({ ...record, sequence: 1, waitReason: "input", remoteId: "remote", question: "Which tab?" }, record.sequence);
  assert.equal((await read(app)).question, "Which tab?");
  await assert.rejects(registry.execute(mentionTaskCapabilities.answer, { id: record.id, answer: "Summary" }, app), { code: "forbidden" });
  removed = true;
  assert.deepEqual(await read(person), { id: "task", conversation: "room", thread: "root", state: "waiting_for_input" });
  await assert.rejects(registry.execute(mentionTaskCapabilities.answer, { id: record.id, answer: "Summary" }, person), { code: "forbidden" });
});

test("a mentioned tool receives the requesting member's admitted operations and posts its answer once", async () => {
  const repository = memoryAutomation();
  const registry = createRegistry();
  const tasks = createTasks({ repository: memoryTasks() });
  tasks.defineQueue({ name: "automation", concurrency: 1, timeoutMs: 30_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("automation", [mentionChanged]);
  const tool: Connector = { workspace: "org", id: "lookup", kind: "mcp", name: "Lookup", address: "https://lookup.example.org",
    audience: { everyone: true, people: [], groups: [], places: ["chat"] }, operations: [
      { name: "find", reads: true, input: { type: "object" }, state: "allowed", seenAt: 1 },
      { name: "remove", reads: false, input: { type: "object" }, state: "off", seenAt: 1 },
    ], data: { kinds: ["*"], private: false }, signIn: { kind: "none" }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "owner" };
  await repository.putConnector(tool);
  const mentionable = mentionableConnectors(repository, undefined, async () => true, async () => true);
  const dispatch = startMentionDispatch({ repository, registry, mentionable, now: Date.now, origin: () => "https://workspace.example.org",
    credentials: () => undefined, timeoutMs: async () => 30_000 });
  const requester = "ada", prompt = "@Lookup find the report";
  registry.register([{ definition: { id: "chat.message.get", kind: "query", module: "chat", version: 1, channels: ["automation"], requires: { scopes: ["read"] },
    execution: "inline", effect: "none", idempotent: true, description: "Read the message as its author.", input: { type: "object" }, output: { type: "object" } },
    run: () => ({ id: "message", text: prompt, sender: { kind: "person", id: requester }, files: [] }) }]);
  const requests: AgentRunStartRequest[] = [], posted: string[] = [];
  const answer = "a".repeat(4095) + "\u{1f4c4}" + " report";
  const provider = startMentionTasks({ repository, registry, mentionable, tasks, events, dispatch, now: Date.now,
    credentials: undefined, grantDays: async () => 7,
    posts: () => ({ async post(input) { posted.push(input.text); return input.id!; }, async setState() { return "state"; } }),
    runs: () => ({ async start(request, context, report) {
      assert.equal(context.actor.id, requester);
      assert.equal(context.delegation, undefined);
      requests.push(request);
      await report({ state: "running" });
      await report({ state: "completed", answer });
    }, async answer() { assert.fail("This read does not ask for approval."); } }),
  });
  const input = { workspace: "org", conversation: "room", thread: "message", message: "message", connector: tool.id, requester };
  await provider.start(input);
  await repository.putConnector({ ...tool, operations: tool.operations.map(operation => ({ ...operation, state: "allowed" })) }, tool.version);
  await tasks.tick();
  await tasks.idle();
  await provider.start(input);
  const record = await repository.mentionTaskFor("org", input.message, tool.id);
  assert.equal(record?.state, "completed");
  assert.deepEqual(requests, [{ task: record.id, prompt, connector: tool.id, operations: ["find"] }]);
  assert.deepEqual(posted, ["a".repeat(4095), "\u{1f4c4} report"]);
});
