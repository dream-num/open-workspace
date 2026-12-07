import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import type { ActivityTask, AgentList } from "@open-workspace/core/agent-activity";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { toolName } from "@open-workspace/core/capability";
import { routes } from "@open-workspace/core/api";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Work without a model (AP7, AGP-072), through HTTP and MCP on SQLite and PostgreSQL. AGP-AT-01: a deployment of one
 * person with no model connection at all; an outside agent she connected makes a sheet, writes 12, 34 and a sum
 * formula and reads back 46; her activity names the agent; the workspace made no model call. Around it, the rest of
 * an outside agent's path: a task it queues runs and is followed, an act that leaves the workspace asks her first and
 * runs once she approves, and it reads what it did. Copilot, the inside agent, needs a model: it says so, once, with
 * the reason, and nothing of the outside agent's path waits for it or asks for one.
 */

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", required, additionalProperties: false, properties }) as const;
const id = { type: "string" } as const;

/** What a module that queues work on a sheet and sends a sheet outside would offer: both run without a model. */
function sheetWork(): ServerModule {
  return {
    manifest: { id: "nomodelfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [CAPABILITIES, TASKS] },
    start(_context, services) {
      const registry = services.get(CAPABILITIES);
      const tasks = services.get(TASKS);
      tasks.defineQueue({ name: "nomodelfixture", concurrency: 1, timeoutMs: 30_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
      // The step reads the sheet as whom the task runs for, through the app that queued it (AGP-071).
      tasks.define({
        kind: "nomodelfixture.sheet.total", queue: "nomodelfixture", description: "Reads a sheet's total as a step of queued work.",
        async run({ id: sheet }: { id: string }, { context }) {
          const read = await registry.execute("office.sheet.read", { id: sheet, range: "A3" }, context) as { values: unknown[][] };
          return { total: read.values[0][0] };
        },
      });
      const base = { version: 1, module: "nomodelfixture", kind: "command", execution: "inline", idempotent: false, channels: ["http", "mcp"], requires: { scopes: ["write"] } } as const;
      const target = (input: Record<string, unknown>, context: { workspace: string }) => ({ targets: [{ workspace: context.workspace, type: "drive.file", id: String(input.id) }], uses: [] });
      return {
        capabilities: [{
          definition: {
            ...base, id: "nomodelfixture.sheet.total", effect: "write", openWorld: false, acts: [{ act: "edit", resource: "drive.file", target: "id" }],
            description: "Queues work that reads a sheet's total, and answers with the task to follow.",
            input: object({ id }, ["id"]), output: object({ task: id }, ["task"]),
          },
          resources: target,
          run: async (input, context) => ({ task: (await tasks.enqueue("nomodelfixture.sheet.total", input, context)).id }),
        }, {
          definition: {
            ...base, id: "nomodelfixture.sheet.send", effect: "external", openWorld: true,
            acts: [{ act: "send_external", resource: "drive.file", target: "id", reaches: ["outside"] }],
            description: "Sends a sheet's total to an address outside the workspace.",
            input: object({ id, to: id }, ["id", "to"]), output: object({ sent: { type: "integer" } }, ["sent"]),
          },
          resources: target,
          run: () => ({ sent: 1 }),
        }],
      };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: an outside agent makes a sheet in a deployment of one person with no model (AGP-AT-01, AGP-072)`, { timeout: 300_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const api = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, sheetWork()]);
  // The one person of the deployment: she owns its one organization, and nobody else is in it.
  const ada = await api.person("ada", "owner", "default", 600_000);
  const own = async <Value>(capability: string, input: object = {}): Promise<Value> => {
    const answer = await api.capability(capability, input, ada);
    assert.equal(answer.status, 200, `${capability}: ${JSON.stringify(answer.body)}`);
    return answer.body as Value;
  };
  // Nothing was ever connected: no provider, no model, no AI feature on.
  assert.deepEqual(await own("models.connection.list"), []);
  const { features } = await own<{ features: { id: string; enabled: boolean }[] }>("models.feature.list");
  assert.ok(features.length > 0 && features.every((feature) => !feature.enabled), "no AI feature is on");

  for (const channel of ["HTTP", "MCP"] as const) await t.test(channel, async (c) => {
    // She connects her outside agent with the device flow and grants it what its scopes cover (section 13, item 1).
    const agent = await api.app(`OpenClaw ${channel}`, ada);
    const call = async (capability: string, input: object, who: Headers = agent.headers): Promise<{ value?: any; error?: any }> => {
      if (channel === "HTTP") {
        const answer = await api.capability(capability, input, who);
        return answer.status === 200 ? { value: answer.body } : { error: answer.body };
      }
      const { status, body } = await api.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
      assert.equal(status, 200);
      assert.ok(body.result, JSON.stringify(body.error));
      const text = body.result.content[0].text as string;
      return body.result.isError ? { error: body.result.structuredContent ?? text } : { value: (() => { try { return JSON.parse(text); } catch { return text; } })() };
    };
    const ok = async <Value = any>(capability: string, input: object): Promise<Value> => {
      const { value, error } = await call(capability, input);
      assert.equal(error, undefined, `${capability}: ${JSON.stringify(error)}`);
      return value as Value;
    };

    await c.test("it sees its tools, and Copilot says once, with the reason, that it needs a model", async () => {
      if (channel === "MCP") {
        const names: string[] = [];
        let cursor: string | undefined;
        do {
          const { result } = (await api.mcp("tools/list", cursor ? { cursor } : {}, agent.headers)).body as { result: { tools: { name: string }[]; nextCursor?: string } };
          names.push(...result.tools.map((tool) => tool.name));
          cursor = result.nextCursor;
        } while (cursor);
        for (const capability of ["office.document.create", "office.sheet.write", "office.sheet.read", "identity.activity.list"]) assert.ok(names.includes(toolName(capability)), capability);
        // What needs a model is not offered as a tool while none serves it (AI-03): it is not offered broken.
        assert.equal(names.includes(toolName("copilot.run.start")), false);
      }
      const catalog = (await api.call("GET", routes.capabilities, undefined, ada)).body as CatalogEntry[];
      const copilot = catalog.find((entry) => entry.id === "copilot.run.start");
      assert.ok(copilot && copilot.availability.state !== "ready", "Copilot is not offered as ready");
      assert.match(copilot!.availability.reason ?? "", /Admin/, "the reason says where an administrator turns it on");
      for (const capability of ["office.sheet.write", "office.sheet.read", "identity.activity.list", "workspace.request.decide"]) {
        assert.equal(catalog.find((entry) => entry.id === capability)?.availability.state, "ready", capability);
      }
    });

    let sheet = "";
    await c.test("it makes a sheet, writes 12, 34 and a sum, and reads back 46", async () => {
      sheet = (await ok<{ id: string }>("office.document.create", { kind: "sheet", name: `Totals ${channel}` })).id;
      assert.ok(sheet);
      const written = await ok<{ values: unknown[][] }>("office.sheet.write", { id: sheet, cell: "A1", rows: [[12], [34], ["=SUM(A1:A2)"]] });
      assert.ok(written);
      const read = await ok<{ values: unknown[][]; formulas: Record<string, string> }>("office.sheet.read", { id: sheet });
      assert.deepEqual(read.values.slice(0, 3).map((row) => row[0]), [12, 34, 46]);
      assert.equal(Object.values(read.formulas).find((formula) => /SUM/i.test(formula))?.replace(/^=/, "").toUpperCase(), "SUM(A1:A2)");
      // She reads the same sheet in her own name.
      assert.equal((await own<{ values: unknown[][] }>("office.sheet.read", { id: sheet, range: "A3" })).values[0][0], 46);
    });

    await c.test("work it queues runs as a task it follows to the end", async () => {
      const { task } = await ok<{ task: string }>("nomodelfixture.sheet.total", { id: sheet });
      const until = Date.now() + 60_000;
      let state = "";
      let view: any;
      while (Date.now() < until) {
        view = await ok("workspace.task.get", { id: task });
        state = view.state;
        if (["done", "failed", "cancelled"].includes(state)) break;
        await wait(50);
      }
      assert.equal(state, "done", JSON.stringify(view));
      assert.deepEqual(view.output, { total: 46 });
    });

    await c.test("an act that leaves the workspace asks her first, and runs once she approves", async () => {
      const send = { id: sheet, to: "finance@example.org" };
      const asked = (await call("nomodelfixture.sheet.send", send)).error;
      assert.equal(asked?.detail?.resolution, "approve_yourself", JSON.stringify(asked));
      assert.equal(asked.detail.request.state, "waiting");
      assert.equal(await api.confirm(asked, ada), true);
      assert.deepEqual(await ok("nomodelfixture.sheet.send", send), { sent: 1 });
    });

    await c.test("her activity names the agent and what it did; it reads the same, and nothing else of hers", async () => {
      const { tasks } = await own<{ tasks: ActivityTask[] }>("identity.activity.list", { agent: agent.client });
      const did = tasks.flatMap((task) => task.steps.map((step) => [task.agent.kind, task.agent.name, step.capability, step.outcome]));
      // Its acts are listed; what it only read is in the audit, not a step of its activity (AP4).
      for (const capability of ["office.document.create", "office.sheet.write", "nomodelfixture.sheet.total", "nomodelfixture.sheet.send"]) {
        assert.ok(did.some(([kind, name, step, outcome]) => kind === "app" && name === `OpenClaw ${channel}` && step === capability && outcome === "done"), `${capability}: ${JSON.stringify(did)}`);
      }
      const written = tasks.flatMap((task) => task.steps).find((step) => step.capability === "office.sheet.write");
      assert.equal(written?.resource?.id, sheet);
      const seen = (await ok<{ tasks: ActivityTask[] }>("identity.activity.list", {})).tasks;
      assert.ok(seen.length > 0 && seen.every((task) => task.agent.id === agent.client), "an app reads only what it did");
      // My agents lists it beside her own agent, whose work on its own waits for a model it does not have.
      const { agents } = await own<AgentList>("identity.agent.list");
      assert.ok(agents.some((entry) => entry.kind === "app" && entry.id === agent.client && entry.state === "active"));
      // Her own agent is made at her first use of it, and nothing here used it: it is not there, and nothing of it runs.
      assert.equal(agents.find((entry) => entry.kind === "inside"), undefined);
    });
  });

  await t.test("the workspace made no model call, and its usage and budgets say so by every line", async () => {
    assert.deepEqual(await own("models.usage.list", { limit: 200 }), []);
    const { budget } = await own<{ budget: { spentMicros: number; meters: Record<string, number> } }>("models.policy.get");
    assert.deepEqual([budget.spentMicros, budget.meters], [0, { conversation: 0, onItsOwn: 0, meetingHost: 0, spaceAgent: 0, organizationAgent: 0, service: 0, replay: 0 }]);
    // Nothing was refused for want of a model either: no call was even asked of the models module.
    assert.deepEqual(await own("admin.audit.list", { capability: "models.call" }), []);
    assert.deepEqual(await api.database.models.usage("default", { limit: 10 }), []);
    // Nothing is left waiting: every task this path queued ends (the office's reconciling of the sheet a moment
    // later), and none of them is a model's or the inside agent's.
    const until = Date.now() + 60_000;
    let pending: { kind: string; state: string }[] = [];
    do {
      const tasks = await api.database.work.tasks.list({ workspace: "default", limit: 500 });
      assert.ok(tasks.length < 500);
      assert.deepEqual(tasks.filter((task) => /^(models|copilot)\./.test(task.kind)).map((task) => task.kind), []);
      pending = tasks.filter((task) => ["queued", "waiting", "retrying"].includes(task.state)).map(({ kind, state }) => ({ kind, state }));
      if (!pending.length) break;
      await wait(100);
    } while (Date.now() < until);
    assert.deepEqual(pending, []);
  });
});
