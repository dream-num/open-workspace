import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ActivityStep, ActivityTask, AgentList } from "@open-workspace/core/agent-activity";
import { toolName } from "@open-workspace/core/capability";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { INSIDE_AGENT_FEED, type AgentWorkNote } from "@open-workspace/server-core/agent-feed";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer, bearer, kindGrant, type Headers } from "./testing.ts";

/*
 * My agents (AP4; AGP-003, AGP-040 to AGP-044), through HTTP and MCP, on SQLite and PostgreSQL, with Copilot left out
 * and no model configured: the page lists a person's own agent and each outside agent per organization; one item
 * taken back refuses the agent's next call; an activity entry names the starter, the agent, the capability, the
 * resource and the grant, shares its task, operation and grant ids with the audit, and offers undo only where the
 * capability declares one.
 */

const string = { type: "string" } as const;
const common = { version: 1, module: "agentfixture", channels: ["http", "mcp"], execution: "inline", openWorld: false, kind: "command", idempotent: false, requires: { scopes: ["write"] } } as const;
const made = { type: "object", required: ["id"], properties: { id: string } } as const;

/** Notes a test's agents make, and what a module that runs an inside agent would say of its work. */
function fixtures(own?: { id: string; name: string }) {
  const notes = new Map<string, string>();
  const said: (AgentWorkNote & { person: string })[] = [];
  const things: ServerModule = {
    manifest: { id: "agentfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, requires: [CAPABILITIES] },
    start(_context, services) {
      const registry = services.get(CAPABILITIES);
      return { capabilities: [
        { definition: { ...common, id: "agentfixture.note.create", effect: "write", acts: [{ act: "create", resource: "test.fixture", undo: "agentfixture.note.remove" }],
          description: "Makes a note and answers with its id.", input: { type: "object", required: ["text"], properties: { text: string } }, output: made },
          authorizeResult() {},
          run: ({ text }) => { const id = randomUUID(); notes.set(id, String(text)); return { id }; } },
        { definition: { ...common, id: "agentfixture.note.edit", effect: "write", acts: [{ act: "edit", resource: "test.fixture", target: "id" }],
          description: "Changes a note's text.", input: { type: "object", required: ["id", "text"], properties: { id: string, text: string } }, output: made },
          run: ({ id, text }) => { notes.set(String(id), String(text)); return { id }; } },
        { definition: { ...common, id: "agentfixture.note.remove", effect: "destructive", idempotent: true, acts: [{ act: "delete", resource: "test.fixture", target: "id" }],
          description: "Removes a note.", input: { type: "object", required: ["id"], properties: { id: string } }, output: { type: "object", properties: { removed: { type: "boolean" } } } },
          run: ({ id }) => ({ removed: notes.delete(String(id)) }) },
        { definition: { ...common, id: "agentfixture.note.send", effect: "external", acts: [{ act: "send_external", resource: "test.fixture", target: "id", reaches: ["outside"] }],
          description: "Sends a note outside the workspace.", input: { type: "object", required: ["id"], properties: { id: string } }, output: made },
          run: ({ id }) => ({ id }) },
        // What the module that runs a person's agent does: it calls as the person with their agent named, in a run's chain.
        { definition: { ...common, id: "agentfixture.agent.act", effect: "write", acts: [{ act: "run_once", resource: "test.fixture" }],
          description: "Calls a capability as the caller's own agent, in one run, and keeps a note of it.",
          input: { type: "object", required: ["agent", "run", "capability", "input"], properties: { agent: string, run: string, capability: string, input: { type: "object" }, waits: string } },
          output: { type: "object", properties: { id: string, code: string } } },
          run: async ({ agent, run, capability, input, waits }, context) => {
            const requestId = randomUUID();
            const acting = { ...context, actor: { ...context.actor, agent: { id: String(agent), name: "Mochi · agent" } }, requestId, correlationId: `copilot.run:${run}`, causationId: context.requestId };
            const note = (outcome: AgentWorkNote["outcome"], more: Partial<AgentWorkNote> = {}) => said.push({
              person: context.actor.id, id: randomUUID(), task: `copilot.run:${run}`, requestId, at: Date.now(), capability: String(capability), title: `Asked for ${capability}`, outcome, source: { kind: "routine", name: "morningBrief" }, ...more });
            try {
              const output = await registry.execute(String(capability), input, acting) as { id: string };
              note("done");
              return { id: output.id };
            } catch (error) {
              if (!isWorkspaceError(error)) throw error;
              note(waits ? "waiting" : "refused", { reason: error.message, ...(waits ? { request: String(waits) } : {}) });
              return { code: error.code };
            }
          } },
        { definition: { ...common, id: "agentfixture.agent.decide", effect: "write", acts: [{ act: "run_once", resource: "test.fixture" }],
          description: "Keeps a note of something the caller's agent decided without calling anything.",
          input: { type: "object", required: ["run", "title"], properties: { run: string, title: string } }, output: { type: "object" } },
          run: ({ run, title }, context) => {
            said.push({ person: context.actor.id, id: randomUUID(), task: `copilot.run:${run}`, at: Date.now(), title: String(title), outcome: "decided", source: { kind: "flow", name: "Weekly report" }, reason: "Not yet: the sheet is not complete." });
            return {};
          } },
      ] };
    },
  };
  const feed: ServerModule = {
    manifest: { id: "feedfixture", version: "1.0.0", platform: PLATFORM_API, testing: true, provides: [INSIDE_AGENT_FEED] },
    start(_context, services) {
      services.provide(INSIDE_AGENT_FEED, {
        work: async () => ({ state: "idle", reason: "Waiting for something to do.", ...(own ? { agent: own } : {}) }),
        rules: async () => [
          { key: "copilot.agentExternalActions", label: "Agent actions outside the workspace", value: "ask", level: "organization", locked: { level: "organization", reason: "Company policy." } },
          { key: "copilot.agentWriteActions", label: "Agent changes", value: "allowed", level: "default" },
        ],
        notes: async (_workspace, person, filter) => said.filter((note) => note.person === person && (!filter.tasks || filter.tasks.includes(note.task)) && (filter.before === undefined || note.at < filter.before))
          .sort((left, right) => right.at - left.at).slice(0, filter.limit).map(({ person: _person, ...note }) => note),
      });
      return {};
    },
  };
  return { notes, things, feed };
}

// Copilot is left out, and with it the adapter that only shows its runs.
const withoutCopilot = installed.filter((module) => module.manifest.id !== "copilot" && module.manifest.id !== "agui");

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: My agents lists a person's agents and what each did, by task, with the audit's ids (AP4)`, { timeout: 240_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const { notes, things, feed } = fixtures();
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...withoutCopilot, things, feed]);
  await api.organization("acme", "Acme");
  const admin = await api.person("root", "owner");
  assert.equal((await api.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, admin)).status, 200);
  const audit = async (filter: object): Promise<AuditRecord[]> => {
    const listed = await api.capability("admin.audit.list", filter, admin);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return listed.body;
  };

  for (const channel of ["HTTP", "MCP"] as const) await t.test(channel, async (t) => {
    const name = `ada-${channel.toLowerCase()}`;
    const ada = await api.person(name, "owner", "default", 600_000);
    // She joined the second organization later, so her session works in the first.
    await api.database.organization.putMember("acme", name, "member", "active", "test", Date.now() + 1000);
    const grace = await api.person(`grace-${channel.toLowerCase()}`, "member", "default", 600_000);
    async function invoke(id: string, input: object, headers: Headers = ada, more: Headers = {}) {
      if (channel === "HTTP") {
        const result = await api.capability(id, input, { ...headers, ...more });
        return result.status === 200 ? { value: result.body } : { error: result.body };
      }
      const { status, body } = await api.mcp("tools/call", { name: toolName(id), arguments: input }, headers);
      assert.equal(status, 200);
      assert.ok(body.result, JSON.stringify(body.error));
      return body.result.isError ? { error: body.result.structuredContent } : { value: JSON.parse(body.result.content[0].text) };
    }
    async function ok<Value>(id: string, input: object, headers?: Headers): Promise<Value> {
      const result = await invoke(id, input, headers);
      assert.equal(result.error, undefined, JSON.stringify(result.error));
      return result.value;
    }
    const tasksOf = async (input: object = {}, headers?: Headers) => (await ok<{ tasks: ActivityTask[] }>("identity.activity.list", input, headers)).tasks;

    // Ada's own agent has an account in the first organization, and she connected one assistant in each of two.
    const agent = `agent-${name}`;
    await api.database.accounts.putAgentAccount({ workspace: "default", id: agent, person: name, name: "Mochi", createdAt: Date.now(), updatedAt: Date.now() });
    const items = [kindGrant("test.fixture", "create"), kindGrant("test.fixture", "edit", "send_external"), kindGrant("identity.activity", "read")];
    const claw = await api.app(`OpenClaw ${channel}`, ada, { items });
    await api.app(`OpenClaw ${channel}`, ada, { items: [kindGrant("test.fixture", "edit")] }, "acme", claw.client);

    await t.test("the list names her own agent and each outside agent per organization, with what each may do", async () => {
      const { agents, rules } = await ok<AgentList>("identity.agent.list", {});
      const inside = agents.find((entry) => entry.kind === "inside");
      assert.deepEqual([inside?.id, inside?.name, inside?.workspace, inside?.state, inside?.work?.state], [agent, "Mochi", "default", "active", "idle"]);
      const apps = agents.filter((entry) => entry.kind === "app");
      assert.deepEqual(apps.map((entry) => [entry.id, entry.workspace, entry.workspaceName, entry.items.length]).sort(), [[claw.client, "acme", "Acme", 1], [claw.client, "default", "My organization", 3]]);
      const here = apps.find((entry) => entry.workspace === "default")!;
      assert.deepEqual(here.scopes, ["read", "write"]);
      const create = here.items.find((item) => item.acts.includes("create"))!;
      // What, on which resource, who granted it and when it ends: seven days, as she chose.
      assert.deepEqual([create.resource, create.grantedBy, create.grantedByName, create.source, create.confirm], [{ kind: "test.fixture" }, name, name, "consent", false]);
      assert.ok(create.expiresAt! > Date.now() + 6 * 86_400_000 && create.usedAt === undefined && create.revokedAt === undefined);
      // The rules that bound her agents, with the one the organization locked (decision 0042, item 5).
      assert.deepEqual(rules.map((rule) => [rule.key, rule.value, rule.level, rule.locked?.level]), [["copilot.agentExternalActions", "ask", "organization", "organization"], ["copilot.agentWriteActions", "allowed", "default", undefined]]);
      // An app is never shown which agents its person has; someone else sees none of hers.
      assert.equal((await invoke("identity.agent.list", {}, claw.headers)).error.code, "forbidden");
      assert.deepEqual((await ok<AgentList>("identity.agent.list", {}, grace)).agents, []);
    });

    let note = "";
    let brief = "";
    let created: ActivityStep;
    await t.test("an act names who started it, the agent, the capability, the resource and the grant, with the audit's ids", async () => {
      note = (await ok<{ id: string }>("agentfixture.note.create", { text: "Quote for customer A" }, claw.headers)).id;
      assert.equal((await ok<{ id: string }>("agentfixture.note.edit", { id: note, text: "Quote, revised" }, claw.headers)).id, note);
      const tasks = await tasksOf();
      // Two calls that belong to no chain are two tasks; the list it was refused above is a third, and says so.
      assert.deepEqual(tasks.map((entry) => [entry.steps[0].capability, entry.state]), [["agentfixture.note.edit", "done"], ["agentfixture.note.create", "done"], ["identity.agent.list", "refused"]]);
      const [edited, task] = tasks;
      assert.deepEqual([task.startedBy, task.agent, task.for, task.from, task.state, task.workspace],
        [{ id: name, name, kind: "person" }, { kind: "app", id: claw.client, name: `OpenClaw ${channel}` }, "person", { kind: channel.toLowerCase() }, "done", "default"]);
      [created] = task.steps;
      const here = (await ok<AgentList>("identity.agent.list", {})).agents.find((entry) => entry.kind === "app" && entry.workspace === "default")!;
      const item = here.items.find((each) => each.acts.includes("create"))!;
      assert.deepEqual([created.capability, created.title, created.acts, created.outcome, created.resource, created.grant, created.attempts, created.channel], [
        "agentfixture.note.create", "Makes a note and answers with its id.", [{ act: "create", resource: "test.fixture" }], "done",
        { workspace: "default", type: "test.fixture", id: note }, { id: here.grant, items: [item.id] }, 1, channel.toLowerCase(),
      ]);
      assert.ok(item.usedAt, "the item says when it was last used");
      // Undo is offered where the capability declares one, and only there.
      assert.deepEqual(created.undo, { available: true, capability: "agentfixture.note.remove" });
      assert.deepEqual([edited.steps[0].undo.available, edited.steps[0].resource?.id], [false, note]);
      assert.equal((await invoke("identity.activity.undo", { operation: edited.steps[0].operation })).error.code, "unsupported");

      // The administrators' audit shows the same task, the same operation and the same grant (AGP-044).
      const records = await audit({ operation: created.operation });
      assert.deepEqual(records.map((record) => [record.id, record.task, record.operationId, record.delegation?.grant, record.grantItems, record.capability]),
        [[created.id, task.id, created.operation, here.grant, [item.id], "agentfixture.note.create"]]);
      assert.deepEqual((await audit({ task: task.id })).map((record) => record.id), created.records);
      assert.deepEqual((await audit({ grant: here.grant, agent: claw.client })).map((record) => record.operationId), tasks.map((entry) => entry.steps[0].operation));
      // One task alone, by its id; someone else finds nothing under it.
      assert.deepEqual((await tasksOf({ task: task.id })).map((entry) => entry.steps.map((step) => step.id)), [[created.id]]);
      assert.equal((await invoke("identity.activity.list", { task: task.id }, grace)).error.code, "not_found");
      assert.deepEqual(await tasksOf({}, grace), []);
    });

    await t.test("a retry of one act is one operation recorded twice, and a second act is another task", async () => {
      const key = { "idempotency-key": `quote-${channel}` };
      const first = await api.capability("agentfixture.note.create", { text: "Sent once" }, { ...claw.headers, ...key });
      const again = await api.capability("agentfixture.note.create", { text: "Sent once" }, { ...claw.headers, ...key });
      assert.deepEqual([first.status, again.status, again.body.id], [200, 200, first.body.id]);
      const second = await api.capability("agentfixture.note.create", { text: "Sent once" }, claw.headers);
      assert.notEqual(second.body.id, first.body.id);
      const [other, retried] = await tasksOf({ agent: claw.client, limit: 2 });
      assert.deepEqual([retried.steps.length, retried.steps[0].attempts, retried.steps[0].records.length, retried.steps[0].resource?.id], [1, 2, 2, first.body.id]);
      assert.equal(retried.id, retried.steps[0].operation, "a lone call its caller keyed is a task named by its operation");
      assert.deepEqual([other.steps[0].attempts, other.steps[0].resource?.id], [1, second.body.id]);
      assert.notEqual(other.id, retried.id);
      assert.equal((await audit({ operation: retried.steps[0].operation })).length, 2, "the audit holds both records of the one act");
    });

    await t.test("one item taken back refuses the agent's next call, and the activity says so; the other item still holds", async () => {
      const here = (await ok<AgentList>("identity.agent.list", {})).agents.find((entry) => entry.kind === "app" && entry.workspace === "default")!;
      const item = here.items.find((each) => each.acts.includes("create"))!;
      assert.deepEqual(await ok("identity.app.grant.revoke", { id: item.id }), { revoked: true });
      const refusal = await invoke("agentfixture.note.create", { text: "After" }, claw.headers);
      assert.deepEqual([refusal.error?.code, refusal.error?.detail?.resolution], ["forbidden", "approve_yourself"]);
      assert.equal((await ok<{ id: string }>("agentfixture.note.edit", { id: note, text: "Still allowed" }, claw.headers)).id, note);
      const [edited, refused] = await tasksOf({ limit: 2 });
      assert.deepEqual([refused.state, refused.steps[0].outcome, refused.steps[0].code, refused.steps[0].resolution, refused.steps[0].undo.available], ["refused", "refused", "forbidden", "approve_yourself", false]);
      assert.equal(edited.steps[0].outcome, "done");
      // The item stays in the list, taken back, and what it allowed before stays in the activity.
      const after = (await ok<AgentList>("identity.agent.list", {})).agents.find((entry) => entry.grant === here.grant)!;
      assert.ok(after.items.find((each) => each.id === item.id)?.revokedAt);
      assert.ok((await tasksOf()).some((task) => task.steps.some((step) => step.id === created.id)));
    });

    await t.test("an app reads what it did for its person, and nothing of her other agents", async () => {
      const run = `r-${channel}`;
      brief = (await ok<{ id: string }>("agentfixture.agent.act", { agent, run, capability: "agentfixture.note.create", input: { text: "Brief" } })).id;
      assert.ok(brief);
      const seen = await tasksOf({}, claw.headers);
      assert.ok(seen.length >= 4 && seen.every((task) => task.agent.id === claw.client));
      // It cannot undo for her, nor name another agent to read.
      assert.equal((await invoke("identity.activity.undo", { operation: created.operation }, claw.headers)).error.code, "forbidden");
      assert.ok((await tasksOf({ agent }, claw.headers)).every((task) => task.agent.id === claw.client));
    });

    await t.test("her own agent's run is one task: what it did, what waits for her, and what it decided without a call", async () => {
      const run = `r-${channel}`;
      assert.deepEqual(await ok("agentfixture.agent.act", { agent, run, capability: "agentfixture.note.send", input: { id: brief }, waits: "proposal-1" }), { code: "forbidden" });
      await ok("agentfixture.agent.decide", { run, title: "Decided whether Weekly report runs" });
      const [task] = await tasksOf({ agent });
      assert.deepEqual([task.id, task.agent, task.for, task.from, task.state], [`copilot.run:${run}`, { kind: "inside", id: agent, name: "Mochi · agent" }, "person", { kind: "flow", name: "Weekly report" }, "waiting"]);
      const [did, sent, decided] = task.steps;
      assert.deepEqual([did.outcome, did.grant, did.resource?.id, did.undo.available], ["done", undefined, brief, true]);
      // What its rules ask first waits for her, with the request to decide: deciding it is not done here.
      // Since AP3's step 6 the request is the request service's own, which the activity names over what the run noted.
      assert.deepEqual([sent.outcome, sent.code, sent.resolution, sent.rule, sent.reaches], ["waiting", "forbidden", "approve_yourself", { key: "external", level: "default" }, ["outside"]]);
      assert.match(String(sent.request), /^[0-9a-f-]{36}$/);
      assert.deepEqual([decided.outcome, decided.capability, decided.reason, decided.records], ["decided", undefined, "Not yet: the sheet is not complete.", []]);
      // The audit names the run as the task of both calls.
      assert.deepEqual((await audit({ task: task.id })).map((record) => record.operationId).reverse(), [did.operation, sent.operation]);
    });

    await t.test("she undoes what an agent made, once, by the undo its capability declares", async () => {
      assert.ok(notes.has(note));
      const undone = await ok<ActivityStep>("identity.activity.undo", { operation: created.operation });
      assert.deepEqual([undone.undo.available, undone.undo.capability, typeof undone.undo.undoneAt], [false, "agentfixture.note.remove", "number"]);
      assert.equal(notes.has(note), false, "the inverse ran");
      const [again] = (await tasksOf({ task: (await audit({ operation: created.operation }))[0].task! }))[0].steps;
      assert.deepEqual([again.outcome, again.undo.available, typeof again.undo.undoneAt], ["done", false, "number"]);
      assert.equal((await invoke("identity.activity.undo", { operation: created.operation })).error.code, "conflict");
      assert.equal((await invoke("identity.activity.undo", { operation: created.operation }, grace)).error.code, "not_found", "nobody undoes another's agent's act");
      // The undoing is hers, recorded as hers, and told as an event.
      const [record] = await audit({ capability: "identity.activity.undo", actor: name, outcome: "done" });
      assert.deepEqual([record.operation?.undoes, record.delegation, record.actor.agent], [created.operation, undefined, undefined]);
      const events = (await api.capability("admin.event.list", { type: "identity.activity.undone" }, admin)).body as { data: { operation: string; by: string } }[];
      assert.ok(events.some((event) => event.data.operation === created.operation && event.data.by === "agentfixture.note.remove"));
    });

    await t.test("she pauses her own agent and resumes it; its history stays readable", async () => {
      const before = (await tasksOf({ agent })).length;
      assert.deepEqual([(await ok<{ state: string; pausedAt?: number }>("identity.agent.pause", {})).state], ["paused"]);
      const paused = (await ok<AgentList>("identity.agent.list", {})).agents.find((entry) => entry.kind === "inside")!;
      assert.deepEqual([paused.state, typeof paused.pausedAt], ["paused", "number"]);
      assert.equal((await tasksOf({ agent })).length, before);
      assert.equal((await ok<{ state: string }>("identity.agent.pause", {})).state, "paused", "pausing twice changes nothing");
      assert.equal((await ok<{ state: string }>("identity.agent.resume", {})).state, "active");
      const events = async (type: string) => ((await api.capability("admin.event.list", { type }, admin)).body as { data: { agent: string } }[]).filter((event) => event.data.agent === agent).length;
      assert.deepEqual([await events("identity.agent.paused"), await events("identity.agent.resumed")], [1, 1]);
      // An app does not pause its person's agent, and someone with no agent has none to pause.
      assert.equal((await invoke("identity.agent.pause", {}, claw.headers)).error.code, "forbidden");
      assert.equal((await invoke("identity.agent.pause", {}, grace)).error.code, "not_found");
    });

    await t.test("a service account's activity is seen by the administrators who manage it", async () => {
      const account = (await api.capability("identity.serviceaccount.create", { name: `Report robot ${channel}`, purpose: "Makes the weekly report", responsible: name }, ada)).body;
      assert.ok(account.credential?.secret, "the secret is answered once");
      const id = account.account.id as string;
      const signedIn = await api.token({ grant_type: "client_credentials", client_id: id, client_secret: account.credential.secret });
      assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
      const robot = bearer(signedIn.body.access_token);
      const report = (await ok<{ id: string }>("agentfixture.note.create", { text: "Weekly report" }, robot)).id;
      const { tasks } = await ok<{ tasks: ActivityTask[] }>("identity.serviceaccount.activity.list", { account: id });
      // What it did, and before that its signing in, which identity records itself.
      assert.deepEqual(tasks.map((task) => [task.for, task.agent.kind, task.agent.id, task.startedBy.kind, task.steps[0].capability, task.steps[0].outcome]),
        [["organization", "service", id, "service", "agentfixture.note.create", "done"], ["organization", "service", id, "service", "identity.serviceaccount.token", "done"]]);
      assert.equal(tasks[0].steps[0].resource?.id, report);
      assert.equal((await audit({ operation: tasks[0].steps[0].operation }))[0].id, tasks[0].steps[0].id);
      const refused = await invoke("identity.serviceaccount.activity.list", { account: id }, grace);
      assert.deepEqual([refused.error?.code, refused.error?.detail?.resolution], ["forbidden", "ask_admin"]);
      assert.equal((await invoke("identity.serviceaccount.activity.list", { account: name })).error.code, "not_found", "a person is no service account");
      // The account reads its own, as a program reads its activity.
      assert.deepEqual((await tasksOf({}, robot)).map((task) => task.id), tasks.map((task) => task.id));
    });
  });
});

test("My agents works with no module that runs an inside agent: the outside agents, and the rules nobody set (AGP-040)", async (t) => {
  const { things } = fixtures();
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1" }, [...withoutCopilot, things]);
  const ada = await api.person("ada", "owner");
  const claw = await api.app("OpenClaw", ada, { items: [kindGrant("test.fixture", "create")] });
  const made = await api.capability("agentfixture.note.create", { text: "A sheet" }, claw.headers);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const { agents, rules } = (await api.capability("identity.agent.list", {}, ada)).body as AgentList;
  assert.deepEqual(agents.map((entry) => [entry.kind, entry.name, entry.items.length]), [["app", "OpenClaw", 1]]);
  assert.deepEqual(rules.map((rule) => [rule.key, rule.value, rule.level]), [["none", "allowed", "default"], ["write", "allowed", "default"], ["external", "ask", "default"], ["destructive", "ask", "default"]]);
  const { tasks } = (await api.capability("identity.activity.list", {}, ada)).body as { tasks: ActivityTask[] };
  assert.deepEqual(tasks.map((task) => [task.agent.name, task.from.kind, task.steps[0].capability, task.steps[0].resource?.id]), [["OpenClaw", "http", "agentfixture.note.create", made.body.id]]);
  // No model was called: nothing here has one to call.
  assert.equal((await api.capability("identity.agent.pause", {}, ada)).status, 404, "she has no agent of her own here");
});

test("a person's tasks are listed in pages, each task once, the latest first", async (t) => {
  const { things } = fixtures();
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1" }, [...withoutCopilot, things]);
  const ada = await api.person("ada", "owner");
  const claw = await api.app("OpenClaw", ada, { items: [kindGrant("test.fixture", "create", "edit")] });
  const ids: string[] = [];
  for (let index = 0; index < 5; index++) ids.push((await api.capability("agentfixture.note.create", { text: `Note ${index}` }, claw.headers)).body.id);
  // A later call in an earlier task does not show that task a second time on a later page.
  const page = async (input: object) => (await api.capability("identity.activity.list", input, ada)).body as { tasks: ActivityTask[]; next?: string };
  const first = await page({ limit: 2 });
  assert.deepEqual(first.tasks.map((task) => task.steps[0].resource?.id), [ids[4], ids[3]]);
  assert.ok(first.next);
  const second = await page({ limit: 2, before: first.next });
  assert.deepEqual(second.tasks.map((task) => task.steps[0].resource?.id), [ids[2], ids[1]]);
  const third = await page({ limit: 2, before: second.next });
  assert.deepEqual([third.tasks.map((task) => task.steps[0].resource?.id), third.next], [[ids[0]], undefined]);
});

test("in a workspace without accounts, the one person sees their own agent, what it did, and undoes it (AGP-040)", async (t) => {
  const { notes, things, feed } = fixtures({ id: "local-agent", name: "Mochi" });
  const api = await accountsServer(t, { WORKSPACE_AUTH: "local", WORKSPACE_TESTING: "1" }, [...withoutCopilot, things, feed]);
  const call = async <Value>(id: string, input: object = {}) => {
    const answer = await api.capability(id, input, {});
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as Value;
  };
  // Nothing signs in here, and identity's accounts are not loaded: My agents is served all the same.
  const modules = await call<{ id: string; state: string }[]>("workspace.module.list");
  assert.equal(modules.find((module) => module.id === "identity")?.state, "running");
  const { id } = await call<{ id: string }>("agentfixture.agent.act", { agent: "local-agent", run: "r1", capability: "agentfixture.note.create", input: { text: "Brief" } });
  const { agents, rules } = await call<AgentList>("identity.agent.list");
  // The agent is the one its module says is there; with no account of it kept, it cannot be paused here.
  assert.deepEqual(agents.map((entry) => [entry.kind, entry.id, entry.name, entry.workspace, entry.state, entry.pausable, entry.work?.state]), [["inside", "local-agent", "Mochi", "default", "active", undefined, "idle"]]);
  assert.equal(rules.length, 2);
  assert.equal((await api.capability("identity.agent.pause", {}, {})).status, 404);
  const { tasks: [task] } = await call<{ tasks: ActivityTask[] }>("identity.activity.list");
  assert.deepEqual([task.id, task.agent.kind, task.agent.id, task.from, task.steps[0].outcome, task.steps[0].resource?.id, task.steps[0].undo.available],
    ["copilot.run:r1", "inside", "local-agent", { kind: "routine", name: "morningBrief" }, "done", id, true]);
  await call("identity.activity.undo", { operation: task.steps[0].operation });
  assert.equal(notes.has(id), false);
  const { tasks: [after] } = await call<{ tasks: ActivityTask[] }>("identity.activity.list", { task: task.id });
  assert.equal(typeof after.steps[0].undo.undoneAt, "number");
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: My agents lists every organization's agents, each under its name, and its activity is the organization's (AGP-040)`, { timeout: 120_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const { things } = fixtures();
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) }, [...withoutCopilot, things]);
  await api.organization("acme", "Acme");
  const hedy = await api.person("hedy", "owner", "default", 600_000);
  await api.database.organization.putMember("acme", "hedy", "member", "active", "test", Date.now() + 1000);
  const work = async (workspace: string) => assert.equal((await api.call("PUT", "/workspace-api/session/workspace", { workspace }, hedy)).status, 200);
  const organizationItem = (id: string) => ({ ...kindGrant("organization.organization", "read"), resource: { kind: "organization.organization", id } });
  // The same app, connected in each organization, with an item on that organization itself and one to make notes.
  const first = await api.app("Notes app", hedy, { items: [organizationItem("default"), kindGrant("test.fixture", "create")] });
  const second = await api.app("Notes app", hedy, { items: [organizationItem("acme"), kindGrant("test.fixture", "create")] }, "acme", first.client);
  assert.equal((await api.capability("agentfixture.note.create", { text: "In the first" }, first.headers)).status, 200);
  assert.equal((await api.capability("agentfixture.note.create", { text: "In Acme" }, second.headers)).status, 200);

  for (const [channel, call] of [["HTTP", (id: string, input: object) => api.capability(id, input, hedy).then((answer) => answer.body)],
    ["MCP", (id: string, input: object) => api.mcp("tools/call", { name: toolName(id), arguments: input }, hedy).then((answer) => JSON.parse(answer.body.result.content[0].text))]] as const) {
    await work("default");
    const { agents } = await call("identity.agent.list", {}) as AgentList;
    const apps = agents.filter((entry) => entry.kind === "app").sort((left, right) => left.workspace.localeCompare(right.workspace));
    // Both organizations' grants, each under its organization's name, whichever the session works in.
    assert.deepEqual(apps.map((entry) => [entry.workspace, entry.workspaceName, entry.items.length]), [["acme", "Acme", 2], ["default", "My organization", 2]], channel);
    // An item on an organization she belongs to is named by the organization's name, in either organization.
    assert.deepEqual(apps.map((entry) => entry.items.find((item) => item.resource.kind === "organization.organization")?.resourceName), ["Acme", "My organization"], channel);
    // Activity is the organization's she works in, and the other's once she works there.
    const texts = async () => ((await call("identity.activity.list", {})) as { tasks: ActivityTask[] }).tasks.map((task) => [task.workspace, task.agent.name]);
    assert.deepEqual(await texts(), [["default", "Notes app"]], channel);
    await work("acme");
    assert.deepEqual(await texts(), [["acme", "Notes app"]], channel);
    assert.equal(((await call("identity.agent.list", {})) as AgentList).agents.filter((entry) => entry.kind === "app").length, 2, channel);
  }
});
