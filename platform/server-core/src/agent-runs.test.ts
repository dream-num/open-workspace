import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { taskPrincipal } from "./agent-grants.ts";
import { startOwnRun, type AgentRuns } from "./agent-runs.ts";

const person: ExecutionContext = { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "automation", requestId: "r1" };
const app: ExecutionContext = { ...person, delegation: { grant: "g1", client: "bot", name: "Bot" } };

test("a person's own run starts apart from the app's task, and its reports come back inside it", async () => {
  const seen: { start?: ExecutionContext; report?: ExecutionContext; context?: ExecutionContext } = {};
  const runs: AgentRuns = {
    async start(_request, context, report) {
      seen.start = taskPrincipal.getStore();
      seen.context = context;
      // A later turn of the run, as a provider's follow loop reports it.
      await new Promise(resolve => setImmediate(resolve));
      await report({ state: "running" });
    },
  };
  const reach = Symbol("a task's admitted reach");
  await taskPrincipal.run(app, () => startOwnRun(runs, { task: "t1", prompt: "Hello", tools: "own" }, { ...person, [reach]: true } as ExecutionContext, async () => {
    seen.report = taskPrincipal.getStore();
  }));
  assert.equal(seen.start, undefined);
  assert.equal(seen.report, app);
  assert.deepEqual(seen.context, person);
  assert.equal(Object.getOwnPropertySymbols(seen.context).length, 0);
});

test("a report made before the provider's first await still comes back inside the app's task", async () => {
  let reported: ExecutionContext | undefined;
  const runs: AgentRuns = { start: (_request, _context, report) => report({ state: "running" }) };
  await taskPrincipal.run(app, () => startOwnRun(runs, { task: "t1", prompt: "Hello", tools: "own" }, person, async () => {
    await Promise.resolve();
    reported = taskPrincipal.getStore();
  }));
  assert.equal(reported, app);
});

test("a person's own run starts only from their app's task, as them", async () => {
  const runs: AgentRuns = { start: () => assert.fail("started") };
  const start = (context: ExecutionContext) => startOwnRun(runs, { task: "t1", prompt: "Hello", tools: "own" }, context, async () => {});
  await taskPrincipal.run(app, async () => {
    await assert.rejects(start(app), { code: "forbidden" });
    await assert.rejects(start({ ...person, actor: { ...person.actor, id: "grace" } }), { code: "forbidden" });
    await assert.rejects(start({ ...person, workspace: "other" }), { code: "forbidden" });
    await assert.rejects(start({ ...person, actor: { ...person.actor, agent: { id: "agent-1", name: "Mochi" } } }), { code: "forbidden" });
  });
  // Outside any task, and inside a task of the person's own with no app.
  await assert.rejects(start(person), { code: "forbidden" });
  await taskPrincipal.run(person, () => assert.rejects(start(person), { code: "forbidden" }));
});
