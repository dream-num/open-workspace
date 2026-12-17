import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { createTimeService } from "@open-workspace/automation-server/flows";
import { authorizationDetailType } from "@open-workspace/core/grant";
import type { ActivityStep, ActivityTask, AgentList } from "@open-workspace/core/agent-activity";
import { copilotScenario } from "./copilot-testing.ts";
import { accountsServer, almostNothing, kindGrant, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * The Workspace Agent at work on its own (WA2) through the server's ways in, over HTTP and MCP, on SQLite and
 * PostgreSQL: WAT-10 to WAT-13 and what the Agent page reads of WAT-19, as far as the server holds them. The engine's
 * own scenarios (WAT-02, WAT-11, WAT-18's budget, WAT-20, WAT-21, working hours, bursts) are
 * modules/copilot/server/work.test.ts; what a person sees is tests/agent.spec.ts. The model is the stand-in of
 * tests/support, and every wake runs on the server's own queue.
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
const completions = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as { path: string }[]).filter((request) => request.path === "/v1/chat/completions").length;

const MODULES = "files,drive,office,admin,organization,authorization,localization,calendar,todos,models,modelsfixture,copilot";
interface Asked { id: string; kind: string; state: string; capability?: string; input?: Record<string, unknown>; rule?: { key: string; level: string }; app?: { client: string } }
interface Activity { id: string; capability: string; outcome: string; resource?: { type: string; id: string }; confirmation?: string }
interface Status { state: string; reason: string; proactive: { on: boolean }; current: { run: string }[]; budget: { used: number; limit: number }; waiting: number; outputs: Activity[]; failures: object[]; stoppedAt?: number }

async function workspace(context: TestContext, db: Record<string, string>, modules = MODULES) {
  const server = await accountsServer(context, { ...db, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: modules });
  const { capability, database, mcp } = server;
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers) => {
    const result = (await mcp("tools/call", { name, arguments: args }, headers)).body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) { try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; } }
    return { value: value as T, isError: result.isError };
  };
  const made = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY }, ada);
  await ok("models.connection.test", { id: made.id }, ada);
  await ok("models.default.set", { kind: "chat", model: { connection: made.id, model: "gpt-4.1" } }, ada);
  await ok("models.default.set", { kind: "fast", model: { connection: made.id, model: "gpt-4.1-mini" } }, ada);
  // Copilot and the agent's work are turned on with the defaults (decision 0054).
  const turned = await turnOnWithDefaults((id, input) => capability(id, input, ada));
  assert.ok(turned.includes("copilot.agentWork"), `the agent's work is a feature an administrator turns on: ${turned.join(", ")}`);
  await ok("copilot.agent.get", {}, ada);
  /** Waits until `check` holds, reading again every 50 ms. */
  const until = async <T>(read: () => Promise<T>, check: (value: T) => boolean, what: string): Promise<T> => {
    for (let tries = 0; tries < 300; tries++) {
      const value = await read();
      if (check(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`never: ${what}`);
  };
  const idle = (who: Headers) => until(() => ok<Status>("copilot.agent.status", {}, who), (status) => !status.current.length, "the agent's work ended");
  return { ...server, ada, ok, tool, until, idle };
}

copilotScenario("an organization's recurring checks reach its employees over HTTP and MCP and preserve legacy minutes", async (context, db) => {
  const { ada, ok, tool, capability, person, database, until } = await workspace(context, db);
  const bob = await person("bob", "member");
  await ok("copilot.agent.get", {}, bob);
  const key = "copilot.agentWakeSchedule";
  const inherited = () => ok<{ wakeSchedule: string }>("copilot.agent.status", {}, bob).then(status => status.wakeSchedule);
  assert.equal(await inherited(), "FREQ=MINUTELY;INTERVAL=10");
  await ok("admin.setting.change", { key: "copilot.agentWakeMinutes", value: 90, expectedVersion: 0 }, ada);
  const settings = await ok<{ key: string; effective: { value: string; source: string } }[]>("admin.setting.list", { scope: "organization" }, ada);
  assert.deepEqual(settings.find(setting => setting.key === key)?.effective, { key, source: "organization", value: "FREQ=MINUTELY;INTERVAL=90" });
  const edit = { key, value: "FREQ=MONTHLY;INTERVAL=2", expectedVersion: 0 };
  assert.equal((await capability("admin.setting.change", edit, bob)).status, 403);
  assert.equal((await tool("admin_setting_change", edit, ada)).isError, true, "MCP administration is opt-in");
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  const saved = await tool<{ own: { version: number } }>("admin_setting_change", edit, ada);
  assert.equal(saved.isError, undefined, JSON.stringify(saved.value));
  assert.equal(await inherited(), edit.value);
  assert.equal((await tool<{ wakeSchedule: string }>("copilot_agent_status", {}, bob)).value.wakeSchedule, edit.value);
  const planned = await until(() => database.copilot.work("default", "bob"),
    work => work?.wakeSchedule?.rule === edit.value, "the new rule scheduled a worker check for Bob");
  const queued = await database.work.tasks.list({ workspace: "default", actor: "bob", queue: "copilot.agents", limit: 20 });
  assert.ok(queued.some(task => task.kind === "copilot.agent.wake" && task.runAfter === planned?.nextWake
    && (task.input as { rule?: string }).rule === edit.value), "the stored next check has a matching queue entry");
  await ok("admin.setting.change", { key, expectedVersion: saved.value.own.version }, ada);
  assert.equal(await inherited(), "FREQ=MINUTELY;INTERVAL=90");
});

copilotScenario("a product declares who should see an assignment and the secretary rechecks the source after reassignment", async (context, db) => {
  const { ok, ada, person, database, until } = await workspace(context, db);
  const bob = await person("bob", "member");
  await person("grace", "member");
  await ok("copilot.agent.get", {}, bob);
  const list = await ok<{ id: string }>("todos.list.create", { title: "Shared project" }, ada);
  await ok("todos.list.share", { list: list.id, subject: { kind: "user", id: "bob" }, level: "read" }, ada);
  const item = await ok<{ id: string }>("todos.item.create", { list: list.id, title: "Confidential meeting assignment" }, ada);
  await ok("todos.item.assign", { item: item.id, to: "bob" }, ada);
  const pending = () => database.copilot.inbox("default", "bob", 50);
  const received = await until(pending, found => found.some(row => row.declaredSource && row.source.resource?.id === item.id), "the named recipient's secretary got the assignment");
  const source = received.find(row => row.source.resource?.id === item.id)!;
  assert.deepEqual(source.source.resource, { workspace: "default", type: "todos.item", id: item.id });
  assert.ok(!source.text.includes("Confidential") && !source.text.includes('"to"'));
  const legacy = { ...source, id: "legacy-" + source.id, declaredSource: undefined, text: JSON.stringify({ type: source.source.name, subject: item.id, data: { to: "bob", note: "old assignment payload" } }) };
  await database.copilot.addInbox(legacy);
  await ok("todos.item.assign", { item: item.id, to: "grace" }, ada);
  assert.equal((await ok<{ assignedTo: { id: string } }>("todos.item.get", { item: item.id }, bob)).assignedTo.id, "grace");
  const visible = await ok<{ id: string }>("todos.item.create", { title: "Still assigned to Bob" }, ada);
  await ok("todos.item.assign", { item: visible.id, to: "bob" }, ada);
  const stillAssigned = { ...legacy, id: "visible-" + source.id, source: { ...source.source, resource: { ...source.source.resource!, id: visible.id } } };
  await database.copilot.addInbox(stillAssigned);
  await ok("copilot.agent.wake", {}, bob);
  await until(pending, found => found.every(row => ![source.id, legacy.id, stillAssigned.id].includes(row.id)), "the secretary checked the new and old queue records");
  const calls = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages?: object[] }[];
  const prompts = JSON.stringify(calls.map(call => call.messages));
  assert.ok(prompts.includes(visible.id));
  assert.ok(!prompts.includes(item.id) && !prompts.includes("old assignment payload"));
});

