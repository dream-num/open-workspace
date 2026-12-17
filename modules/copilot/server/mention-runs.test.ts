import assert from "node:assert/strict";
import { test } from "node:test";
import type { AvailabilityState, CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { AgentRuns, AgentRunUpdate } from "@open-workspace/server-core/agent-runs";
import { agentCall, defaultAgentPolicy } from "@open-workspace/server-core/agents";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { RequestState } from "@open-workspace/core/request";
import { memoryAudit } from "@open-workspace/server-core/audit";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration, placesOf } from "@open-workspace/server-core/config/service";
import type { AgentProvider, AgentRun } from "./agent.ts";
import { createContexts } from "./context.ts";
import { memoryCopilot } from "./memory.ts";
import { createMentionRuns } from "./mention-runs.ts";
import { createPolicy, policySettings } from "./policy.ts";
import { createProfiles, POLICY, profileSettings } from "./profile.ts";
import { createRuns } from "./runs.ts";
import { createAgents } from "./workspace-agent.ts";

const author: ExecutionContext = {
  workspace: "test", role: "member", actor: { kind: "person", id: "ada", name: "Ada" },
  scopes: ["read", "write"], channel: "automation", requestId: "source",
};
const request = { task: "task-001", prompt: "Write the report", connector: "sales", operations: ["write", "unused"] };
const own = { task: "task-002", prompt: "List my tools", tools: "own" } as const;

