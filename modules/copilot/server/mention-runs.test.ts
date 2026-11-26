import assert from "node:assert/strict";
import { test } from "node:test";
import type { AvailabilityState, CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import { defaultAgentPolicy } from "@open-workspace/server-core/agents";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { AgentProvider, AgentRun } from "./agent.ts";
import { createContexts } from "./context.ts";
import { memoryCopilot } from "./memory.ts";
import { createMentionRuns } from "./mention-runs.ts";
import { createPolicy, policySettings } from "./policy.ts";
import { createProfiles, profileSettings } from "./profile.ts";
import { createRuns } from "./runs.ts";
import { createAgents } from "./workspace-agent.ts";

const author: ExecutionContext = {
  workspace: "test", role: "member", actor: { kind: "person", id: "ada", name: "Ada" },
  scopes: ["read", "write"], channel: "automation", requestId: "source",
};
const request = { task: "task-001", prompt: "Write the report", connector: "sales", operations: ["write", "unused"] };
const own = { task: "task-002", prompt: "List my tools", tools: "own" } as const;

function setup(availability: AvailabilityState = "ready", approvalsInProcess = true) {
  const config = memoryConfig();
  const configuration = createConfiguration({ definitions: [...policySettings, ...profileSettings], repository: config,
    secrets: sealedSecrets(config, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const repository = memoryCopilot();
  const profiles = createProfiles(configuration);
  const agents = createAgents({ repository, configuration, policy: createPolicy(configuration, () => undefined) });
  const source = { readable: true, withdrawBeforeWrite: false };
  const model: { availability: AvailabilityState; held?: Promise<void> } = { availability };
  const finished: AgentRun["done"][] = [];
  const writes: string[] = [];
  const prompts: string[] = [];
  const registry = {
    agentDecision: defaultAgentPolicy.decide,
    async catalog() {
      return ["drive.file.list", "automation.connection.write", "automation.connection.operations"].map((id): CatalogEntry => ({
        version: 1, execution: "inline", kind: id.endsWith(".write") ? "command" : "query", requires: { scopes: ["read"] },
        output: { type: "object" }, idempotent: !id.endsWith(".write"), openWorld: id.endsWith(".write"),
        id, module: id.split(".")[0], channels: ["mcp"], input: { type: "object" }, availability: { state: "ready" },
        effect: id.endsWith(".write") ? "external" : "none", description: id,
      }));
    },
    async execute(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      if (id === mentionTaskCapabilities.get) return { id: input.id, ...(source.readable && { author: author.actor.id }), state: "running" };
      if (id === "automation.connector.list") return { connectors: [{ id: "sales", kind: "mcp", enabled: true, places: ["chat"] }] };
      if (id === "automation.connection.operations") return [{ connector: "sales", connectorName: "Sales", connection: "ada-sales", operation: "write", kind: "personal", reads: false }];
      assert.equal(id, "automation.connection.write");
      assert.equal(context.actor.id, author.actor.id);
      assert.ok(context.actor.agent);
      writes.push(String(input.operation));
      return {};
    },
  } as unknown as CapabilityRegistry;
  const provider: AgentProvider = {
    id: "test", supports: { streaming: false, tools: true, state: false, cancel: true, resume: false },
    start(task, tools, hooks) {
      prompts.push(task.prompt);
      const done = async () => {
        if (model.held) await model.held;
        if (task.prompt === own.prompt) return { state: "done" as const, answer: tools.map(t => t.capability).sort().join(",") };
        assert.deepEqual(tools.map(t => t.name), ["sales__write"]);
        const call = { id: "write", tool: tools[0], input: {} };
        const decision = await hooks.before(call);
        if (!decision.allow) return { state: "done" as const, answer: "Declined" };
        if (source.withdrawBeforeWrite) source.readable = false;
        const result = await call.tool.execute(call.id, call.input, AbortSignal.timeout(5000));
        return { state: "done" as const, answer: result.isError ? result.text : "Written" };
      };
      let abort = () => {};
      const stopped = new Promise<{ state: "cancelled"; answer: string }>(resolve => { abort = () => resolve({ state: "cancelled", answer: "" }); });
      const outcome = Promise.race([done(), stopped]);
      finished.push(outcome);
      return { abort, steer() {}, done: outcome };
    },
  };
  const runs = createRuns({
    repository, registry, profiles, agents, provider, approvalsInProcess, contexts: createContexts({ offered: async () => true }),
    taskModel: async () => ({ state: model.availability }), settings: async () => ({ maxTurns: 3, retentionDays: 7 }),
  });
  const port = createMentionRuns(runs);
  const updates: AgentRunUpdate[] = [];
  const report = async (update: AgentRunUpdate) => { updates.push(update); };
  const start = (input: Parameters<AgentRuns["start"]>[0], signal?: AbortSignal) => port.start(input, author, report, signal);
  return { runs, repository, start, port, updates, prompts, writes, source, model, finished };
}

test("both forms return no_model before making an agent, a run or an update", async () => {
  for (const state of ["not_enabled", "not_configured"] as const) {
    const site = setup(state);
    for (const input of [own, request]) assert.deepEqual(await site.start(input), { reason: "no_model" });
    assert.deepEqual(site.updates, []);
    assert.deepEqual(site.prompts, []);
    assert.deepEqual(await site.repository.agents(author.workspace), []);
    assert.deepEqual(await site.runs.sessions(author, 10), []);
  }
});

test("a waiting write releases the attempt, survives expiry and completes once (C2, C4, AP8)", async () => {
  const site = setup();
  const attempt = new AbortController();
  await site.start(request, attempt.signal);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  assert.deepEqual(site.writes, []);
  attempt.abort(new Error("timeout"));
  // The same worker slot can take unrelated work with the agent's usual tools.
  await site.start(own);
  const answer = { state: "completed", answer: "automation.connection.write,drive.file.list" };
  assert.deepEqual(site.updates.at(-1), answer);
  await site.start(own);
  assert.deepEqual(site.updates.at(-1), answer);
  await site.port.answer({ task: request.task, ask: waiting.ask, allow: true }, author);
  await site.start({ ...request, operations: ["write"] });
  site.model.availability = "not_configured";
  await site.start({ ...request, operations: [] });
  assert.deepEqual(site.updates.at(-1), { state: "completed", answer: "Written" });
  assert.deepEqual(site.writes, ["write"]);
  assert.deepEqual(site.prompts, [request.prompt, own.prompt]);
  await assert.rejects(site.port.answer({ task: request.task, ask: waiting.ask, allow: true }, author), /no longer waiting/);
});

test("a worker without an API fails an approval without writing or publishing a question", async () => {
  const site = setup("ready", false);
  await site.start(request);
  const last = site.updates.at(-1);
  assert.ok(last?.state === "failed");
  assert.match(last.reason, /API and the worker run in separate processes/);
  assert.equal(site.updates.some(u => u.state === "waiting_for_input"), false);
  assert.deepEqual(site.writes, []);
});

test("losing the source conversation hides the run and prevents approval through either entry point", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  site.source.readable = false;
  await assert.rejects(site.runs.read(request.task, author), /no longer have access/);
  await assert.rejects(site.runs.answer(request.task, waiting.ask, true, author), /no longer have access/);
  await assert.rejects(site.port.answer({ task: request.task, ask: waiting.ask, allow: true }, author), /no longer have access/);
  assert.deepEqual(site.writes, []);
  site.runs.close();
});

test("access lost after approval stops the external write immediately before execution", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  site.source.withdrawBeforeWrite = true;
  await site.port.answer({ task: request.task, ask: waiting.ask, allow: true }, author);
  assert.match((await site.finished[0]).answer, /no longer have access/);
  assert.deepEqual(site.writes, []);
});

test("a reattached task can only narrow its live operations while approval is pending", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  await site.start({ ...request, operations: [] });
  await site.start(request);
  await site.port.answer({ task: request.task, ask: waiting.ask, allow: true }, author);
  assert.match((await site.finished[0]).answer, /no longer allowed for the task/);
  assert.deepEqual(site.writes, []);
});

test("an expired attempt leaves the live model run for redelivery; a cancelled task stops it", async () => {
  for (const reason of ["timeout", "cancelled"]) {
    const site = setup();
    let release = () => {};
    site.model.held = new Promise<void>(resolve => { release = resolve; });
    const attempt = new AbortController();
    const updates: AgentRunUpdate[] = [];
    const started = site.port.start(own, author, async update => {
      updates.push(update);
      if (update.state === "running") attempt.abort(new Error(reason));
    }, attempt.signal);
    if (reason === "timeout") {
      await assert.rejects(started, /timeout/);
      assert.equal((await site.runs.read(own.task, author)).state, "running");
    } else {
      await started;
      assert.deepEqual(updates.at(-1), { state: "cancelled" });
    }
    release();
    await site.start(own);
    assert.equal(site.updates.at(-1)?.state, reason === "timeout" ? "completed" : "cancelled");
    assert.deepEqual(site.prompts, [own.prompt]);
  }
});

test("task cancellation matches the author and tool binding and can clean up after loss of source access", async () => {
  const site = setup();
  await site.start(request);
  const cancel = AbortSignal.abort(new Error("cancelled"));
  await site.start({ ...request, connector: "other" }, cancel);
  await site.start({ ...own, task: request.task }, cancel);
  const reports: AgentRunUpdate[] = [];
  const report = async (update: AgentRunUpdate) => { reports.push(update); };
  await site.port.start(request, { ...author, actor: { ...author.actor, id: "bob" } }, report, cancel);
  await site.port.start(request, { ...author, workspace: "other" }, report, cancel);
  await site.port.start(request, { ...author, actor: { ...author.actor, agent: { id: "agent", name: "Agent" } } }, report, cancel);
  assert.equal((await site.runs.read(request.task, author)).state, "waiting");
  site.source.readable = false;
  await assert.rejects(site.runs.cancel(request.task, author), /no longer have access/);
  await site.port.start(request, author, report, cancel);
  assert.deepEqual(reports, Array(4).fill({ state: "cancelled" }));
  assert.equal((await site.repository.run(author.workspace, request.task))?.state, "cancelled");
  assert.deepEqual(site.writes, []);
});

test("a task cancellation with an ordinary conversation's run id leaves the conversation running", async () => {
  const site = setup();
  let release = () => {};
  site.model.held = new Promise<void>(resolve => { release = resolve; });
  const ordinary = await site.runs.start({ prompt: own.prompt }, author);
  await site.start({ ...request, task: ordinary.id }, AbortSignal.abort(new Error("cancelled")));
  assert.equal((await site.runs.read(ordinary.id, author)).state, "running");
  release();
  await site.finished[0];
});