copilotScenario("a private task handed to the agent applies the same active Studio skill as Copilot and respects turning it off (WSA-006, WSA-026)", async (context, db) => {
  const { ok, ada, until, idle } = await workspace(context, db);
  const skill = await ok<{ id: string }>("copilot.skill.create", {
    name: "Team digest", description: "When preparing a team digest.", instructions: "Use the purple heading."
  }, ada);
  await ok("copilot.skill.turnon", { id: skill.id }, ada);
  const run = async (topic: string, enabled: boolean) => {
    const task = `@Team digest ${topic}`;
    const read = (source: string) => ({ toolCalls: [{ name: "read_workspace_context", arguments: { source } }] });
    await script([...(enabled ? [read("skills"), read("skill/" + skill.id)] : []), { text: "Prepared it." }]);
    await ok("copilot.agent.wake", { task }, ada);
    const requests = async () => (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as { messages?: { role: string; content: unknown }[] }[];
    const matches = (request: Awaited<ReturnType<typeof requests>>[number]) => request.messages?.some(m => m.role === "user" && JSON.stringify(m.content).includes(task));
    const calls = await until(requests, found => found.filter(matches).length >= (enabled ? 3 : 1), "the agent reads the private task");
    await idle(ada);
    const matching = calls.filter(matches);
    assert.doesNotMatch(JSON.stringify(matching[0].messages), /Use the purple heading/);
    if (enabled) {
      const catalog = JSON.stringify(matching[1].messages?.at(-1)?.content);
      assert.ok(catalog.includes("skill/" + skill.id));
      assert.doesNotMatch(catalog, /Use the purple heading/);
    }
    return JSON.stringify(matching.at(-1)?.messages);
  };
  assert.match(await run("Monday", true), /Use the purple heading/);
  await ok("copilot.skill.turnoff", { id: skill.id }, ada);
  assert.doesNotMatch(await run("Tuesday", false), /Use the purple heading/);
});

copilotScenario("wakes with nothing new make no model call; the Agent page reads proactive mode, its state and budget, and the mode turned off says so (WAT-11, WAT-19, WSA-016)", async (context, db) => {
  const server = await workspace(context, db, MODULES + ",knowledge");
  const search = context.mock.method(server.database.knowledge, "search");
  const { ok, ada } = server;
  const status = await ok<Status>("copilot.agent.status", {}, ada);
  assert.deepEqual([status.proactive.on, status.budget.used, status.budget.limit, status.waiting], [true, 0, 250, 0]);
  assert.ok(["idle", "outsideHours"].includes(status.state), status.state);
  const before = await completions();
  for (let wake = 0; wake < 3; wake++) await ok("copilot.agent.wake", {}, ada);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(await completions(), before, "no model was called for wakes with nothing new");
  assert.equal(search.mock.callCount(), 0, "an empty wake never queries indexed content");
  assert.equal((await ok<Status>("copilot.agent.status", {}, ada)).budget.used, 0);
  // Proactive mode off: the page says so, and the entry in the launcher goes (its `offered` reads this).
  const rule = (await ok<{ key: string; version: number }[]>("copilot.policy.get", {}, ada)).find((entry) => entry.key === "copilot.agentProactive")!;
  await ok("copilot.policy.update", { key: "copilot.agentProactive", value: false, expectedVersion: rule.version }, ada);
  const off = await ok<Status>("copilot.agent.status", {}, ada);
  assert.deepEqual([off.proactive.on, off.state], [false, "off"]);
  assert.equal((await server.capability("copilot.agent.wake", { task: "Anything." }, ada)).status, 409, "an agent with proactive mode off is not woken");
});

copilotScenario("Ada's agent's proposal is a request only she decides, over HTTP; an outside program of hers sees none of it over MCP and cannot decide it; approved, the act runs once as her agent's (WAT-12, WSA-012, WSA-040, AP3)", async (context, db) => {
  const server = await workspace(context, db, MODULES + ",notifications");
  const { ok, tool, ada, app } = server;
  const agent = await ok<{ id: string; label: string }>("copilot.agent.get", {}, ada);
  const bob = await server.person("bob", "member");
  // Under For me, inviting someone speaks for Ada: the agent proposes it and goes on.
  await script([
    { toolCalls: [{ name: "find_workspace_tools", arguments: { query: "calendar.event.create" } }] },
    { toolCalls: [{ name: "calendar_event_create", arguments: { title: "Acme review", time: { kind: "zoned", start: "2027-06-01T15:00", end: "2027-06-01T15:30", timeZone: "UTC" }, attendees: ["bob"] } }] },
    { text: "I proposed the review to Ada." },
  ]);
  await ok("copilot.agent.wake", { task: "Set up the Acme review with Bob." }, ada);
  const listed = await server.until(() => ok<Asked[]>("workspace.request.list", { role: "decider" }, ada), (found) => found.length === 1, "a proposal");
  assert.deepEqual([listed[0].kind, listed[0].capability, listed[0].rule?.key, listed[0].app?.client], ["confirmation", "calendar.event.create", "copilot.agentAutonomy", `agent:${agent.id}`]);
  await server.idle(ada);
  const bell = (await ok<{ notifications: { app: string; link?: string }[] }>("notifications.notification.list", {}, ada)).notifications;
  assert.equal(bell.filter(notice => notice.link?.endsWith(listed[0].id)).length, 1, "the proposal keeps its actionable request notification");
  assert.ok(!bell.some(notice => notice.link === "/#/chat/agent"), "the same proposal did not ring the bell twice");
  // Working on its own, Ada's agent, an administrator's, is offered no administration and no plan: nobody is there
  // to review what it would administer (section 13.1).
  const offered = ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as { path: string; tools?: string[] }[])
    .filter((request) => request.path === "/v1/chat/completions" && request.tools?.length);
  assert.ok(offered.length > 0 && offered.some((request) => request.tools!.includes("calendar_event_create")));
  for (const request of offered) assert.deepEqual(request.tools!.filter((name) => ["admin_setting_change", "admin_setting_list", "admin_audit_list", "ask_for_plan"].includes(name)), []);
  assert.equal((await ok<Status>("copilot.agent.status", {}, ada)).waiting, 1);
  assert.equal((await ok<{ occurrences: object[] }>("calendar.event.list", { from: "2027-06-01T00:00:00Z", to: "2027-06-02T00:00:00Z" }, ada)).occurrences.length, 0, "nothing was done before Ada's yes");

  const assistant = await app("Ada's assistant", ada, { items: [kindGrant("workspace.request", "read", "approve"),
    { ...kindGrant("calendar.event", "create", "change_guests"), audience: ["bob"] },
    { ...kindGrant("calendar.invitation", "send_invitation"), audience: ["bob"] }] });
  // An app sees and follows only what it asked itself, and never decides (AGP-033, AGP-035).
  assert.deepEqual((await tool<Asked[]>("workspace_request_list", { role: "decider" }, assistant.headers)).value, []);
  assert.equal((await tool("workspace_request_decide", { id: listed[0].id, decision: "approve" }, assistant.headers)).isError, true);
  assert.equal((await ok<Asked>("workspace.request.get", { id: listed[0].id }, ada)).state, "waiting");
  for (const attendees of [["ada"], []]) {
    const denied = await server.capability("calendar.event.create", { ...listed[0].input, attendees }, assistant.headers);
    assert.deepEqual([denied.status, denied.body.detail?.resolution], [403, "approve_yourself"]);
  }
  // Bob sees nothing of Ada's requests and cannot decide them.
  await ok("copilot.agent.get", {}, bob);
  assert.deepEqual(await ok<Asked[]>("workspace.request.list", { role: "decider" }, bob), []);
  assert.equal((await server.capability("workspace.request.decide", { id: listed[0].id, decision: "decline" }, bob)).status, 404);

  // Ada approves, twice: its task makes the event once, as her agent, and its record names the request.
  await ok("workspace.request.decide", { id: listed[0].id, decision: "approve" }, ada);
  await ok("workspace.request.decide", { id: listed[0].id, decision: "approve" }, ada);
  await server.until(() => ok<{ occurrences: object[] }>("calendar.event.list", { from: "2027-06-01T00:00:00Z", to: "2027-06-02T00:00:00Z" }, ada), (found) => found.occurrences.length === 1, "the approved event is made");
  // The worker commits the event before the pipeline records its audit outcome.
  const act = await server.until(
    () => ok<{ actor: { id: string; agent?: { id: string } }; outcome: string; operation?: { confirmedBy?: string } }[]>("admin.audit.list", { capability: "calendar.event.create" }, ada),
    records => records.some(record => record.outcome === "done"), "the approved event reaches the audit",
  );
  const done = act.filter((record) => record.outcome === "done");
  assert.deepEqual(done.map((record) => [record.actor.id, record.actor.agent?.id, record.operation?.confirmedBy]), [["ada", agent.id, listed[0].id]]);
  const events = (await ok<{ type: string; data: Record<string, unknown> }[]>("admin.event.list", { limit: 100 }, ada)).filter((event) => event.type.startsWith("workspace.request.") && event.data.id === listed[0].id);
  assert.deepEqual(events.map((event) => event.type).reverse(), ["workspace.request.created", "workspace.request.approved"]);
  assert.equal((await ok<Status>("copilot.agent.status", {}, ada)).waiting, 0);

  // Under For me and others, an app of hers invites within the organization without asking; a guest is still asked about.
  await ok("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: 0 }, ada);
  await server.person("guest", "guest");
  const internal = await app("Team scheduler", ada, { items: [
    { ...kindGrant("calendar.event", "create", "change_guests"), audience: "organization" },
    { ...kindGrant("calendar.invitation", "send_invitation"), audience: "organization" },
  ] });
  const invited = (attendees: string[]) => server.capability("calendar.event.create", { ...listed[0].input, attendees }, internal.headers);
  const mixed = await invited(["bob", "guest"]);
  assert.deepEqual([mixed.status, mixed.body.detail?.resolution], [403, "approve_yourself"]);
  assert.equal((await invited(["bob"])).status, 200);
});

copilotScenario("Ada undoes the calendar event, folder, document and to-do her agent created (WAT-13, WSA-013)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, tool, ada, app } = server;
  // The agent may act directly on the resources Ada asks it to create.
  const rule = (await ok<{ key: string; version: number }[]>("copilot.policy.get", {}, ada)).find((entry) => entry.key === "copilot.agentAutonomy")!;
  await ok("copilot.policy.update", { key: "copilot.agentAutonomy", value: "forMeAndOthers", expectedVersion: rule.version }, ada);
  await script([
    { toolCalls: [{ name: "calendar_event_create", arguments: { title: "Focus: Acme brief", time: { kind: "zoned", start: "2027-06-02T10:00", end: "2027-06-02T11:00", timeZone: "UTC" } } }] },
    { toolCalls: [{ name: "drive_folder_create", arguments: { name: "Acme brief draft" } }] },
    { toolCalls: [{ name: "office_document_create", arguments: { kind: "doc", name: "Acme brief" } }] },
    { toolCalls: [{ name: "todos_item_create", arguments: { title: "Review the Acme brief" } }] },
    { text: "I blocked time, made the folder and document, and added the review task." },
  ]);
  await ok("copilot.agent.wake", { task: "Create a calendar event, a Drive folder, an Office document and a Todos item for the Acme brief." }, ada);
  // What it did is in My agents, the identity module's page, read from the audit record with Copilot's notes: one task
  // for the run, started by her asking, with a step for each thing it made.
  const stepsOf = async () => (await ok<{ tasks: ActivityTask[] }>("identity.activity.list", {}, ada)).tasks.flatMap((task) => task.steps.map((step) => ({ ...step, task })));
  const done = await server.until(stepsOf, (found) => found.filter((step) => step.outcome === "done").length === 4, "four acts");
  await server.idle(ada);
  const capabilities = ["calendar.event.create", "drive.folder.create", "office.document.create", "todos.item.create"];
  const [block, folder, document, todo] = capabilities.map((id) => done.find((step) => step.capability === id)!);
  assert.ok([block, folder, document, todo].every((step) => step.undo.available), JSON.stringify(done.map((step) => [step.capability, step.undo])));
  assert.deepEqual([block, folder, document, todo].map((step) => step.resource?.type), ["calendar.event", "drive.folder", "drive.file", "todos.todo"]);
  const agent = await ok<{ id: string }>("copilot.agent.get", {}, ada);
  assert.deepEqual([...new Set(done.map((step) => step.task.id))].length, 1, "one run is one task");
  assert.deepEqual([block.task.agent.kind, block.task.agent.id, block.task.for, block.task.from.kind, block.grant], ["inside", agent.id, "person", "copilot", undefined]);
  assert.match(block.task.id, /^copilot\.run:/);
  // The names of what it made are read as Ada, who may see them.
  assert.deepEqual([folder.resource?.name, document.resource?.name], ["Acme brief draft", "Acme brief"]);
  const status = await ok<Status>("copilot.agent.status", {}, ada);
  assert.deepEqual(status.outputs.map((entry) => entry.capability).sort(), capabilities, "what it made is listed as its outputs");
  // The same ids are in the organization's audit.
  const audited = await ok<{ id: string; task?: string; operationId?: string }[]>("admin.audit.list", { operation: block.operation }, ada);
  assert.deepEqual(audited.map((record) => [record.id, record.task, record.operationId]), [[block.id, block.task.id, block.operation]]);

  // The block over HTTP, the folder over MCP by Ada after her assistant is asked for approval.
  const undone = await ok<ActivityStep>("identity.activity.undo", { operation: block.operation }, ada);
  assert.deepEqual([undone.undo.available, undone.undo.capability, typeof undone.undo.undoneAt], [false, "calendar.event.delete", "number"]);
  assert.equal((await server.capability("calendar.event.get", { event: block.resource!.id }, ada)).status, 404);
  const assistant = await app("Ada's assistant", ada, almostNothing);
  const refused = await tool<{ code: string; detail: { resolution: string } }>("identity_activity_undo", { operation: folder.operation }, assistant.headers);
  assert.deepEqual([refused.isError, refused.value.code, refused.value.detail.resolution], [true, "forbidden", "approve_yourself"]);
  assert.equal((await tool("identity_activity_undo", { operation: folder.operation }, ada)).isError, undefined);
  await ok("identity.activity.undo", { operation: document.operation }, ada);
  await ok("identity.activity.undo", { operation: todo.operation }, ada);
  const files = await ok<{ id: string }[]>("drive.file.list", {}, ada);
  for (const entry of [folder, document]) assert.ok(!files.some(file => file.id === entry.resource!.id));
  assert.equal((await server.capability("todos.item.get", { item: todo.resource!.id }, ada)).status, 404);
  const after = (await stepsOf()).filter((step) => capabilities.includes(step.capability!));
  assert.deepEqual(after.map((step) => [step.capability, typeof step.undo.undoneAt, step.undo.available]).sort(), capabilities.map(id => [id, "number", false]));
  assert.equal((await server.capability("identity.activity.undo", { operation: block.operation }, ada)).status, 409, "undone once");
  // Told of each undo, Copilot no longer lists what was undone among what its agent made.
  await server.until(() => ok<Status>("copilot.agent.status", {}, ada), (now) => now.outputs.length === 0, "nothing undone is still listed as made");
});

