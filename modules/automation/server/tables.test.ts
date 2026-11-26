import assert from "node:assert/strict";
import { test } from "node:test";
import { flowDslVersion, flowEvents, type FlowDocument } from "@open-workspace/automation-contracts";
import { meets, TABLE_RECORD_ADDED, tableEvents, tableStarterOf } from "@open-workspace/automation-contracts/tables";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { memoryAutomation } from "./memory.ts";
import { startRunner } from "./runner.ts";
import { recordsOf, scanOf, startTables } from "./tables.ts";

/*
 * Starters and steps from tables (F4): a flow on a table starts once per record added after it was turned on, read
 * as whom it runs as through `office.range.read`, never for its own records (EVT-06) and never for someone who may no
 * longer read the spreadsheet; Find records answers the records that meet its conditions. The spreadsheet here is a
 * stand-in for the office module's capability, which reads a table as headers and rows.
 */

const ada = { id: "ada", name: "Ada" };
const person = (who = ada): ExecutionContext => ({ workspace: "default", role: "member", actor: { ...who, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "test" });

function world() {
  let clock = Date.parse("2026-11-24T09:00:00.000Z");
  const now = () => clock;
  const repository = memoryAutomation();
  const tasks = createTasks({ repository: memoryTasks(), now });
  tasks.defineQueue({ name: "automation", concurrency: 4, timeoutMs: 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 1000, organizationShare: 4 });
  const events = createEvents({ outbox: memoryOutbox(), tasks, now });
  events.declare("automation", [...Object.values(flowEvents), ...Object.values(tableEvents)]);
  const fileEvent = { version: 1, description: "A file's content was saved.", data: { type: "object" as const, properties: { id: { type: "string" } } } };
  events.declare("files", [{ type: "files.file.saved", ...fileEvent }]);
  events.declare("office", [{ type: "office.document.changed", ...fileEvent }]);
  const registry = createRegistry();
  /** The stand-in spreadsheet: headers and rows of table t1 of worksheet s1, and whom it refuses. */
  const sheet = { headers: ["Name", "Amount"], rows: [["Ada", 10]] as (string | number | null)[][], refuse: new Set<string>(), reads: [] as string[] };
  const common = { version: 1, module: "office", description: "A stand-in.", output: { type: "object" }, execution: "inline", openWorld: false, idempotent: false } as const;
  registry.register([
    {
      definition: { ...common, acts: [{ act: "read", resource: "drive.file" }], id: "office.range.read", kind: "query", effect: "none", input: { type: "object" }, channels: ["http", "mcp", "automation"], requires: { scopes: ["read"] } },
      run: async (input: Record<string, unknown>, context: ExecutionContext) => {
        sheet.reads.push(context.actor.id);
        if (sheet.refuse.has(context.actor.id)) throw new WorkspaceError("forbidden", `${context.actor.name} may not read the spreadsheet.`);
        if (input.table !== "t1") return { state: "missing", missing: "table" };
        return { state: "found", sheet: { id: "s1", name: "Sheet1" }, range: `A3:B${3 + sheet.rows.length}`, headers: sheet.headers, rows: sheet.rows.map((row) => [...row]) };
      },
    },
    {
      // A step that adds a record to the table, as office.range.append would, and tells of the change in the run's chain.
      definition: { ...common, acts: [{ act: "edit", resource: "drive.file" }], id: "office.range.append", kind: "command", effect: "write", input: { type: "object" }, channels: ["http", "automation"], requires: { scopes: ["write"] } },
      run: async (input: Record<string, unknown>, context: ExecutionContext) => {
        const record = input.record as Record<string, string | number>;
        sheet.rows.push([record.Name ?? null, record.Amount ?? null]);
        await events.publish(context, "office.document.changed", { id: "book" }, { subject: "book" });
        return { state: "appended" };
      },
    },
  ]);
  const limits = { runsPerDay: 6000, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 };
  const runner = startRunner({ repository, tasks, events, registry, now, blocked: async () => [], limits: async () => limits });
  const tables = startTables({ repository, registry, events, runner, now, blocked: async () => [], limits: async () => limits });
  registry.register(tables.capabilities);
  const work = async () => { for (let pass = 0; pass < 12; pass++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };

  /** Turns on a flow on table t1 with these steps, as Ada: the table's records are counted then. */
  async function turnOn(steps: FlowDocument["do"], table = "t1") {
    const definition: FlowDocument = {
      document: { dsl: flowDslVersion, namespace: "default", name: "orders", version: "1.0.0" },
      schedule: { on: { one: { with: { type: TABLE_RECORD_ADDED, data: { file: "book", sheet: "s1", table } } } } }, do: steps,
    };
    await repository.putDocumentFlow({ id: "orders", workspace: "default", name: "Orders", owner: ada, createdAt: now(), enabled: true, activeRevision: 1, enabledBy: ada, starterEvent: TABLE_RECORD_ADDED });
    await repository.putRevision({ flow: "orders", workspace: "default", revision: 1, definition, savedAt: now(), verified: true });
    const findings = await tables.verify(person(), definition);
    const watch = await tables.baseline(definition, "orders", 1, person());
    if (watch) await repository.putTableWatch(watch);
    return { definition, findings };
  }
  /** A person saves the spreadsheet: what an editor's change tells. */
  const save = async () => { clock += 1000; await events.publish(person(), "files.file.saved", { id: "book" }, { subject: "book" }); await work(); };
  const runs = async () => (await repository.documentRuns("default", { flow: "orders", limit: 50 })).reverse();
  return { repository, registry, events, sheet, tables, turnOn, save, runs, work, now: () => clock };
}

test("a record's row and values, and the records a scan takes as added", () => {
  const read = { state: "found" as const, sheet: { id: "s1", name: "Sheet1" }, range: "B3:C6", headers: ["Name", "Amount", ""], rows: [["Ada", 1, "x"], [null, "", null], ["Bob", 2, null]] };
  assert.deepEqual(recordsOf(read), [{ row: 4, values: { Name: "Ada", Amount: 1 } }, { row: 6, values: { Name: "Bob", Amount: 2 } }], "an empty row is no record; a column with no header is left out");
  const records = recordsOf(read);
  assert.deepEqual(scanOf({ seen: 1, added: 4 }, records), { seen: 2, added: 5, fresh: [records[1]] });
  assert.deepEqual(scanOf({ seen: 3, added: 4 }, records), { seen: 2, added: 4, fresh: [] }, "fewer records move the count down and start nothing");
  assert.equal(tableStarterOf({ schedule: { on: { one: { with: { type: TABLE_RECORD_ADDED, data: { file: "f", sheet: "s", table: "t", name: "n" } } } } } }), undefined, "a table and a named range at once name nothing");
  assert.equal(meets(12, { header: "Amount", operator: "above", value: "9" }), true, "numbers compare as numbers");
  assert.equal(meets("ada", { header: "Name", operator: "equals", value: "ADA" }), true, "text compares without case");
  assert.equal(meets(null, { header: "Name", operator: "contains", value: "a" }), false);
  assert.equal(meets("", { header: "Name", operator: "empty" }), true);
});

test("F4: a flow on a table starts once for each record added after it was turned on, with the record in its input", async () => {
  const at = world();
  const { findings } = await at.turnOn([{ note: { set: { who: "${ $workflow.input[0].data.record.Name }" } } }]);
  assert.deepEqual(findings, []);
  assert.equal((await at.repository.tableWatch("default", "orders"))?.seen, 1, "the record already there starts nothing");
  at.sheet.rows.push(["Bob", 20], [null, null], ["Cy", 30]);
  await at.save();
  const runs = await at.runs();
  assert.deepEqual(runs.map((run) => run.state), ["done", "done"]);
  const inputs = runs.map((run) => (run.input as { type: string; data: Record<string, unknown> }[])[0]).sort((left, right) => Number(left.data.row) - Number(right.data.row));
  assert.deepEqual(inputs.map((event) => [event.type, event.data.record, event.data.row]), [[TABLE_RECORD_ADDED, { Name: "Bob", Amount: 20 }, 5], [TABLE_RECORD_ADDED, { Name: "Cy", Amount: 30 }, 7]]);
  assert.deepEqual(runs.map((run) => run.actor), [ada, ada], "each run runs as whom the flow was turned on by");
  // The published event names the row by ids; the record is in the run's input alone.
  const published = await at.events.list({ workspace: "default", type: TABLE_RECORD_ADDED, limit: 10 });
  assert.equal(published.length, 2);
  assert.ok(published.every((event) => !("record" in (event.data as object)) && (event.data as { file: string }).file === "book"));
  // The same change told again starts nothing more, and neither does a save that adds nothing.
  await at.save();
  assert.equal((await at.runs()).length, 2);
  assert.equal((await at.repository.tableWatch("default", "orders"))?.seen, 3);
});

test("F4, EVT-06: a record a flow adds to the table it watches starts no run of it", async () => {
  const at = world();
  await at.turnOn([{ copy: { call: "office.range.append:1@default", with: { id: "book", sheet: "s1", table: "t1", record: { Name: "${ \"copy of \" + $workflow.input[0].data.record.Name }" } } } }]);
  at.sheet.rows.push(["Bob", 20]);
  await at.save();
  const runs = await at.runs();
  assert.deepEqual(runs.map((run) => [run.state, run.reason ?? ""]).sort(), [["done", ""], ["suppressed", "loop"]]);
  assert.deepEqual(at.sheet.rows.map((row) => row[0]), ["Ada", "Bob", "copy of Bob"], "the copy was added once and was not copied again");
});

test("F4: a flow whose owner may no longer read the spreadsheet starts nothing, and the checks say so", async () => {
  const at = world();
  await at.turnOn([{ note: { set: { ok: true } } }]);
  at.sheet.refuse.add("ada");
  at.sheet.rows.push(["Bob", 20]);
  await at.save();
  assert.equal((await at.runs()).length, 0);
  assert.equal((await at.repository.tableWatch("default", "orders"))?.seen, 1, "what was not read is not counted as seen");
  const findings = await at.tables.verify(person(), (await at.repository.revision("default", "orders", 1))!.definition);
  assert.deepEqual(findings.map((finding) => finding.code), ["table_forbidden"]);
  // Access back, the record added meanwhile starts its run at the next change.
  at.sheet.refuse.delete("ada");
  await at.save();
  assert.equal((await at.runs()).length, 1);
});

test("F4: a starter that names a table that is gone fails its checks and is not turned on", async () => {
  const at = world();
  const definition: FlowDocument = { document: { dsl: flowDslVersion, namespace: "default", name: "x", version: "1.0.0" }, schedule: { on: { one: { with: { type: TABLE_RECORD_ADDED, data: { file: "book", sheet: "s1", table: "gone" } } } } }, do: [] };
  assert.deepEqual((await at.tables.verify(person(), definition)).map((finding) => finding.code), ["table_missing"]);
  await assert.rejects(at.tables.baseline(definition, "x", 1, person()), /deleted/);
  const unnamed: FlowDocument = { ...definition, schedule: { on: { one: { with: { type: TABLE_RECORD_ADDED, data: { file: "book" } } } } } };
  assert.deepEqual((await at.tables.verify(person(), unnamed)).map((finding) => finding.code), ["table_unnamed"]);
});

test("F4: Find records answers the records that meet every condition, each by its headers, read as the caller", async () => {
  const at = world();
  at.sheet.rows.push(["Bob", 20], ["Cy", 30], [null, null]);
  const found = await at.registry.execute("automation.table.find", { file: "book", sheet: "s1", table: "t1", where: [{ header: "Amount", operator: "above", value: 15 }], limit: 1 }, person()) as { records: unknown[]; count: number };
  assert.deepEqual(found, { state: "found", headers: ["Name", "Amount"], records: [{ row: 5, values: { Name: "Bob", Amount: 20 } }], count: 2 });
  await assert.rejects(at.registry.execute("automation.table.find", { file: "book", sheet: "s1", table: "t1", where: [{ header: "Total", operator: "empty" }] }, person()), /no column headed "Total"/);
  at.sheet.refuse.add("ada");
  await assert.rejects(at.registry.execute("automation.table.find", { file: "book", sheet: "s1", table: "t1" }, person()), (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden");
});
