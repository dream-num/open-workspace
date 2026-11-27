import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { serviceAccountCapabilities, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import type { MentionTask } from "@open-workspace/core/mention-task";
import type { TaskReach } from "@open-workspace/core/task";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MENTION_TASK_RECORD, TASK_BEARER } from "@open-workspace/server-core/task-credentials";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { withoutTaskProviders } from "./task-stand-in.testing.ts";
import { accountsServer, almostNothing, bearer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": agent admission", async t => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  let tasks: Tasks;
  let effects = 0;
  const records = new Set(["other-thread"]);
  const attempted = new Set<string>();
  const credentials = new Map<string, { task: string; grant: string; reach: TaskReach; record?: Partial<MentionTask> }>();
  const fixture: ServerModule = {
    manifest: { id: "apfixture", platform: 1, version: "1", requires: [CAPABILITIES, TASKS, AUTHORIZATION, IDENTITY], provides: [TASK_BEARER, MENTION_TASK_RECORD] },
    start(_context, services) {
      const registry = services.get(CAPABILITIES);
      tasks = services.get(TASKS);
      const identity = services.get(IDENTITY);
      services.provide(TASK_BEARER, async request => {
        const token = request.headers.authorization?.split(" ")[1];
        const credential = token && credentials.get(token);
        if (!credential) return;
        const principal = await identity.delegation!(credential.grant, { id: "member", name: "member" });
        if (principal?.via) return { ...principal, via: { ...principal.via, task: credential.task } };
      });
      services.provide(MENTION_TASK_RECORD, async (workspace, task) => {
        const record = [...credentials.values()].find(entry => entry.task === task);
        if (!record) return;
        const principal = await identity.delegation!(record.grant, { id: "member", name: "member" });
        if (!principal?.via || principal.workspace?.id !== workspace) return;
        return { id: task, workspace, connector: principal.via.client, author: principal.user.id, conversation: "room", thread: "thread",
          message: "mention", state: "running", files: record.reach.targets.map(target => target.id), reach: record.reach, ...record.record } as MentionTask;
      });
      services.get(AUTHORIZATION).register({
        type: "models.use",
        resolve: async (_workspace, ids) => new Map(ids.filter(id => id === "apfixture.summary").map(id => [id, { owner: "member", parents: [] }])),
      });
      tasks.defineQueue({ name: "apfixture", concurrency: 1, timeoutMs: 30_000, maxWaiting: 10, maxWaitingPerOrganization: 10, organizationShare: 1 });
      tasks.define({ kind: "apfixture.delivery.start", queue: "apfixture", description: "Queue a send for this admitted delivery.",
        async run({ id }: { id: string }, { context }) {
          return (await tasks.enqueue("apfixture.delivery.send", { id, part: "answer" }, context)).id;
        },
      });
      tasks.define({ kind: "apfixture.delivery.send", queue: "apfixture", description: "Send the next part of this delivery.",
        async run({ id, part }: { id: string; part: string }, { context, task }) {
          const read = await registry.check("apfixture.record.read", { id }, context);
          assert.equal(read.refusal?.code, "forbidden", "the same receipt only covers the act actually spent");
          const other = await registry.check("apfixture.delivery.reply", { id: "other-thread", part }, context);
          assert.equal(other.refusal?.code, "forbidden", "a kind-wide item cannot move a spent reply to another thread");
          const sent = await registry.execute("apfixture.delivery.reply", { id, part }, context);
          if (part !== "answer") {
            const next = await tasks.enqueue("apfixture.delivery.send", { id, part: part === "queued" ? "running" : "answer" }, context, { parent: task.id });
            return { sent, next: next.id };
          }
          return { sent };
        },
      });
      return { capabilities: [{
        definition: {
          id: "apfixture.delivery.admit", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "inline", idempotent: true,
          description: "Hand a verified delivery to its worker.", channels: ["http", "mcp"], requires: { scopes: ["write"] },
          acts: [{ act: "reply", resource: "test.fixture", target: "id" }],
          input: { type: "object", required: ["id"], properties: { id: { type: "string" } } }, output: { type: "string" },
        },
        resources({ id }, context) {
          if (context.actor.id !== "member" || !records.has(String(id))) throw new WorkspaceError("not_found", "No such fixture record.");
          return { targets: [{ workspace: context.workspace, type: "test.fixture", id: String(id) }], uses: [] };
        },
        async run({ id }, context) {
          return (await tasks.enqueue("apfixture.delivery.start", { id }, context)).id;
        },
      }, {
        definition: {
          id: "apfixture.delivery.reply", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "task", idempotent: false,
          description: "Reply to the admitted delivery.", channels: ["http", "mcp", "automation"], requires: { scopes: ["write"] },
          acts: [{ act: "reply", resource: "test.fixture" }],
          input: { type: "object", required: ["id"], properties: { id: { type: "string" }, delivery: { type: "string" }, part: { type: "string" } } }, output: { type: "string" },
        },
        resources(input, context) {
          if (context.actor.id !== "member" || !records.has(String(input.id))) throw new WorkspaceError("not_found", "No such fixture record.");
          return { targets: [{ workspace: context.workspace, type: "test.fixture", id: String(input.id) }], uses: [] };
        },
        async run({ id, part }, context) {
          if (part) return part;
          return (await tasks.enqueue("apfixture.delivery.send", { id, part: "queued" }, context, { parent: context.taskId })).id;
        },
      }, {
        definition: {
          id: "apfixture.file.process", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "task", idempotent: false,
          description: "Processes a file as the caller.", channels: ["http", "mcp"], requires: { scopes: ["write"] },
          acts: [{ act: "edit", resource: "drive.file" }],
          input: { type: "object", required: ["id"], properties: { id: { type: "string" }, thenRead: { type: "string" }, retry: { type: "boolean" } } }, output: { type: "number" },
        },
        resources: (input, context) => [{ resource: { workspace: context.workspace, type: "drive.file", id: String(input.id) }, action: "edit" }],
        async run(input, context) {
          if (input.retry && context.taskId && !attempted.has(context.taskId)) {
            attempted.add(context.taskId);
            const other = await registry.check("apfixture.file.process", { id: input.id }, context);
            assert.equal(other.refusal?.code, "forbidden", "the receipt cannot authorize a different input in the same task");
            throw new WorkspaceError("conflict", "Retry the operation.");
          }
          if (input.thenRead) await registry.execute("drive.file.read", { id: input.thenRead }, context);
          return ++effects;
        },
      }, {
        definition: {
          id: "apfixture.file.summarize", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "inline", idempotent: false,
          description: "Summarizes input for a file and optionally shares the result.", channels: ["http", "mcp"], requires: { scopes: ["write"] },
          acts: [{ act: "read", resource: "office.input" }, { act: "edit", resource: "drive.file" }, { act: "spend", resource: "models.use" },
            { act: "share", resource: "drive.file", when: "share" }],
          input: { type: "object", required: ["id"], properties: { id: { type: "string" }, share: { anyOf: [{ type: "boolean" }, { type: "null" }, { type: "array", items: { type: "string" } }] } } }, output: { type: "object", properties: { summarized: { type: "boolean" } } },
        },
        resources: (input, { workspace }) => [{ resource: { workspace, type: "drive.file", id: String(input.id) }, action: "edit" },
          { resource: { workspace, type: "models.use", id: "apfixture.summary" }, action: "read" }],
        run: () => ({ summarized: true }),
      }, {
        definition: {
          id: "apfixture.record.copy", module: "apfixture", version: 1, kind: "command", effect: "write", execution: "task", idempotent: false,
          description: "Copy a fixture record to a destination.", channels: ["http", "mcp"], requires: { scopes: ["write"] },
          acts: [{ act: "read", resource: "test.fixture", target: "source" }, { act: "edit", resource: "test.fixture", target: "destination" }],
          input: { type: "object", required: ["source"], properties: { source: { type: "string" }, destination: { type: "string" } } }, output: { type: "string" },
        },
        resources({ source, destination }, context) {
          if (context.actor.id !== "member" || !records.has(String(source)) || (destination && !records.has(String(destination)))) {
            throw new WorkspaceError("not_found", "No such fixture record.");
          }
          return [];
        },
        run: ({ destination }) => destination ?? "collection",
      }, {
        definition: {
          id: "apfixture.record.read", module: "apfixture", version: 1, kind: "query", effect: "none", execution: "inline", idempotent: true,
          description: "Reads a stored fixture record whose module supplies no resolver.", channels: ["http", "mcp", "automation"], requires: { scopes: ["read"] },
          acts: [{ act: "read", resource: "test.fixture", target: "id" }],
          input: { type: "object", properties: { id: { type: "string" } } },
          output: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        },
        resources(input, context) {
          if (context.actor.id !== "member" || (input.id && !records.has(String(input.id)))) throw new WorkspaceError("not_found", "No such fixture record.");
          return [];
        },
        run: input => ({ id: input.id ?? "all" }),
      }] };
    },
  };
  try {
    const api = await accountsServer(t, {
      WORKSPACE_DATABASE: engine, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
      WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,copilot,apfixture",
    }, [...installed, fixture], { accounts: withoutTaskProviders });
    const owner = await api.person("owner", "owner", "default", 600_000);
    const member = await api.person("member", "member", "default", 600_000);
    const app = await api.app("Reader", member, almostNothing);
    assert.ok(app.tokens.access_token, "the device flow issued the reader's token");
    const grant = (await api.database.apps.grantsOf("member"))[0].grant.id;
    const make = async (name: string, who: Headers, folder?: string) => {
      const response = await api.capability("drive.folder.create", { name, folder }, who);
      assert.equal(response.status, 200);
      return response.body.id as string;
    };
    const file = async (name: string, who: Headers, folder?: string) => {
      const response = await api.capability("office.document.create", { kind: "sheet", name, folder }, who);
      assert.equal(response.status, 200);
      return response.body.id as string;
    };
    const add = async (resource: string | undefined, act = "read", kind = "drive.file", once = false) => {
      const id = randomUUID();
      await api.database.apps.putGrantItem({ id, grant, acts: [act], resource: { kind, id: resource },
        source: "consent", confirm: false, createdAt: Date.now(), grantedBy: "member" }, once);
      return id;
    };
    const setting = async (key: string, value: unknown, expectedVersion = 0) => {
      assert.equal((await api.capability("admin.setting.change", { key, value, expectedVersion }, owner)).status, 200);
    };
    await setting("workspace.mcpAdministration", true);
    for (const channel of ["http", "mcp"] as const) {
      const call = async (id: string, input: object, who = app.headers) => {
        if (channel === "http") {
          const response = await api.capability(id, input, who);
          return { ok: response.status === 200, value: typeof response.body === "string" ? JSON.parse(response.body) : response.body };
        }
        const response = await api.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who, "/workspace-api/mcp?toolsets=organization");
        if (response.status !== 200) return { ok: false, value: response.body.error?.data };
        const result = response.body.result;
        if (result.isError) return { ok: false, value: result.structuredContent };
        let value = result.content[0].text;
        try { value = JSON.parse(value); } catch { /* A file may answer with text. */ }
        return { ok: true, value };
      };
      const refuses = async (id: string, input: object, code: string, resolution: string, who = app.headers) => {
        const { ok, value } = await call(id, input, who);
        assert.equal(ok, false);
        assert.deepEqual([value?.code, value?.detail?.resolution], [code, resolution]);
        return value.detail;
      };
      const scenario = (name: string, run: () => Promise<void>) => t.test(channel + ": " + name, run);

      await scenario("an exact or kind-wide item covers a resource without a resolver (AGP-011)", async () => {
        const id = randomUUID();
        records.add(id);
        const read = "apfixture.record.read";
        assert.deepEqual((await call(read, { id }, member)).value, { id });
        await add(await make("Folder", member));
        assert.equal((await refuses(read, { id }, "forbidden", "approve_yourself")).act, "read");
        await add(randomUUID(), "read", "test.fixture");
        assert.equal((await refuses(read, { id }, "forbidden", "approve_yourself")).act, "read");
        await add(id, "read", "test.fixture");
        assert.deepEqual((await call(read, { id })).value, { id });
        assert.equal((await refuses(read, {}, "forbidden", "approve_yourself")).act, "read");
        const wide = await add(undefined, "read", "test.fixture");
        try {
          const another = randomUUID();
          records.add(another);
          assert.deepEqual((await call(read, { id: another })).value, { id: another });
          assert.deepEqual((await call(read, {})).value, { id: "all" });
        } finally { await api.database.apps.revokeGrantItem(wide, Date.now()); }
      });
      await scenario("a queue rechecks each declared act on its own target", async () => {
        const source = randomUUID();
        const destination = randomUUID();
        records.add(source);
        records.add(destination);
        await add(source, "read", "test.fixture");
        await add(destination, "edit", "test.fixture");
        const copy = "apfixture.record.copy";
        assert.equal((await refuses(copy, { source }, "forbidden", "approve_yourself")).act, "edit");
        assert.equal((await refuses(copy, { source: destination, destination: source }, "forbidden", "approve_yourself")).act, "read");
        const queued = await call(copy, { source, destination });
        assert.equal(queued.ok, true, queued.value?.message);
        await tasks.tick();
        await tasks.idle();
        const done = await tasks.get(queued.value.id);
        assert.equal(done?.state, "done", JSON.stringify(done?.error));
        assert.equal(done.output, destination);
      });
      await scenario("a task credential reads only its recorded file with its recorded items and identifies the task in the audit (AGP-071)", async () => {
        const inside = await file("Task file", member);
        const outside = await file("Other readable file", member);
        const item = await add(inside);
        const edit = await add(inside, "edit");
        await add(outside);
        const read = "drive.file.read";
        assert.equal((await call(read, { id: outside }, member)).ok, true);
        assert.equal((await call(read, { id: outside })).ok, true);
        const task = randomUUID();
        const token = randomUUID();
        const target = { workspace: "default", type: "drive.file", id: inside };
        credentials.set(token, { task, grant, reach: { capability: read, channel, targets: [target], uses: [{ resource: target, action: "read" }], acts: [{ act: "read", resource: "drive.file" }], items: [item, edit] } });
        const headers = bearer(token);
        if (channel === "mcp") {
          const hello = await api.mcp("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "Connector", version: "1" } }, headers);
          assert.equal(hello.body.result.serverInfo.name, "open-workspace");
          assert.ok(Array.isArray((await api.mcp("tools/list", {}, headers)).body.result.tools));
        }
        assert.equal((await api.call("GET", "/workspace-api/files", undefined, headers)).status, 401);
        const result = await call(read, { id: inside }, headers);
        assert.equal(result.ok, true, result.value?.message);
        await refuses(read, { id: outside }, "forbidden", "approve_yourself", headers);
        await refuses("drive.file.update", { id: inside, name: "Changed" }, "forbidden", "approve_yourself", headers);
        await api.database.apps.revokeGrantItem(item, Date.now());
        await add(inside);
        await refuses(read, { id: inside }, "forbidden", "approve_yourself", headers);
        const audit = await api.capability("admin.audit.list", { capability: read }, owner);
        assert.equal(audit.status, 200);
        const entries = (audit.body as { taskId?: string; actor: { id: string }; outcome: string }[]).filter(row => row.taskId === task);
        assert.deepEqual(entries.map(row => row.outcome).sort(), ["done", "forbidden", "forbidden"]);
        assert.ok(entries.every(row => row.actor.id === "member"));
      });
      await scenario("a task credential is held to its live task, its author, its connector and a resource the call names (AGP-071, AGP-084)", async () => {
        const inside = await file("Held task file", member);
        const item = await add(inside);
        const edit = await add(inside, "edit");
        const read = "drive.file.read";
        const target = { workspace: "default", type: "drive.file", id: inside };
        const reading: TaskReach = { capability: read, channel, targets: [target], uses: [{ resource: target, action: "read" }], acts: [{ act: "read", resource: "drive.file" }], items: [item] };
        const issue = (record?: Partial<MentionTask>, reach = reading) => {
          const [task, token] = [randomUUID(), randomUUID()];
          credentials.set(token, { task, grant, reach, ...(record && { record }) });
          return { task, headers: bearer(token) };
        };
        const outside = () => "The call is outside this task's recorded reach.";
        const live = issue();
        assert.equal((await call(read, { id: inside }, live.headers)).ok, true);
        // A call that names no resource is outside every reach, whatever the person's items allow.
        const listing = await add(undefined, "reach");
        assert.equal((await call("drive.file.list", {}, app.headers)).ok, true);
        for (const [id, input] of [["drive.file.list", {}], ["drive.file.search", { query: "Held" }]] as const) {
          const refusal = await call(id, input, live.headers);
          assert.deepEqual([refusal.value?.code, refusal.value?.detail?.resolution, refusal.value?.message], ["forbidden", "approve_yourself", outside()], id);
        }
        // A task that ended, or that waits for its grant, reads nothing; one that waits for an answer goes on.
        for (const state of ["completed", "failed", "cancelled"] as const) await refuses(read, { id: inside }, "forbidden", "approve_yourself", issue({ state }).headers);
        await refuses(read, { id: inside }, "forbidden", "approve_yourself", issue({ state: "waiting_for_input", waitReason: "grant" }).headers);
        assert.equal((await call(read, { id: inside }, issue({ state: "waiting_for_input", waitReason: "input" }).headers)).ok, true);
        // The record must be this person's, through this connector, in this organization, and of this task.
        for (const record of [{ author: "owner" }, { connector: "another-connector" }, { workspace: "elsewhere" }, { id: randomUUID() }]) {
          await refuses(read, { id: inside }, "forbidden", "approve_yourself", issue(record).headers);
        }
        // It starts no queued work, which would outlive the task it is bound to.
        const editing: TaskReach = { capability: "apfixture.file.process", channel, targets: [target], uses: [{ resource: target, action: "edit" }], acts: [{ act: "edit", resource: "drive.file" }], items: [edit] };
        const before = effects;
        await refuses("apfixture.file.process", { id: inside }, "forbidden", "approve_yourself", issue(undefined, editing).headers);
        await tasks.tick();
        await tasks.idle();
        assert.equal(effects, before);
        // Each refusal is in the audit under its task.
        const audit = await api.capability("admin.audit.list", { capability: "drive.file.list", limit: 200 }, owner);
        assert.deepEqual((audit.body as { taskId?: string; outcome: string }[]).filter(row => row.taskId === live.task).map(row => row.outcome), ["forbidden"]);
        await api.database.apps.revokeGrantItem(listing, Date.now());
      });
      await scenario("sign in after a missing or lapsed token (AGP-AT-06)", async () => {
        await refuses("drive.file.read", { id: "unknown" }, "unauthenticated", "sign_in", bearer("expired"));
      });
      await scenario("ask the resource owner before asking for consent (AGP-AT-06)", async () => {
        const other = await file("Private", owner);
        for (const read of ["drive.file.read", "drive.access.explain", "office.sheet.read"]) {
          assert.equal((await call(read, { id: other })).value.code, "not_found", read);
        }
        assert.equal((await api.capability("drive.access.grant", { id: other, subject: { kind: "user", id: "member" }, role: "viewer" }, owner)).status, 200);
        await refuses("apfixture.file.process", { id: other }, "forbidden", "ask_resource_owner");
      });
      await scenario("ask an administrator for an administrative act (AGP-AT-06)", async () => {
        await refuses("identity.grant.item.list", { grant }, "forbidden", "ask_admin");
      });
      await scenario("an organization rule forbids an outside app and names its level (AGP-AT-06)", async () => {
        await setting("copilot.agentAppDrive", "off", channel === "http" ? 0 : 2);
        try {
          const detail = await refuses("drive.file.read", { id: "private" }, "forbidden", "forbidden_by_policy");
          assert.deepEqual([detail.rule, detail.level], ["copilot.agentAppDrive", "organization"]);
        } finally { await setting("copilot.agentAppDrive", "change", channel === "http" ? 1 : 3); }
      });
      await scenario("a disabled feature names its resolution (AGP-AT-06)", async () => {
        const turn = (on: boolean) => api.capability("workspace.module.turn", { module: "apfixture", on }, owner);
        assert.equal((await turn(false)).status, 200);
        try { await refuses("apfixture.file.process", { id: "unknown" }, "not_enabled", "not_enabled"); }
        finally { assert.equal((await turn(true)).status, 200); }
      });
      await scenario("write scope needs an item and consent allows the call immediately (AGP-011, AGP-013)", async () => {
        const id = await file("Granted file", member);
        const input = { id, rows: [["Approved"]] };
        await refuses("office.sheet.write", input, "forbidden", "approve_yourself");
        await add(id, "edit", "drive.file", true);
        tasks.start(25);
        try {
          const written = await call("office.sheet.write", input);
          assert.equal(written.ok, true, written.value?.message);
          assert.equal(written.value.values[0][0], "Approved");
        } finally { tasks.stop(); await tasks.idle(); }
      });
      await scenario("organization consent follows the current membership and organization (AGP-011)", async () => {
        const act = "read";
        const kind = "organization.organization";
        await add("other", act, kind);
        assert.equal((await refuses("organization.organization.get", {}, "forbidden", "approve_yourself")).act, act);
        const item = await add("default", act, kind);
        try {
          const result = await call("organization.organization.get", {});
          assert.equal(result.ok, true, result.value?.message);
          assert.equal(result.value.id, "default");
        } finally { await api.database.apps.revokeGrantItem(item, Date.now()); }
      });
      await scenario("declared targets narrow a rename and moving to the root selects move (AGP-011)", async () => {
        const folder = await make("Original parent", member);
        const id = await file("Child", member, folder);
        const update = "drive.file.update";
        const hidden = await file("Unshared", owner);
        assert.equal((await call(update, { id: hidden, name: "New" })).value.code, "not_found");
        await add(id, "edit");
        assert.equal((await call(update, { id, name: "Renamed" })).value.name, "Renamed");
        assert.equal((await refuses(update, { id, folder: null }, "forbidden", "approve_yourself")).act, "move");
        await add(id, "move");
        assert.equal((await call(update, { id, folder: null })).ok, true);
      });
      await scenario("a folder item follows current placement (AGP-011)", async () => {
        const folder = await make("Parent", member);
        const id = await file("Child", member, folder);
        await add(folder);
        const read = await call("drive.file.read", { id });
        assert.equal(read.ok, true, read.value?.message);
        assert.equal((await api.capability("drive.file.update", { id, folder: null }, member)).status, 200);
        await refuses("drive.file.read", { id }, "forbidden", "approve_yourself");
      });
      await scenario("a service account never receives approve_yourself and uses its own resource grant without an item (AGP-012)", async () => {
        const id = await file("Shared ledger", owner);
        const issued = await api.capability(serviceAccountCapabilities.create.id, { name: "Ledger " + channel, purpose: "Read the ledger", responsible: "owner" }, owner);
        assert.equal(issued.status, 200);
        const { account, credential } = issued.body as ServiceAccountIssue;
        const tokens = await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret! });
        assert.equal(tokens.status, 200);
        const service = bearer(tokens.body.access_token);
        assert.equal((await call("drive.file.read", { id }, service)).value.code, "not_found");
        assert.equal((await api.capability("drive.access.grant", { id, subject: { kind: "user", id: account.id }, role: "viewer" }, owner)).status, 200);
        assert.equal((await call("drive.file.read", { id }, service)).ok, true);
        await refuses("apfixture.file.process", { id }, "forbidden", "ask_resource_owner", service);
        await setting("copilot.agentWriteActions", "ask", channel === "http" ? 0 : 2);
        try {
          // Access comes before asking: nobody is asked to confirm what the account may not do.
          await refuses("apfixture.file.process", { id }, "forbidden", "ask_resource_owner", service);
          assert.equal((await api.capability("drive.access.grant", { id, subject: { kind: "user", id: account.id }, role: "editor" }, owner)).status, 200);
          // A rule a level set asks those who answer for the account, with ask_admin and the request (requirements, section 13).
          const asked = await refuses("apfixture.file.process", { id }, "forbidden", "ask_admin", service);
          assert.equal(asked.request.state, "waiting");
          const seen = await api.capability("workspace.request.get", { id: asked.request.id }, owner);
          assert.deepEqual([seen.status, seen.body.kind, seen.body.asker.kind, seen.body.mayDecide, seen.body.deciders, seen.body.rule],
            [200, "confirmation", "service", true, [{ kind: "managers", type: "identity.serviceaccount", id: account.id }], { key: "copilot.agentWriteActions", level: "organization" }]);
          assert.equal((await api.capability("workspace.request.decide", { id: asked.request.id, decision: "approve" }, member)).status, 404, "another member does not answer for it");
          assert.equal((await api.capability("workspace.request.decide", { id: asked.request.id, decision: "approve" }, owner)).status, 200);
          const before = effects;
          const confirmed = await call("apfixture.file.process", { id }, service);
          assert.equal(confirmed.ok, true, confirmed.value?.message);
          await tasks.tick();
          await tasks.idle();
          assert.equal(effects, before + 1, "confirmed, the account's work ran once");
        } finally { await setting("copilot.agentWriteActions", "allowed", channel === "http" ? 1 : 3); }
        assert.equal((await api.capability(serviceAccountCapabilities.update.id, { id: account.id, expectedVersion: account.version, scopes: ["read"] }, owner)).status, 200);
        const limited = await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret! });
        assert.equal(limited.body.scope, "read");
        await refuses("apfixture.file.process", { id }, "forbidden", "ask_admin", bearer(limited.body.access_token));
      });
      await scenario("a service task cannot gain a resource shared after enqueue (AGP-071)", async () => {
        const before = effects;
        const first = await file("First service resource", owner);
        const later = await file("Later service resource", owner);
        const issued = await api.capability(serviceAccountCapabilities.create.id, { name: "Worker " + channel, purpose: "Update the ledger", responsible: "owner" }, owner);
        assert.equal(issued.status, 200);
        const { account, credential } = issued.body as ServiceAccountIssue;
        const tokens = await api.token({ grant_type: "client_credentials", client_id: account.id, client_secret: credential.secret! });
        assert.equal(tokens.status, 200);
        const service = bearer(tokens.body.access_token);
        const share = (id: string) => api.capability("drive.access.grant", { id, subject: { kind: "user", id: account.id }, role: "editor" }, owner);
        assert.equal((await share(first)).status, 200);
        const queued = await call("apfixture.file.process", { id: first, thenRead: later }, service);
        assert.equal(queued.ok, true, queued.value?.message);
        assert.equal((await share(later)).status, 200);
        assert.equal((await call("drive.file.read", { id: later }, service)).ok, true);
        await tasks.tick();
        await tasks.idle();
        const task = await tasks.get(queued.value.id);
        assert.deepEqual([task?.state, task?.error?.detail, effects], ["failed", { resolution: "ask_resource_owner" }, before]);
      });
      await scenario("all selected stored acts must hold, including model spending (AGP-011)", async () => {
        const id = await file("Summary", member);
        const summarize = "apfixture.file.summarize";
        await add(id, "edit");
        const spend = await refuses(summarize, { id }, "forbidden", "approve_yourself");
        assert.equal(spend.act, "spend");
        const item = await add("apfixture.summary", "spend", "models.use");
        try {
          const share = await refuses(summarize, { id, share: true }, "forbidden", "approve_yourself");
          assert.equal(share.act, "share");
          assert.equal((await api.database.apps.grantItems(grant)).find(entry => entry.id === item)?.usedAt, undefined);
          assert.equal((await call(summarize, { id, share: false })).value.summarized, true);
          for (const share of [null, []]) {
            assert.equal((await refuses(summarize, { id, share }, "forbidden", "approve_yourself")).act, "share");
          }
          await add(id, "share");
          assert.equal((await call(summarize, { id, share: true })).value.summarized, true);
        } finally { await api.database.apps.revokeGrantItem(item, Date.now()); }
      });
      await scenario("one use of reply covers the states and answer of its admitted delivery", async () => {
        const id = randomUUID();
        records.add(id);
        await api.database.apps.putGrantItem({ id: randomUUID(), grant, acts: ["reply", "read"], resource: { kind: "test.fixture" },
          source: "consent", confirm: false, createdAt: Date.now(), grantedBy: "member" }, true);
        const reply = "apfixture.delivery.reply";
        const deliveries = [];
        for (const delivery of ["first", "second"]) {
          const admitted = await call(reply, { id, delivery });
          assert.equal(admitted.ok, true, admitted.value?.message);
          deliveries.push(admitted.value.id as string);
        }
        for (let i = 0; i < deliveries.length; i++) {
          await tasks.tick();
          await tasks.idle();
        }
        const roots = await Promise.all(deliveries.map(task => tasks.get(task)));
        assert.deepEqual(roots.map(task => task?.state).sort(), ["done", "failed"]);
        assert.deepEqual(roots.find(task => task?.state === "failed")?.error?.detail, { resolution: "approve_yourself", act: "reply" });
        const finish = async (taskId: string) => {
          await tasks.tick();
          await tasks.idle();
          const task = await tasks.get(taskId);
          assert.equal(task?.state, "done", JSON.stringify(task?.error));
          return task.output;
        };
        let child = roots.find(task => task?.state === "done")?.output as string;
        await refuses(reply, { id, delivery: "third" }, "forbidden", "approve_yourself");
        for (const part of ["queued", "running"]) {
          const state = await finish(child) as { sent: string; next: string };
          assert.equal(state.sent, part);
          child = state.next;
        }
        assert.deepEqual(await finish(child), { sent: "answer" });
      });
      await scenario("an inline delivery binds its receipt when the worker starts its sends", async () => {
        const id = randomUUID();
        records.add(id);
        await add(id, "reply", "test.fixture", true);
        const first = await call("apfixture.delivery.admit", { id });
        assert.equal(first.ok, true, first.value?.message);
        await refuses("apfixture.delivery.admit", { id }, "forbidden", "approve_yourself");
        await tasks.tick();
        await tasks.idle();
        const root = await tasks.get(first.value);
        assert.equal(root?.state, "done", JSON.stringify(root?.error));
        await tasks.tick();
        await tasks.idle();
        const child = await tasks.get(root.output as string);
        assert.equal(child?.state, "done", JSON.stringify(child?.error));
        assert.deepEqual(child.output, { sent: "answer" });
      });
      await scenario("single use survives retry and result delivery only for its own task (AGP-071)", async () => {
        const id = await file("Single use", member);
        const item = await add(id, "edit", "drive.file", true);
        const queued = await call("apfixture.file.process", { id, retry: true });
        assert.equal(queued.ok, true, queued.value?.message);
        await tasks.tick();
        await tasks.idle();
        const first = await tasks.get(queued.value.id);
        assert.deepEqual([first?.state, first?.error?.message], ["failed", "Retry the operation."]);
        await tasks.retry(queued.value.id);
        await tasks.tick();
        await tasks.idle();
        assert.equal((await tasks.get(queued.value.id))?.state, "done");
        assert.equal((await refuses("apfixture.file.process", { id }, "forbidden", "approve_yourself")).act, "edit");
        // Following the task is itself a declared read, independent of the original edit.
        assert.equal((await refuses("workspace.task.get", { id: queued.value.id }, "forbidden", "approve_yourself")).act, "read");
        await add(queued.value.id, "read", "workspace.task");
        const result = await call("workspace.task.get", { id: queued.value.id });
        assert.equal(result.ok, true, result.value?.message);
        assert.equal(result.value.state, "done");
        const withdrawn = await call("identity.app.grant.revoke", { id: item }, member);
        assert.equal(withdrawn.value.revoked, true);
        assert.equal((await refuses("workspace.task.get", { id: queued.value.id }, "forbidden", "approve_yourself")).act, "edit");
      });
      await scenario("revocation stops a queued task even with a later replacement item (AGP-071)", async () => {
        const before = effects;
        const id = await file("Queued file", member);
        const item = await add(id, "edit");
        const queued = await call("apfixture.file.process", { id });
        assert.equal(queued.ok, true);
        assert.equal(await api.database.apps.revokeGrantItem(item, Date.now()), true);
        await add(id, "edit");
        await tasks.tick();
        await tasks.idle();
        const task = await tasks.get(queued.value.id);
        assert.deepEqual([task?.state, task?.error?.code, task?.error?.detail, effects], ["failed", "forbidden", { resolution: "approve_yourself", act: "edit" }, before]);
      });
    }
    await t.test("tool discovery does not grant or deny execution (AGP-070)", async () => {
      const path = "/workspace-api/mcp?toolsets=organization";
      const list = await api.mcp("tools/list", {}, app.headers, path);
      assert.equal(list.body.result.tools.some((tool: { name: string }) => tool.name === "drive_file_read"), false);
      const id = await file("Unlisted", member);
      const read = () => api.mcp("tools/call", { name: "drive_file_read", arguments: { id } }, app.headers, path);
      assert.equal((await read()).body.result.structuredContent.detail.resolution, "approve_yourself");
      await add(id);
      assert.notEqual((await read()).body.result.isError, true);
    });
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
});