copilotScenario("Ada pauses her agent in My agents: it is listed with Copilot's rules, does nothing until she resumes it, and says why (AGP-041)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, ada } = server;
  const agent = await ok<{ id: string; name: string }>("copilot.agent.get", {}, ada);
  const listed = () => ok<AgentList>("identity.agent.list", {}, ada);
  const before = await listed();
  const inside = before.agents.find((entry) => entry.kind === "inside")!;
  // The agent My agents lists is the account identity keeps of it, with where Copilot says its work stands.
  assert.deepEqual([inside.id, inside.name, inside.state, inside.pausable, typeof inside.work?.state], [agent.id, agent.name, "active", true, "string"]);
  // The rules come from Copilot, which keeps them: each with its words and the level that set it (decision 0042, item 5).
  assert.deepEqual(before.rules.filter((rule) => rule.key === "copilot.agentAutonomy").map((rule) => [rule.label, rule.level]), [["Agent autonomy", "default"]]);
  assert.equal((await ok<{ state: string }>("identity.agent.pause", {}, ada)).state, "paused");
  const status = await ok<Status>("copilot.agent.status", {}, ada);
  assert.equal(status.state, "stopped");
  assert.match(status.reason, /Paused by its person in My agents/);
  assert.equal((await server.capability("copilot.agent.wake", { task: "Send the report." }, ada)).status, 409, "a paused agent is not woken");
  assert.equal((await listed()).agents.find((entry) => entry.kind === "inside")!.state, "paused");
  assert.equal((await ok<{ state: string }>("identity.agent.resume", {}, ada)).state, "active");
  assert.notEqual((await ok<Status>("copilot.agent.status", {}, ada)).state, "stopped");
});

