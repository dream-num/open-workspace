import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The inside agents' model costs metered apart (AP7, AGP-073), through HTTP and MCP on SQLite and PostgreSQL, against
 * the stand-in provider of tests/support: each call keeps whose cost it is, by the line its feature declares (a person's
 * conversations with their agent, the agent on its own) or a workspace service, with the outside app it came through;
 * Admin's usage lists and filters by line, the month's budget answers by line and every line counts against it; a
 * call refused at the person's quota names its line in the audit.
 */

const KEY = "stub-key-for-tests";
const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());

/** An inside agent's two lines and a workspace service, as a module like Copilot declares them, each asked by one capability. */
const metered: ServerModule = {
  manifest: {
    id: "meterfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [MODELS],
    models: [
      { id: "meterfixture.talk", kind: "chat", label: "Test conversations", description: "Answers a person as their agent.", sends: ["typed"] },
      { id: "meterfixture.own", kind: "chat", label: "Test agent on its own", description: "Acts for a person on its own.", priority: "batch", sends: ["typed"] },
      { id: "meterfixture.summary", kind: "chat", label: "Test summaries", description: "Summarizes a text.", sends: ["typed"] },
    ],
    aiFeatures: [
      { id: "meterfixture.assistant", name: "Test assistant", uses: ["meterfixture.talk"], runs: "asked", meter: "conversation", description: "A person's agent answering them." },
      { id: "meterfixture.agentWork", name: "Test agent work", uses: ["meterfixture.own"], runs: "itself", meter: "onItsOwn", description: "A person's agent working on its own." },
      { id: "meterfixture.summaries", name: "Test summaries", uses: ["meterfixture.summary"], runs: "asked", description: "A workspace service that summarizes." },
    ],
  },
  start(_context, services) {
    const models = services.get(MODELS);
    return {
      capabilities: [{
        definition: {
          id: "meterfixture.model.ask", version: 1, module: "meterfixture", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
          channels: ["http", "mcp"], requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "test.fixture" }],
          description: "Asks the model of one of the fixture's uses to answer a text. A fixture of the tests.",
          input: { type: "object", required: ["use", "text"], additionalProperties: false, properties: { use: { enum: ["talk", "own", "summary"] }, text: { type: "string" } } },
          output: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
        },
        async run(input, context) {
          const { use, text } = input as { use: string; text: string };
          return { text: (await models.generate({ use: `meterfixture.${use}`, messages: [{ role: "user", content: text }], maxOutputTokens: 64 }, context)).text };
        },
      }],
    };
  },
};

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: each model call is metered as whose cost it is, in usage, budgets and the audit (AGP-073)`, { timeout: 240_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,localization,models,meterfixture", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, metered]);
  // Hedy administers the organization, Olga the deployment.
  const hedy = await api.person("hedy", "owner", "default", 600_000);
  await api.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await api.person("olga", "admin", "default", 600_000);
  await api.database.accounts.claimAdministrator("olga@example.com", "olga");
  const http = async <T = any>(id: string, input: object, who: Headers = hedy): Promise<T> => {
    const answer = await api.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const { id: connection } = await http<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Cloud", address: stub.url, key: KEY }, olga);
  await http("models.connection.test", { id: connection }, olga);
  await http("models.model.update", { connection, model: "gpt-4.1-mini", price: { input: 2, output: 8 } }, olga);
  for (const feature of ["meterfixture.assistant", "meterfixture.agentWork", "meterfixture.summaries"]) {
    const listed = (await http<{ features: { id: string; version: number; uses: { id: string }[] }[] }>("models.feature.list", {})).features.find((entry) => entry.id === feature)!;
    const uses = listed.uses.map((use) => ({ use: use.id, model: { connection, model: "gpt-4.1-mini" } }));
    await http("models.feature.enable", { feature, expectedVersion: listed.version, uses });
  }
  // Administration opened to programs, so that her administering app reads usage over MCP.
  const own = (await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "workspace.mcpAdministration")?.own;
  await http("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.version ?? 0 });
  const assistant = await api.app("Outside assistant", hedy, "read write administer");
  const tool = async <T = any>(id: string, input: object): Promise<T> => {
    const { body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, assistant.headers);
    assert.ok(body.result && !body.result.isError, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text) as T;
  };

  // She talks with her agent and her agent works on its own; her outside assistant calls a workspace service.
  assert.match((await http("meterfixture.model.ask", { use: "talk", text: "Hello" })).text, /gpt-4\.1-mini/);
  assert.match((await http("meterfixture.model.ask", { use: "own", text: "Anything new?" })).text, /gpt-4\.1-mini/);
  assert.match((await tool("meterfixture.model.ask", { use: "summary", text: "Ship on Friday." })).text, /gpt-4\.1-mini/);

  for (const channel of ["HTTP", "MCP"] as const) await t.test(`${channel}: usage names each call's line and the app, and filters by line`, async () => {
    const list = (input: object) => channel === "HTTP" ? http<any[]>("models.usage.list", input) : tool<any[]>("models.usage.list", input);
    const usage = await list({});
    assert.deepEqual(usage.map((entry) => [entry.use, entry.meter, entry.app?.name]).sort(), [
      ["meterfixture.own", "onItsOwn", undefined], ["meterfixture.summary", "service", "Outside assistant"], ["meterfixture.talk", "conversation", undefined],
    ]);
    assert.deepEqual((await list({ meter: "conversation" })).map((entry) => entry.use), ["meterfixture.talk"]);
    assert.deepEqual((await list({ meter: "organizationAgent" })), []);
    assert.equal((await api.capability("models.usage.list", { meter: "everyone" }, hedy)).status, 400);
  });

  await t.test("the month's budget answers by line, and the lines add up to the spend", async () => {
    const { budget } = await http<{ budget: { spentMicros: number; meters: Record<string, number> } }>("models.policy.get", {});
    assert.ok(budget.spentMicros > 0);
    assert.ok(budget.meters.conversation > 0 && budget.meters.onItsOwn > 0 && budget.meters.service > 0, JSON.stringify(budget.meters));
    assert.equal(budget.meters.organizationAgent, 0);
    assert.equal(Object.values(budget.meters).reduce((sum, micros) => sum + micros, 0), budget.spentMicros);
  });

  await t.test("a call refused at her quota names its line in the audit, and asks no model", async () => {
    const quota = (await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "models.budget.personMonthlyLimit")?.own;
    await http("admin.setting.change", { key: "models.budget.personMonthlyLimit", value: 0.000001, expectedVersion: quota?.version ?? 0 });
    const refused = await api.capability("meterfixture.model.ask", { use: "own", text: "Anything new?" }, hedy);
    assert.deepEqual([refused.status, refused.body.code, refused.body.detail?.state], [429, "rate_limited", "budget"]);
    const records = await http<{ operation?: { use?: string; ending?: string; meter?: string } }[]>("admin.audit.list", { capability: "models.call" });
    assert.deepEqual(records.map((record) => [record.operation?.use, record.operation?.ending, record.operation?.meter]), [["meterfixture.own", "budget", "onItsOwn"]]);
    assert.equal((await http<any[]>("models.usage.list", { meter: "onItsOwn" })).length, 1, "the refused call made no attempt");
  });

  await t.test("the two monthly agent limits stop only the affected caller and line, including MCP tools", async () => {
    const set = async (key: string, value?: number) => {
      const { settings } = await tool<{ settings: { key: string; version: number }[] }>("models.policy.get", {});
      const current = settings.find(entry => entry.key === key)!;
      await tool("admin.setting.change", { key, expectedVersion: current.version, ...(value !== undefined ? { value } : {}) });
    };
    await set("models.budget.personMonthlyLimit");
    await set("models.budget.ownWorkMonthlyLimit", 0);
    await set("models.budget.conversationMonthlyLimit", 1);
    const own = await api.capability("meterfixture.model.ask", { use: "own", text: "Check my work" }, hedy);
    assert.deepEqual([own.status, own.body.detail?.state], [429, "budget"]);
    assert.match((await tool("meterfixture.model.ask", { use: "talk", text: "Hello" })).text, /gpt-4\.1-mini/);
    const { budget } = await tool("models.policy.get", {});
    // The estimate of this short call is greater than 64 * 8 micros. Hedy has only 20 micros left.
    await set("models.budget.conversationMonthlyLimit", (budget.meters.conversation + 20) / 1e6);
    const talk = await api.capability("meterfixture.model.ask", { use: "talk", text: "Can I fit?" }, hedy);
    assert.deepEqual([talk.status, talk.body.detail?.state], [429, "budget"]);
    // The first person's spend cannot exhaust another person's allowance.
    await set("models.budget.conversationMonthlyLimit", 0.000950);
    assert.equal((await api.capability("meterfixture.model.ask", { use: "talk", text: "Hello" }, hedy)).status, 429);
    const other = await api.person("clara", "member", "default", 600_000);
    assert.match((await http("meterfixture.model.ask", { use: "talk", text: "Hello" }, other)).text, /gpt-4\.1-mini/);
    const ownMcp = await api.mcp("tools/call", { name: toolName("meterfixture.model.ask"), arguments: { use: "own", text: "Check" } }, assistant.headers);
    assert.equal(ownMcp.body.result.isError, true);
    assert.equal((await tool<any[]>("models.usage.list", { meter: "onItsOwn" })).length, 1);
  });
});
