import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createTimeService, durableEvents, epochMilliseconds, fixedClock, flowDslVersion, flowEvents, type FlowDocument, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import { startDurable } from "@open-workspace/automation-server/durable";
import { startRunner, type EngineStep } from "@open-workspace/automation-server/runner";
import { startSchedules } from "@open-workspace/automation-server/schedule";
import type { DocumentFlow } from "@open-workspace/automation-server/repository";
import type { ExecutionContext } from "@open-workspace/core/context";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { productLocalization } from "@open-workspace/server-core/localization";
import { createTasks } from "@open-workspace/server-core/tasks";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Durable runs (F3; EVT-04, FLW-030 to FLW-032), on SQLite and on PostgreSQL. Through the server as it is put
 * together, over HTTP and MCP: a run waits for a person's approval and branches on the answer; a run waits for a
 * time and an event and takes its failure path; an organization's flow runs as a service account an administrator
 * chose. On the database's own stores with a clock the test moves: a server that stops while a run waits, and another
 * that takes over, which does no step twice; flows that start every so often and some time after their last run.
 */

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms in vain; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface Decision { id: string; run: string; flow: string; message: string; state: string; approvers: { id: string }[]; asker: { id: string }; answeredBy?: { id: string }; note?: string }

async function workspace(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(context, {
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  if (pg) context.after(() => pg.stop());
  const tool = async <T>(name: string, input: object, headers: Headers): Promise<{ isError?: boolean; text: string; value: T }> => {
    const answer = await server.mcp("tools/call", { name, arguments: input }, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, `${name}: ${JSON.stringify(answer.body)}`);
    const text = result.content[0].text;
    return { ...(result.isError ? { isError: true } : {}), text, value: (result.isError ? undefined : JSON.parse(text)) as T };
  };
  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const done = async <T>(name: string, input: object, headers: Headers): Promise<T> => {
    const answer = await tool<T>(name, input, headers);
    assert.equal(answer.isError, undefined, `${name}: ${answer.text}`);
    return answer.value;
  };
  const hedy = await server.person("hedy", "admin");
  const ada = await server.person("ada", "member");
  const bob = await server.person("bob", "member");
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy);
  const run = (id: string, headers: Headers) => ok<FlowRunView>("automation.run.get", { id }, headers);
  const settled = (id: string, headers: Headers, state: string) => until(() => run(id, headers), (view) => view.state === state);
  const events = async (type: string) => (await ok<{ type: string; data: Record<string, unknown> }[]>("admin.event.list", { type }, hedy)).map((event) => event.data);
  return { ...server, tool, ok, done, hedy, ada, bob, run, settled, events };
}

const head = (name: string, title: string): FlowDocument["document"] => ({ dsl: flowDslVersion, namespace: "default", name, version: "1.0.0", title });
const exported = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });
const amountInput = { schema: { format: "json" as const, document: { type: "object", required: ["amount"], properties: { amount: { type: "number" } } } } };

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an absolute wait and a filtered list run from a saved flow over HTTP and MCP`, async (context) => {
    const { ok, done, app, ada, settled } = await workspace(context, engine);
    const assistant = await app("Ada's assistant", ada);
    const definition: FlowDocument = {
      document: head("deadlines", "Filter the tasks once the date arrives"),
      input: { schema: { format: "json", document: { type: "object", properties: { at: { type: "string" }, tasks: { type: "array", items: { type: "object" } } } } } },
      do: [
        { pause: { call: "automation.time.until:1@default", with: { at: "${ $workflow.input.at }" } } },
        { filter: { set: { items: "${ ($workflow.input.tasks) | map(select(.owner == \"Bob\")) }" }, export: exported("filter") } },
      ],
    };
    const flow = await done<FlowView>("automation_flow_create", { definition }, assistant.headers);
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);
    const input = { at: "2020-01-01T00:00:00Z", tasks: [{ owner: "Ada" }, { owner: "Bob" }] };
    const started = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live", input }, assistant.headers);
    const view = await settled(started.run, ada, "done");
    assert.deepEqual(view.steps.find((step) => step.name === "filter")?.outputValue, { items: [{ owner: "Bob" }] });
  });

  test(`${engine}: a saved Calendar offset starts once for a meeting created after enabling, over HTTP and MCP`, async (context) => {
    const { ok, done, ada, bob, run } = await workspace(context, engine);
    const calendars = await ok<{ id: string }[]>("calendar.calendar.list", {}, ada);
    const calendar = calendars[0].id;
    const definition: FlowDocument = {
      document: { ...head("meeting", "Before my meeting"), metadata: { calendarOffset: { calendar, anchor: "start", minutes: -1 } } },
      schedule: { on: { one: { with: { type: "calendar.occurrence.due" } } } },
      do: [{ meet: { set: { event: "${ $workflow.input[0].data.event }" } } }],
    };
    const draft = await done<FlowView>("automation_flow_create", { definition }, ada);
    await ok("automation.flow.turnon", { id: draft.id, revision: draft.draftRevision }, ada);
    const other = await done<FlowView>("automation_flow_create", { definition }, bob);
    const checked = await ok<{ findings: { code: string }[] }>("automation.flow.verify", { id: other.id, revision: other.draftRevision }, bob);
    assert.ok(checked.findings.some((finding) => finding.code === "calendar_offset"));
    const now = Date.now();
    const meeting = await ok<{ id: string }>("calendar.event.create", { calendar, title: "Report meeting", time: {
      kind: "instant", start: new Date(now + 66_000).toISOString(), end: new Date(now + 126_000).toISOString(),
    } }, ada);
    const runs = await until(() => ok<{ id: string; state: string }[]>("automation.run.list", { format: "document", flow: draft.id }, ada),
      entries => entries.some(entry => entry.state === "done"));
    assert.equal(runs.length, 1);
    assert.deepEqual((await run(runs[0].id, ada)).steps[0].outputValue, { event: meeting.id });
  });

  test(`${engine}: EVT-04 a run waits for a person's approval, named by the flow, and branches on the first answer, over HTTP and MCP`, async (context) => {
    const { ok, done, tool, capability, app, hedy, ada, bob, run, settled, events } = await workspace(context, engine);
    const assistant = await app("Ada's assistant", ada);
    const bobs = await app("Bob's assistant", bob);
    // The step is in the catalog of steps, as every step is.
    const functions = await ok<{ name: string }[]>("automation.function.list", {}, ada);
    assert.ok(functions.some((entry) => entry.name === "automation.decision.ask:1@default"));
    const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Payments", columns: ["Amount"] }, ada);
    const definition: FlowDocument = {
      document: head("payments", "Pay after approval"), input: amountInput,
      do: [
        { approve: { call: "automation.decision.ask:1@default", export: exported("approve"), with: { message: "Pay this invoice?", approvers: ["bob"] } } },
        { pay: { call: "flowsfixture.table.row.add:1@default", if: "${ $context.approve.approved }", with: { table: table.id, row: { Amount: "${ $workflow.input.amount }" } } } },
      ],
    };
    // An agent drafts and checks it over MCP; Ada turns it on herself and her assistant runs it.
    const flow = await done<FlowView>("automation_flow_create", { definition }, assistant.headers);
    const checked = await done<{ findings: { severity: string; code: string }[] }>("automation_flow_verify", { id: flow.id, revision: flow.draftRevision }, assistant.headers);
    assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);
    const first = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live", input: { amount: 1200 } }, assistant.headers);
    const waiting = await settled(first.run, ada, "waiting");
    assert.equal(waiting.reason, "Waiting for bob to approve or decline.");
    const asked = waiting.steps.find((step) => step.name === "approve")!;
    assert.deepEqual([asked.state, asked.awaiting?.for, asked.awaiting?.approvers?.map((entry) => entry.id)], ["waiting", "decision", ["bob"]]);

    // Bob, and only Bob, is asked; his assistant reads and answers it over MCP. Ada asks and does not answer.
    const pending = await done<Decision[]>("automation_decision_list", {}, bobs.headers);
    assert.deepEqual(pending.map((entry) => [entry.run, entry.message, entry.state, entry.asker.id]), [[first.run, "Pay this invoice?", "pending", "ada"]]);
    assert.deepEqual(await ok<Decision[]>("automation.decision.list", {}, ada), []);
    assert.equal((await capability("automation.decision.answer", { id: pending[0].id, approved: true }, ada)).status, 404);
    const answered = await done<Decision>("automation_decision_answer", { id: pending[0].id, approved: true, note: "Within budget." }, bobs.headers);
    assert.deepEqual([answered.state, answered.answeredBy?.id, answered.note], ["approved", "bob", "Within budget."]);
    assert.equal((await tool("automation_decision_answer", { id: pending[0].id, approved: false }, bobs.headers)).isError, true, "the first answer decides");
    const paid = await settled(first.run, ada, "done");
    assert.deepEqual(paid.steps.map((step) => [step.name, step.state]), [["approve", "done"], ["pay", "done"]]);
    assert.deepEqual((paid.steps[0].outputValue as { decision: string; by: { id: string } }).decision, "approved");
    assert.deepEqual((await ok<{ rows: Record<string, unknown>[] }>("flowsfixture.table.read", { table: table.id }, ada)).rows, [{ Amount: 1200 }]);

    // Declined over HTTP, the run goes on without paying.
    const second = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { amount: 90_000 } }, ada);
    await settled(second.run, ada, "waiting");
    const [decision] = await ok<Decision[]>("automation.decision.list", {}, bob);
    await ok("automation.decision.answer", { id: decision.id, approved: false, note: "Too much." }, bob);
    const declined = await settled(second.run, ada, "done");
    assert.deepEqual(declined.steps.map((step) => [step.name, step.state]), [["approve", "done"], ["pay", "skipped"]]);
    assert.deepEqual((await ok<Decision[]>("automation.decision.list", { state: "declined" }, bob)).map((entry) => entry.note), ["Too much."]);

    // Each change is a declared event: a decision asked and answered, a run that waits.
    assert.deepEqual((await events(durableEvents.decisionRequested.type)).map((data) => data.approvers), [["bob"], ["bob"]]);
    assert.deepEqual((await events(durableEvents.decisionAnswered.type)).map((data) => [data.decision, data.by]).sort(), [["approved", "bob"], ["declined", "bob"]]);
    assert.ok((await events(durableEvents.awaiting.type)).some((data) => data.id === first.run && data.for === "decision"));
    void hedy;
  });

  test(`${engine}: EVT-04 a run waits for a time and for a mail, then takes its failure path when a step fails for good`, async (context) => {
    const { ok, done, capability, app, ada, bob, settled, events } = await workspace(context, engine);
    const assistant = await app("Ada's assistant", ada);
    const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Invoices", columns: ["From"] }, ada);
    const definition: FlowDocument = {
      document: head("invoices", "File the reply"),
      do: [
        { pause: { wait: "PT1S" } },
        { reply: { listen: { to: { one: { with: { type: "flowsfixture.mail.received", data: { from: "erp@example.com" } } } } }, timeout: { after: "PT10M" }, export: exported("reply") } },
        { guard: {
          try: [{ file: { call: "flowsfixture.table.row.add:1@default", with: { table: table.id, row: { From: "${ $context.reply[0].data.from }" } } } }],
          catch: { errors: { with: { status: 403 } }, do: [{ tell: { call: "flowsfixture.chat.message.send:1@default", with: { space: "finance", text: "${ \"Could not file: \" + $error.title }" } } }] },
        } },
      ],
    };
    const flow = await done<FlowView>("automation_flow_create", { definition }, assistant.headers);
    const checked = await done<{ findings: { severity: string; code: string }[] }>("automation_flow_verify", { id: flow.id, revision: flow.draftRevision }, assistant.headers);
    assert.deepEqual(checked.findings.filter((finding) => finding.severity === "error"), []);
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, ada);
    // Ada loses her access to the table after turning the flow on: the step will fail for good.
    await ok("flowsfixture.table.access.set", { table: table.id, person: "ada", edit: false }, ada);
    const started = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live" }, assistant.headers);
    const timed = await settled(started.run, ada, "waiting");
    assert.equal(timed.steps[0].awaiting?.for, "time");
    const listening = await until(() => done<FlowRunView>("automation_run_get", { id: started.run }, assistant.headers), (view) => view.steps.some((step) => step.name === "reply" && step.state === "waiting"));
    assert.deepEqual([listening.steps[0].state, listening.steps[1].awaiting?.for, listening.steps[1].awaiting?.event], ["done", "event", "flowsfixture.mail.received"]);
    // A mail from someone else changes nothing; the one it waits for lets it go on.
    await ok("flowsfixture.mail.deliver", { from: "someone@example.com", subject: "Hello", text: "Hi" }, bob);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal((await ok<FlowRunView>("automation.run.get", { id: started.run }, ada)).state, "waiting");
    await ok("flowsfixture.mail.deliver", { from: "erp@example.com", subject: "Invoice 7", text: "1500" }, bob);
    // The run is her assistant's, and stays so after its waits: its failure path's message leaves the workspace, so it
    // waits for Ada's confirmation, which her assistant cannot give (decision 0042, AGP-031, section 13 item 3). The
    // step is seen waiting a moment before the run itself is.
    const asking = await until(() => ok<FlowRunView>("automation.run.get", { id: started.run }, ada), (view) => view.state === "done" || view.state === "failed" || (view.state !== "running" && view.steps.some((step) => step.name === "tell" && step.state !== "running")));
    const tell = asking.steps.find((step) => step.name === "tell");
    assert.deepEqual([asking.state, tell?.state, tell?.awaiting?.for], ["waiting", "waiting", "request"], JSON.stringify(asking.steps));
    assert.match(asking.reason ?? "", /^Waiting for ada to approve tell/);
    assert.deepEqual(await ok<unknown[]>("flowsfixture.chat.message.list", { space: "finance" }, ada), [], "nothing is sent before Ada's yes");
    assert.equal((await capability("workspace.request.decide", { id: tell!.awaiting!.request!, decision: "approve" }, assistant.headers)).status, 403, "an app does not decide for its person");
    await ok("workspace.request.get", { id: tell!.awaiting!.request! }, ada);
    await ok("workspace.request.decide", { id: tell!.awaiting!.request!, decision: "approve" }, ada);
    const ended = await settled(started.run, ada, "done");
    assert.deepEqual(ended.steps.map((step) => [step.name, step.state]), [["pause", "done"], ["reply", "done"], ["file", "failed"], ["guard", "done"], ["tell", "done"]]);
    assert.equal(ended.steps.find((step) => step.name === "guard")?.outputValue && (ended.steps.find((step) => step.name === "guard")!.outputValue as { status: number }).status, 403);
    const messages = await ok<{ text: string }[]>("flowsfixture.chat.message.list", { space: "finance" }, ada);
    assert.deepEqual(messages.map((message) => message.text), ["Could not file: ada can no longer edit Invoices."]);
    assert.ok((await events(durableEvents.awaiting.type)).some((data) => data.id === started.run && data.for === "event" && data.event === "flowsfixture.mail.received"));
  });

  test(`${engine}: an organization's flow runs as the service account an administrator chose, and stops once the account is turned off`, async (context) => {
    const { ok, done, capability, app, hedy, ada, run, settled } = await workspace(context, engine);
    const console = await app("Operations console", hedy, "read write administer");
    const issue = await ok<{ account: { id: string; name: string; version: number } }>("identity.serviceaccount.create", { name: "Invoices robot", purpose: "Files invoices for the finance team", responsible: "hedy" }, hedy);
    const robot = issue.account;
    // The account reaches only what it is given: the table, by name. The administrator's own access is not lent.
    const table = await ok<{ id: string }>("flowsfixture.table.create", { name: "Ledger", columns: ["Amount"] }, hedy);
    await ok("flowsfixture.table.access.set", { table: table.id, person: robot.id, edit: true }, hedy);
    await ok("flowsfixture.table.access.set", { table: table.id, person: "hedy", edit: false }, hedy);
    const definition: FlowDocument = { document: head("ledger", "Ledger"), input: amountInput, do: [{ book: { call: "flowsfixture.table.row.add:1@default", with: { table: table.id, row: { Amount: "${ $workflow.input.amount }" } } } }] };
    const flow = await ok<FlowView>("automation.flow.create", { definition }, hedy);
    // As Hedy the check fails, since she gave her own access away; as the account it passes.
    assert.equal((await capability("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, hedy)).status, 412);
    const on = await ok<FlowView>("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: robot.id }, hedy);
    assert.deepEqual([on.enabled, on.enabledBy, on.service?.id, on.service?.by.id], [true, { id: robot.id, name: "Invoices robot" }, robot.id, "hedy"]);
    // A member cannot make their flow the organization's, nor run the organization's.
    const own = await ok<FlowView>("automation.flow.create", { definition }, ada);
    assert.equal((await capability("automation.flow.turnon", { id: own.id, revision: own.draftRevision, serviceAccount: robot.id }, ada)).status, 403);
    // Its administrators run it, over HTTP and over MCP where administration is open to their app.
    const first = await done<{ run: string }>("automation_flow_run", { id: flow.id, mode: "live", input: { amount: 40 } }, console.headers);
    const booked = await settled(first.run, hedy, "done");
    assert.deepEqual(booked.actor, { id: robot.id, name: "Invoices robot" });
    assert.equal(booked.steps[0].inputValue, undefined, "an administrator sees what the run did, not what it read");
    assert.deepEqual((await ok<{ rows: unknown[] }>("flowsfixture.table.read", { table: table.id }, hedy)).rows, [{ Amount: 40 }]);
    // Turned off, the account runs nothing: the run stops with the reason; turned on again, the run is resumed.
    await ok("identity.serviceaccount.update", { id: robot.id, expectedVersion: robot.version, state: "disabled" }, hedy);
    const second = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live", input: { amount: 7 } }, hedy);
    const stopped = await settled(second.run, hedy, "failed");
    assert.equal(stopped.error?.code, "unauthenticated");
    assert.match(stopped.error?.message ?? "", /Invoices robot .* is turned off/);
    const current = (await ok<{ accounts: { id: string; version: number }[] }>("identity.serviceaccount.list", {}, hedy)).accounts.find((entry) => entry.id === robot.id)!;
    await ok("identity.serviceaccount.update", { id: robot.id, expectedVersion: current.version, state: "active" }, hedy);
    await ok("automation.run.resume", { id: second.run }, hedy);
    await settled(second.run, hedy, "done");
    assert.equal((await capability("automation.run.resume", { id: second.run }, ada)).status, 404);
    await ok("drive.access.grant", { id: flow.id, subject: { kind: "user", id: "ada" }, role: "viewer" }, hedy);
    const denied = await capability("automation.flow.run", { id: flow.id, mode: "live" }, ada);
    assert.deepEqual([denied.status, denied.body.message], [403, "Ledger is an organization's flow that runs as Invoices robot: its administrators run it."]);
    void run;
  });

  test(`${engine}: EVT-04 a server that stops while a run waits loses nothing; the one that takes over does no step twice; flows start every so often and after their last run`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const directory = mkdtempSync(join(tmpdir(), "workspace-durable-"));
    const database = await openWorkspaceDatabase(engine, { directory, ...(pg ? { url: await pg.database() } : {}) });
    t.after(async () => { await database.close(); await pg?.stop(); removeTestDirectory(directory); });
    const clock = fixedClock("2026-03-07T14:00:00.000Z");
    const now = () => epochMilliseconds(clock.now());
    const repository = database.automation;
    const notes: string[] = [];
    const ada = { id: "ada", name: "Ada" };
    const person: ExecutionContext = { workspace: "default", role: "member", actor: { ...ada, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test", localization: { ...productLocalization, timeZone: "America/New_York" } };
    function process() {
      const time = createTimeService({ clock });
      const tasks = createTasks({ repository: database.work.tasks, now });
      const events = createEvents({ outbox: database.work.outbox, tasks, now });
      events.declare("automation", [...Object.values(flowEvents), ...Object.values(durableEvents)]);
      tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 1000, organizationShare: 4 });
      const registry = createRegistry();
      registry.register([{
        definition: {
          acts: [{ act: "edit", resource: "drive.file" }], id: "notes.note.add", version: 1, module: "notes", kind: "command", description: "Adds a note, a stand-in for a step that changes something.",
          input: { type: "object", properties: { text: { type: "string" } } }, output: { type: "object" }, channels: ["http", "automation"], requires: { scopes: ["write"] },
          effect: "write", execution: "inline", idempotent: false, openWorld: false,
        },
        run: async (input) => { notes.push(String(input.text)); return { count: notes.length }; },
      }]);
      const steps: Record<string, EngineStep> = {};
      let schedules: ReturnType<typeof startSchedules> | undefined;
      const runner = startRunner({ repository, tasks, events, registry, blocked: async () => [], now, time, steps, waitDays: async () => 30,
        limits: async () => ({ runsPerDay: 6000, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }), ended: (run) => schedules!.ended(run) });
      Object.assign(steps, startDurable({ repository, tasks, events, runner, now, waitDays: async () => 30 }).steps);
      schedules = startSchedules({ repository, tasks, events, registry, runner, time, runsPerDay: async () => 6000 });
      const work = async () => { for (let pass = 0; pass < 12; pass++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };
      return { runner, schedules, work };
    }
    const document = (name: string, schedule: FlowDocument["schedule"] | undefined, steps: FlowDocument["do"]): FlowDocument =>
      ({ document: { ...head(name, name), metadata: { schedule: { timeZone: "America/New_York" } } }, ...(schedule ? { schedule } : {}), do: steps });
    async function turnOn(on: ReturnType<typeof process>, id: string, definition: FlowDocument) {
      await repository.putRevision({ flow: id, workspace: "default", revision: 1, definition, savedAt: now(), by: ada, verified: true });
      const schedule = await on.schedules.arm(definition, 1, person);
      let flow: DocumentFlow = { id, workspace: "default", name: id, owner: ada, createdAt: now(), enabled: true, activeRevision: 1, enabledBy: ada, ...(schedule ? { schedule } : {}) };
      await repository.atomically(async (store) => { flow = schedule ? await on.schedules.wait(store, flow) : (await store.putDocumentFlow(flow), flow); });
      return flow;
    }
    const runs = async (id: string) => (await repository.documentRuns("default", { flow: id, limit: 50 })).map((run) => [run.event, run.state]).sort();

    // A run waits a day; the server stops while it waits.
    const first = process();
    await turnOn(first, "daily", document("daily", undefined, [{ one: { call: "notes.note.add:1@default", with: { text: "one" } } }, { pause: { wait: "P1D" } }, { two: { call: "notes.note.add:1@default", with: { text: "two" } } }]));
    const { run } = await first.runner.start({ id: "run1", flow: "daily", workspace: "default", revision: 1, mode: "live", state: "queued", at: now(), correlationId: "c1", actor: ada, input: {} }, person);
    await first.work();
    assert.equal((await repository.documentRun("default", run.id))?.state, "waiting");
    // Another server, on the same database, takes over; across the change of the clocks the day ends at nine again.
    const second = process();
    clock.set("2026-03-08T12:59:00.000Z");
    await second.work();
    assert.equal((await repository.documentRun("default", run.id))?.state, "waiting");
    clock.set("2026-03-08T13:00:00.000Z");
    await second.work();
    assert.equal((await repository.documentRun("default", run.id))?.state, "done");
    assert.deepEqual(notes, ["one", "two"]);

    // Every 15 minutes: the first a quarter of an hour after it was turned on, each once.
    const every = await turnOn(second, "every", document("every", { every: "PT15M" }, [{ tick: { call: "notes.note.add:1@default", with: { text: "every" } } }]));
    assert.deepEqual([every.schedule?.every, every.schedule?.cron, every.schedule?.next?.at], ["PT15M", undefined, "2026-03-08T13:15:00.000Z"]);
    clock.set("2026-03-08T13:15:00.000Z");
    await second.work();
    clock.set("2026-03-08T13:30:00.000Z");
    await second.work();
    assert.deepEqual(await runs("every"), [["schedule:2026-03-08T13:15:00.000Z", "done"], ["schedule:2026-03-08T13:30:00.000Z", "done"]]);
    // Down for an hour: what was missed is passed over, and the one due runs once more by its policy.
    clock.set("2026-03-08T14:31:00.000Z");
    await second.work();
    const after = (await runs("every")).slice(2);
    assert.deepEqual(after, [["schedule:2026-03-08T13:45:00.000Z", "suppressed"], ["schedule:2026-03-08T14:30:00.000Z", "done"]]);
    assert.equal((await repository.documentFlow("default", "every"))?.schedule?.next?.at, "2026-03-08T14:45:00.000Z");
    await second.schedules.release(await repository.documentFlow("default", "every"));
    await repository.putDocumentFlow({ ...(await repository.documentFlow("default", "every"))!, enabled: false });

    // After: at once, then an hour after each run ends.
    clock.set("2026-03-09T09:00:00.000Z");
    const later = await turnOn(second, "after", document("after", { after: "PT1H" }, [{ tick: { call: "notes.note.add:1@default", with: { text: "after" } } }]));
    assert.equal(later.schedule?.after, "PT1H");
    await second.work();
    assert.equal((await repository.documentFlow("default", "after"))?.schedule?.next?.at, "2026-03-09T10:00:00.000Z");
    clock.set("2026-03-09T10:00:00.000Z");
    await second.work();
    assert.deepEqual(await runs("after"), [["schedule:2026-03-09T09:00:00.000Z", "done"], ["schedule:2026-03-09T10:00:00.000Z", "done"]]);
    assert.equal(notes.filter((note) => note === "after").length, 2);
  });
}