copilotScenario("Ada stops her agent: it is stopped until she resumes it, and an administrator stops another's; a member cannot (WAT-10, WSA-032)", async (context, db) => {
  const server = await workspace(context, db);
  const { ok, tool, ada, app } = server;
  const bob = await server.person("bob", "member");
  const bobs = await ok<{ id: string }>("copilot.agent.get", {}, bob);
  const agent = await ok<{ id: string }>("copilot.agent.get", {}, ada);
  const assistant = await app("Ada's assistant", ada, { items: [
    { type: authorizationDetailType, actions: ["disable"], resource: { kind: "copilot.agent", id: agent.id } },
  ] });
  const others = await tool<{ detail: { resolution: string } }>("copilot_agent_stop", { all: true }, assistant.headers);
  assert.deepEqual([others.isError, others.value.detail.resolution], [true, "approve_yourself"]);
  const stopped = await tool<{ stopped: string[] }>("copilot_agent_stop", {}, assistant.headers);
  assert.equal(stopped.isError, undefined, JSON.stringify(stopped.value));
  assert.deepEqual(stopped.value.stopped, [agent.id]);
  const status = await ok<Status>("copilot.agent.status", {}, ada);
  assert.equal(status.state, "stopped");
  assert.equal(typeof status.stoppedAt, "number");
  assert.equal((await server.capability("copilot.agent.wake", { task: "Send the report." }, ada)).status, 409, "a stopped agent is not woken");
  // Bob may not stop Ada's agent; Ada, an owner, stops Bob's.
  assert.equal((await server.capability("copilot.agent.stop", { person: "ada" }, bob)).status, 403);
  assert.deepEqual((await ok<{ stopped: string[] }>("copilot.agent.stop", { person: "bob" }, ada)).stopped, [bobs.id]);
  assert.equal((await ok<Status>("copilot.agent.status", {}, bob)).state, "stopped");
  await ok("copilot.agent.resume", {}, ada);
  assert.notEqual((await ok<Status>("copilot.agent.status", {}, ada)).state, "stopped");
  const events = (await ok<{ type: string }[]>("admin.event.list", { limit: 100 }, ada)).map((event) => event.type).filter((type) => type === "copilot.agent.stopped" || type === "copilot.agent.resumed");
  assert.deepEqual(events.reverse(), ["copilot.agent.stopped", "copilot.agent.stopped", "copilot.agent.resumed"]);
});