function setup(availability: AvailabilityState = "ready", repository = memoryCopilot()) {
  const config = memoryConfig();
  const configuration = createConfiguration({ definitions: [...policySettings, ...profileSettings], repository: config,
    secrets: sealedSecrets(config, Buffer.alloc(32)), deployment: { values: new Map(), unknown: [] } });
  const audit = memoryAudit();
  const profiles = createProfiles(configuration);
  const agents = createAgents({ repository, configuration, policy: createPolicy(configuration, () => undefined) });
  const source = { readable: true, withdrawBeforeWrite: false, withdrawOnApproval: false };
  const model: { availability: AvailabilityState; held?: Promise<void>; calls?: string[]; system?: string } = { availability };
  const operations = [{ connector: "sales", connectorName: "Sales", connection: "ada-sales", operation: "write", kind: "personal", reads: false }];
  const service = {
    personal: "ada-sales", calls: [] as string[],
    replies: new Map<string, "no receipt" | "other call" | "tool error" | "malformed" | "unavailable">(),
  };
  const finished: AgentRun["done"][] = [];
  const writes: string[] = [];
  const prompts: string[] = [];
  // The request service as a run meets it (AP3): a write the rules ask first about is refused with a request, which
  // the author decides signed in, and runs once approved, whichever process decides it.
  const asked = new Map<string, { id: string; state: RequestState }>();
  const requests = {
    async standing(id: string) { const found = [...asked.values()].find((entry) => entry.id === id); return found && { state: found.state }; },
    async decide(context: ExecutionContext, id: string, decision: "approve" | "decline") {
      if (agentCall(context) || context.delegation) throw new WorkspaceError("forbidden", "A request is decided by its decider, signed in.");
      const found = [...asked.values()].find((entry) => entry.id === id);
      if (!found || found.state !== "waiting") throw new WorkspaceError("conflict", "This request was decided already.");
      found.state = decision === "approve" ? "approved" : "declined";
      if (source.withdrawOnApproval) source.readable = false;
    },
    async cancel(_context: ExecutionContext, id: string) { const found = [...asked.values()].find((entry) => entry.id === id); if (found?.state === "waiting") found.state = "cancelled"; },
  };
  const registry = {
    agentDecision: defaultAgentPolicy.decide,
    async catalog() {
      return ["drive.file.list", "automation.connection.read", "automation.connection.write", "automation.connection.operations"].map((id): CatalogEntry => ({
        version: 1, execution: "inline", kind: id.endsWith(".write") ? "command" : "query", requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "test.fixture" }], output: { type: "object" }, idempotent: !id.endsWith(".write"), openWorld: id.endsWith(".write"),
        id, module: id.split(".")[0], channels: ["mcp"], input: { type: "object" }, availability: { state: "ready" },
        effect: id.endsWith(".write") ? "external" : "none", description: id,
      }));
    },
    async execute(id: string, input: Record<string, unknown>, context: ExecutionContext) {
      if (id === mentionTaskCapabilities.get) return { id: input.id, ...(source.readable && { author: author.actor.id }), state: "running" };
      if (id === "automation.connector.list") return { connectors: [{ id: "sales", kind: "mcp", enabled: true, places: ["chat"] }] };
      if (id === "automation.connection.operations") return operations;
      assert.ok(id === "automation.connection.read" || id === "automation.connection.write");
      if (id === "automation.connection.write") {
        const key = JSON.stringify(input);
        const found = asked.get(key);
        if (!found || found.state === "waiting") {
          const made = found ?? { id: `request-${asked.size + 1}`, state: "waiting" as const };
          asked.set(key, made);
          throw new WorkspaceError("forbidden", "It reaches outside the workspace.", { detail: { resolution: "approve_yourself", request: { id: made.id, state: "waiting", link: `/#/requests/${made.id}` } } });
        }
        if (found.state !== "approved") throw new WorkspaceError("forbidden", `Request ${found.id} was ${found.state}.`);
        asked.delete(key);
      }
      assert.equal(context.actor.id, author.actor.id);
      assert.ok(context.actor.agent);
      assert.ok(context.taskId);
      const operation = String(input.operation), connection = String(input.connection ?? service.personal);
      service.calls.push(operation);
      if (id === "automation.connection.write") writes.push(operation);
      const reply = service.replies.get(operation);
      if (reply === "unavailable") throw new Error("The outside call lost its response.");
      if (reply !== "no receipt") {
        await audit.add({
          id: `receipt-${service.calls.length}`, at: Date.now(), workspace: context.workspace, actor: context.actor, channel: context.channel,
          requestId: reply === "other call" ? "different-request" : context.requestId, taskId: context.taskId, correlationId: context.correlationId,
          capability: id, outcome: "done", operation: {
            connection, service: `sales:${operation}`, onBehalfOf: context.actor.id, ending: reply === "tool error" ? "tool_error" : "answered",
            resource: { workspace: context.workspace, type: "automation.connector", id: "sales" },
            parent: { workspace: context.workspace, type: "copilot.run", id: context.taskId },
          },
        });
      }
      const data = `${connection} ${operation}`;
      if (reply === "malformed") return { data };
      return { connector: "Sales", operation, data, note: "Outside data", ...(reply === "tool error" && { failed: true }) };
    },
  } as unknown as CapabilityRegistry;
  const provider: AgentProvider = {
    id: "test", supports: { streaming: false, tools: true, state: false, cancel: true, resume: false },
    start(task, tools, hooks) {
      prompts.push(task.prompt);
      model.system = task.system;
      let steering: string | undefined;
      const done = async () => {
        if (model.held) await model.held;
        if (task.prompt === own.prompt) return { state: "done" as const, answer: tools.map(t => t.capability).sort().join(",") };
        if (!model.calls) assert.deepEqual(tools.map(t => t.name), ["sales__write"]);
        const answers: string[] = [];
        for (const name of model.calls ?? ["sales__write"]) {
          const tool = tools.find(tool => tool.name === name);
          assert.ok(tool, `offered ${name}`);
          const call = { id: `call-${answers.length}`, tool, input: {} };
          hooks.event({ type: "tool.started", call: call.id, tool, input: call.input });
          const decision = await hooks.before(call);
          if (!decision.allow) return { state: "done" as const, answer: "Declined" };
          if (source.withdrawBeforeWrite) source.readable = false;
          const result = await tool.execute(call.id, call.input, AbortSignal.timeout(5000));
          await hooks.after(call, result);
          hooks.event({ type: "tool.ended", call: call.id, tool, ...result });
          answers.push(model.calls === undefined && !result.isError ? "Written" : result.text);
        }
        return { state: "done" as const, answer: answers.join("\n") || steering || task.prompt };
      };
      let abort = () => {};
      const stopped = new Promise<{ state: "cancelled"; answer: string }>(resolve => { abort = () => resolve({ state: "cancelled", answer: "" }); });
      const outcome = Promise.race([done(), stopped]);
      finished.push(outcome);
      return { abort, steer(text) { steering = text; }, done: outcome };
    },
  };
  const runs = createRuns({
    repository, registry, profiles, agents, provider, requests, audit, contexts: createContexts({ offered: async () => true }),
    taskModel: async () => ({ state: model.availability }), settings: async () => ({ maxTurns: 3, retentionDays: 7 }),
  });
  const port = createMentionRuns(runs);
  const updates: AgentRunUpdate[] = [];
  const report = async (update: AgentRunUpdate) => { updates.push(update); };
  const start = (input: Parameters<AgentRuns["start"]>[0], signal?: AbortSignal) => port.start(input, author, report, signal);
  return { runs, repository, start, port, updates, prompts, writes, source, model, finished, operations, service, configuration, asked };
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
  await checkColdReplay(site, own);
  await site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, author);
  await site.start({ ...request, operations: ["write"] });
  site.model.availability = "not_configured";
  await site.start({ ...request, operations: [] });
  assert.deepEqual(site.updates.at(-1), {
    state: "completed", answer: "Written", read: [{ workspace: author.workspace, type: "automation.connector", id: "sales", source: { connection: "ada-sales", id: "write" } }],
  });
  await checkColdReplay(site, { ...request, operations: [] });
  assert.deepEqual(site.writes, ["write"]);
  assert.deepEqual(site.prompts, [request.prompt, own.prompt]);
  await assert.rejects(site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, author), /no longer waiting/);
});