async function uploadFixture(context: TestContext, db: Record<string, string>) {
  const workspaceServer = await workspace(context, db);
  const hours = async (who: Headers) => {
    const timeZone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";
    await workspaceServer.ok("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } }, who);
  };
  const upload = async (name: string, who = workspaceServer.ada) => {
    const created = await workspaceServer.call("POST", routes.files, { kind: "upload", name, parentId: null }, who);
    assert.equal(created.status, 201);
    const saved = await workspaceServer.server.app.inject({ method: "PUT", url: routes.fileBytes(created.body.id), headers: { ...who, host: "127.0.0.1:4999", "content-type": "application/octet-stream" }, payload: Buffer.from("real file bytes") });
    assert.equal(saved.statusCode, 200, saved.body);
    return created.body.id as string;
  };
  return { ...workspaceServer, hours, upload };
}

copilotScenario("WAT-03: a confirmed task due tomorrow reaches its owner's private chat once", async (context, db) => {
  const { ok, ada, person, hours, until } = await uploadFixture(context, db);
  const bob = await person("bob", "member");
  await ok("copilot.agent.get", {}, bob);
  await hours(bob);
  const { timeZone } = await ok<{ timeZone: string }>("todos.item.list", {}, bob);
  const time = createTimeService();
  const today = time.today(timeZone);
  const tomorrow = time.toLocal(time.dayBounds(today, timeZone).end, timeZone).slice(0, 10);
  const create = (title: string) => ok<{ id: string }>("todos.item.create", { title, due: tomorrow }, bob);
  const task = await create("Weekly report for Friday");
  const done = await create("Finished report");
  await ok("todos.item.complete", { item: done.id }, bob);
  const moved = await create("Postponed report");
  await ok("todos.item.update", { item: moved.id, due: today }, bob);
  await ok("todos.item.create", { title: "Only shared with Bob", related: ["bob"], due: tomorrow }, ada);
  type Thread = { notices: { id: string; todo?: { id: string; title: string } }[] };
  const read = () => ok<Thread>("copilot.agent.conversation.get", {}, bob);
  await Promise.all([ok("copilot.agent.wake", {}, bob), ok("copilot.agent.wake", {}, bob)]);
  const delivered = await until(read, thread => thread.notices.some(entry => entry.todo?.id === task.id), "Bob's private reminder arrived");
  assert.deepEqual(delivered.notices.flatMap(entry => entry.todo ?? []), [{ id: task.id, title: "Weekly report for Friday" }]);
  assert.deepEqual((await ok<Thread>("copilot.agent.conversation.get", {}, ada)).notices.flatMap(entry => entry.todo ?? []), []);
  await ok("todos.item.complete", { item: task.id }, bob);
  await ok("copilot.agent.wake", {}, bob);
  const reminderIds = (thread: Thread) => thread.notices.map(entry => entry.id).filter(id => id.startsWith("due-"));
  assert.deepEqual(reminderIds(await read()), reminderIds(delivered));
  assert.deepEqual((await read()).notices.flatMap(entry => entry.todo ?? []), []);
});

copilotScenario("SUT-09: two real uploads yield one personal star proposal, and decline keeps both unchanged", async (context, db) => {
  const { ada, call, hours, ok, tool, until, upload } = await uploadFixture(context, db);
  await hours(ada);
  const before = await upload("Before opt-in.txt");
  await ok("copilot.policy.update", { key: "copilot.agentProactive", value: true, expectedVersion: 0 }, ada);
  const ids = await Promise.all([upload("Q1 report.csv"), upload("Q2 report.csv")]);
  const list = async () => {
    const result = await tool<Asked[]>("workspace_request_list", { role: "decider" }, ada);
    assert.ok(!result.isError, JSON.stringify(result.value));
    return result.value.filter(request => request.capability === "drive.file.update");
  };
  const [proposal] = await until(list, found => found.length === 1, "one proposal from the real upload");
  const id = proposal.input?.id as string;
  assert.ok(ids.includes(id), JSON.stringify(proposal));
  assert.deepEqual(proposal.input, { id, starred: true });
  const activity = async () => (await ok<{ tasks: ActivityTask[] }>("identity.activity.list", {}, ada)).tasks.flatMap(task => task.steps).filter(step => step.capability === "drive.file.update" && step.request === proposal.id);
  // The request audit can appear before the worker records which upload prompted it.
  const source = { workspace: "default", type: "drive.file", id };
  const [entry] = await until(activity, entries => entries.length === 1 && !!entries[0].sources?.some(each => each.id === id), "the proposal's upload source in My agents");
  assert.deepEqual(entry.sources, [source]);
  const files = async () => Promise.all([before, ...ids].map(async fileId => {
    const file = await call("GET", routes.file(fileId), undefined, ada);
    assert.equal(file.status, 200);
    return [file.body.id, Boolean(file.body.starred), file.body.modifiedAt];
  }));
  const unchanged = await files();
  assert.ok(unchanged.every(file => file[1] === false));
  await ok("workspace.request.decide", { id: proposal.id, decision: "decline" }, ada);
  await until(list, entries => entries.length === 0, "the declined proposal leaves the waiting list");
  await upload("Later upload.txt");
  assert.deepEqual(await files(), unchanged);
  assert.equal((await activity()).length, 1);
  assert.equal(await completions(), 0, "the native proposal did not send uploaded bytes to any model");
});

copilotScenario("SUT-09: approval stars the original file; a transfer or rename cannot make a different offer", async (context, db) => {
  const { ada, call, database, hours, ok, person, tool, until, upload } = await uploadFixture(context, db);
  const bob = await person("bob", "member");
  const lee = await person("lee", "member");
  for (const [who, actor, change] of [[ada, "ada", "none"], [bob, "bob", "transfer"], [lee, "lee", "rename"]] as const) {
    await ok("copilot.agent.get", {}, who);
    await hours(who);
    await ok("copilot.policy.update", { key: "copilot.agentProactive", value: true, expectedVersion: 0 }, who);
    const id = await upload("Personal report.bin", who);
    const [request] = await until(() => ok<Asked[]>("workspace.request.list", { role: "decider" }, who), rows => rows.some(row => row.input?.id === id), "the exact star proposal");
    const worker = await until(() => database.work.tasks.list({ workspace: "default", actor, queue: "copilot.agents", limit: 20 }),
      rows => rows.some(row => row.kind === "copilot.proposal.run" && row.state === "waiting"), "the native action is waiting for its decider");
    const execute = worker.find(row => row.kind === "copilot.proposal.run")!;
    if (change === "rename") await ok("drive.file.update", { id, name: "Revised personal report.bin" }, who);
    if (change === "transfer") {
      await ok("drive.admin.file.transfer", { id, to: "ada" }, ada);
      await ok("drive.access.grant", { id, subject: { kind: "user", id: "bob" }, role: "viewer" }, ada);
      const viewer = await call("GET", routes.file(id), undefined, who);
      assert.deepEqual([viewer.status, viewer.body.owner.me, viewer.body.role], [200, false, "viewer"]);
    }
    assert.equal((await tool("workspace_request_decide", { id: request.id, decision: "approve" }, who)).isError, true);
    await ok("workspace.request.decide", { id: request.id, decision: "approve" }, who);
    const ended = await until(() => database.work.tasks.get(execute.id), task => task?.state === "done" || task?.state === "failed", "the approved operation settles");
    assert.equal(ended?.state, change === "none" ? "done" : "failed", JSON.stringify(ended?.error));
    assert.equal(Boolean((await call("GET", routes.file(id), undefined, who)).body.starred), change === "none");
    assert.deepEqual(await ok<Asked[]>("workspace.request.list", { role: "decider", states: ["waiting"] }, who), []);
  }
});

copilotScenario("a scheduled private agent message refers to the current calendar event and disappears with its session", async (context, db) => {
  const server = await workspace(context, db, MODULES + ",notifications");
  const { ok, ada } = server;
  const employee = await server.person("grace", "member");
  type AgentConversation = { session: string; notices: { title: string }[]; invitation?: { id: string; state: string } };
  const read = () => ok<AgentConversation>("copilot.agent.conversation.get", {}, employee);
  const before = await read();
  const profile = await ok<{ name: string; version: number }>("copilot.agent.get", {}, employee);
  const thread = () => ok<{ title: string }>("copilot.session.read", { id: before.session }, employee);
  assert.equal((await thread()).title, profile.name);
  const made = await ok<{ id: string }>("calendar.event.create", { title: "Budget review Thursday",
    time: { kind: "zoned", start: "2027-06-10T09:00", end: "2027-06-10T10:00", timeZone: "UTC" } }, employee);
  await ok("copilot.agent.call.configure", { enabled: true, onProposal: false, at: Date.now() + 600, calendarEvent: made.id, expectedVersion: 0 }, employee);
  const offered = await server.until(read, value => value.invitation?.state === "ringing", "the callback named by its employee");
  assert.equal(offered.session, before.session);
  assert.equal((await thread()).title, profile.name);
  await ok("copilot.agent.update", { name: "Lumen", expectedVersion: profile.version }, employee);
  assert.equal((await thread()).title, "Lumen");
  assert.ok(offered.notices[0].title.includes("Budget review Thursday"));
  const inbox = async (who: Headers) => (await ok<{ notifications: { title: string; body?: string; link?: string; resource?: unknown }[] }>("notifications.notification.list", { app: "copilot" }, who)).notifications;
  const delivered = await inbox(employee);
  assert.deepEqual(delivered.map(notice => [notice.title, notice.body, notice.link, notice.resource]), [
    ["It is time for the callback you scheduled.", undefined, "/#/chat/agent", undefined],
  ]);
  assert.deepEqual(await inbox(ada), [], "the organization's administrator does not receive the employee's notification");
  assert.deepEqual((await ok<AgentConversation>("copilot.agent.conversation.get", {}, ada)).notices, []);
  assert.equal((await server.capability("copilot.agent.call.respond", { id: offered.invitation!.id, decision: "accept" }, ada)).status, 404);
  await ok("copilot.agent.call.respond", { id: offered.invitation!.id, decision: "accept" }, employee);
  await script([{ text: "I can help reschedule that." }]);
  const started = await ok<{ id: string }>("copilot.run.start", { session: offered.session, prompt: "Can we move it to eleven?" }, employee);
  await server.until(() => ok<{ run: { state: string } }>("copilot.run.read", { id: started.id }, employee), result => result.run.state === "done", "a real private turn");
  assert.equal((await thread()).title, "Lumen");
  const sent = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { messages?: { content: unknown }[] }[];
  assert.ok(sent.some(request => JSON.stringify(request.messages ?? []).includes(made.id)));
  assert.equal((await server.capability("copilot.run.read", { id: started.id }, ada)).status, 404);
  await ok("calendar.event.delete", { event: made.id }, employee);
  assert.ok(!(await read()).notices[0].title.includes("Budget review Thursday"));
  await script([{ text: "I no longer see the event." }]);
  const next = await ok<{ id: string }>("copilot.run.start", { session: offered.session, prompt: "Is that event still there?" }, employee);
  await server.until(() => ok<{ run: { state: string } }>("copilot.run.read", { id: next.id }, employee), result => result.run.state === "done", "the event is checked again on the next turn");
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; messages?: { content: unknown }[] }[];
  assert.ok(!JSON.stringify(requests.filter(request => request.path === "/v1/chat/completions").at(-1)?.messages).includes(made.id));
  await ok("copilot.session.remove", { id: offered.session }, employee);
  assert.deepEqual((await read()).notices, []);
  assert.equal((await read()).invitation, undefined);
});