async function checkColdReplay(site: ReturnType<typeof setup>, input: Parameters<AgentRuns["start"]>[0]) {
  const cold = setup("not_configured", site.repository);
  await cold.start(input);
  assert.deepEqual(cold.updates, [site.updates.at(-1)]);
  assert.deepEqual(cold.prompts, []);
  assert.deepEqual(cold.service.calls, []);
}

test("a completed mention reports each source actually used across accounts", async () => {
  const site = setup();
  site.operations.push(
    { ...site.operations[0], operation: "forecast", reads: true },
    { ...site.operations[0], operation: "quota", connection: "team-sales", kind: "organization", reads: true },
  );
  // The personal link changed after discovery. The call receipt names the link that served the data.
  site.service.personal = "replacement-sales";
  site.model.calls = ["sales__forecast", "sales__quota"];
  const task = { ...request, operations: ["write", "forecast", "quota"] };
  await site.start(task);
  const completed = site.updates.at(-1);
  assert.ok(completed?.state === "completed");
  assert.match(completed.answer, /replacement-sales forecast/);
  assert.match(completed.answer, /team-sales quota/);
  assert.deepEqual(completed.read, [
    { workspace: author.workspace, type: "automation.connector", id: "sales", source: { connection: "replacement-sales", id: "forecast" } },
    { workspace: author.workspace, type: "automation.connector", id: "sales", source: { connection: "team-sales", id: "quota" } },
  ]);
  assert.deepEqual(site.service.calls, ["forecast", "quota"]);
  assert.equal((await site.runs.read(task.task, author)).context, undefined, "source receipts are not app surface context");
  await checkColdReplay(site, { ...task, operations: [] });
});

test("a connector run that answers from the prompt alone reports a known empty list on completion and replay", async () => {
  const site = setup();
  site.model.calls = [];
  await site.start(request);
  assert.deepEqual(site.updates.at(-1), { state: "completed", answer: request.prompt, read: [] });
  assert.deepEqual(site.service.calls, []);
  await checkColdReplay(site, request);
});

test("a completed run saved without a source report stays private on replay", async () => {
  const site = setup();
  site.model.calls = [];
  await site.start(request);
  const run = await site.repository.run(author.workspace, request.task);
  assert.ok(run);
  // A pre-report record with no tool steps cannot establish where its answer came from.
  await site.repository.putRun({
    id: run.id, session: run.session, workspace: run.workspace, user: run.user, state: "done", prompt: run.prompt,
    answer: "Private answer", profileVersion: run.profileVersion, provider: run.provider, use: run.use, startedAt: run.startedAt,
    endedAt: run.endedAt, steps: [], artifacts: [],
  });
  const cold = setup("not_configured", site.repository);
  await cold.start(request);
  assert.deepEqual(cold.updates, [{ state: "completed", answer: "Private answer" }]);
  assert.deepEqual(cold.prompts, []);
  assert.deepEqual(cold.service.calls, []);
});

test("a failed outside read withholds partial data and diagnostics even when the provider returns a draft", async () => {
  for (const reply of ["tool error", "unavailable"] as const) {
    const site = setup();
    site.operations.push(
      { ...site.operations[0], operation: "forecast", reads: true },
      { ...site.operations[0], operation: "quota", connection: "team-sales", kind: "organization", reads: true },
    );
    site.service.replies.set("forecast", reply);
    site.model.calls = ["sales__quota", "sales__forecast"];
    const task = { ...request, operations: ["quota", "forecast"] };
    await site.start(task);
    const update = site.updates.at(-1);
    assert.equal(update?.state, "failed");
    assert.doesNotMatch(JSON.stringify(site.updates), /team-sales quota|ada-sales forecast|lost its response/);
    assert.deepEqual(site.service.calls, task.operations);
    await checkColdReplay(site, task);
  }
});

test("one unknown source withholds the entire read list on completion and cold replay", async () => {
  for (const reply of ["no receipt", "other call", "malformed"] as const) {
    const site = setup();
    site.operations.push(
      { ...site.operations[0], operation: "quota", connection: "team-sales", kind: "organization", reads: true },
      { ...site.operations[0], operation: "forecast", reads: true },
    );
    site.service.replies.set("forecast", reply);
    const operations = reply === "other call" ? ["forecast", "quota"] : ["quota", "forecast"];
    site.model.calls = operations.map(name => `sales__${name}`);
    const task = { ...request, operations };
    await site.start(task);
    const completed = site.updates.at(-1);
    assert.ok(completed?.state === "completed");
    assert.match(completed.answer, /team-sales quota/);
    assert.match(completed.answer, /ada-sales forecast/);
    assert.equal("read" in completed, false, reply);
    assert.deepEqual(site.service.calls, operations);
    await checkColdReplay(site, task);
  }
});

test("organization policy text given to a connector run keeps a no-call answer private on replay", async () => {
  const site = setup();
  await site.configuration.change(POLICY, "organization", placesOf(author.workspace), { value: "Confidential project embargo", expectedVersion: 0, actor: "admin" });
  site.model.calls = [];
  await site.start(request);
  assert.match(site.model.system ?? "", /Confidential project embargo/);
  assert.deepEqual(site.updates.at(-1), { state: "completed", answer: request.prompt });
  await checkColdReplay(site, request);
});

test("private steering during a connector run leaves the answer's sources unknown after restart", async () => {
  const site = setup();
  site.model.calls = [];
  let resume = () => {};
  site.model.held = new Promise<void>(resolve => { resume = resolve; });
  await site.port.start(request, author, async update => {
    site.updates.push(update);
    if (update.state === "running") {
      try { await site.runs.steer(request.task, "Include my private forecast", { ...author, channel: "http" }); }
      finally { resume(); }
    }
  });
  assert.deepEqual(site.updates.at(-1), { state: "completed", answer: "Include my private forecast" });
  await checkColdReplay(site, request);
});

test("a decision made in another process reaches the waiting run, which writes once; an app or the agent cannot decide it (AP3)", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  assert.equal(waiting.ask, "request-1", "the question is the request");
  await assert.rejects(site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, { ...author, delegation: { client: "bot", name: "Bot", grant: "g" } }), /Only the author|forbidden|signed in/);
  assert.deepEqual(site.writes, []);
  // Decided elsewhere: the run hears it from the request service and writes once.
  [...site.asked.values()][0].state = "approved";
  // The run looks again by itself within seconds; the test keeps the process up meanwhile.
  const alive = setInterval(() => {}, 100);
  try { assert.equal((await site.finished[0]).answer, "Written"); } finally { clearInterval(alive); }
  assert.deepEqual(site.writes, ["write"]);
});

test("losing the source conversation hides the run and prevents approval through either entry point", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  site.source.readable = false;
  await assert.rejects(site.runs.read(request.task, author), /no longer have access/);
  await assert.rejects(site.runs.answer(request.task, waiting.ask!, true, author), /no longer have access/);
  await assert.rejects(site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, author), /no longer have access/);
  assert.deepEqual(site.writes, []);
  site.runs.close();
});

test("access lost after approval stops the external write immediately before execution", async () => {
  const site = setup();
  await site.start(request);
  const waiting = site.updates.at(-1);
  assert.ok(waiting?.state === "waiting_for_input");
  site.source.withdrawOnApproval = true;
  await site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, author);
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
  await site.port.answer({ task: request.task, ask: waiting.ask!, allow: true }, author);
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
