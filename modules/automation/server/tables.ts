import { randomUUID } from "node:crypto";
import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import {
  MOST_FOUND, meets, startsOnTable, TABLE_RECORD_ADDED, tableEvents, tableStarterOf, tableSteps, type TableCondition, type TableRecord, type TableTarget,
} from "@open-workspace/automation-contracts/tables";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { AutomationRepository, DocumentFlow, DocumentRun, RunActor, TableWatch } from "./repository.ts";

/*
 * Starters and steps from tables (F4; docs/design/automation.md, section 1). A table is a table or a named range of a
 * spreadsheet, read through the office module's `office.range.read` as whom a flow runs as, through the catalog's
 * pipeline, as Sites read a bound sheet (S2): automation opens no workbook and keeps none of its cells.
 *
 * - **A record is added.** Turning on a flow whose starter names a table reads the table once, as whom the flow will
 *   run as, and keeps how many records it holds (`automation_table_watches`). When the spreadsheet changes
 *   (`files.file.saved`, `office.document.changed`), each flow that watches it reads it again as its own runner and
 *   starts one run for each record after the ones it had seen, with the record in the run's input. A record is a row
 *   that holds something: a sheet gives its rows no ids, so "after the ones seen" is all a record can be told by.
 *   Fewer records than seen moves the count down and starts nothing.
 * - **Nothing is widened.** The read is the runner's own: someone who may not read the spreadsheet starts nothing
 *   from it, and a flow turned on by someone who lost access stays quiet until it is back. The published event names
 *   the row by ids; only the watching flow's run holds the record.
 * - **Loops and pace** as every starter (EVT-06): a change made in a chain of work the flow already ran in starts no
 *   run, and the organization's runs a minute and a day apply, each record over them recorded as suppressed.
 */

export type TableRead =
  | { state: "found"; sheet: { id: string; name: string }; range: string; headers: string[]; rows: (string | number | boolean | null)[][] }
  | { state: "missing"; missing: "sheet" | "name" | "table" };

/** The records of a table that hold something, each with its row. */
export function recordsOf(read: Extract<TableRead, { state: "found" }>): TableRecord[] {
  const top = Number(/^[A-Z]+(\d+)/i.exec(read.range)?.[1] ?? "1");
  const found: TableRecord[] = [];
  for (const [index, cells] of read.rows.entries()) {
    if (!cells.some((value) => value !== null && value !== "")) continue;
    found.push({ row: top + 1 + index, values: Object.fromEntries(read.headers.map((header, column) => [header, cells[column] ?? null]).filter(([header]) => header !== "")) });
  }
  return found;
}

/** What a scan of a watched table decides: the count to keep and the records to start runs for. */
export function scanOf(watch: Pick<TableWatch, "seen" | "added">, records: TableRecord[]): { seen: number; added: number; fresh: TableRecord[] } {
  if (records.length <= watch.seen) return { seen: records.length, added: watch.added, fresh: [] };
  const fresh = records.slice(watch.seen);
  return { seen: records.length, added: watch.added + fresh.length, fresh };
}

export interface TablesOptions {
  repository: AutomationRepository;
  registry: CapabilityRegistry;
  events: Events;
  runner: {
    runContext(run: Pick<DocumentRun, "workspace" | "actor" | "correlationId" | "event">, causation?: string): ExecutionContext;
    /** Starts one run of a live flow in a change of the store, by the rules of every starter. */
    begin(store: AutomationRepository, flow: DocumentFlow, run: DocumentRun, looped: boolean, runsPerDay: number): Promise<"started" | "duplicate" | "loop" | "limit" | "day">;
  };
  limits(workspace: string): Promise<{ runsPerDay: number }>;
  blocked(workspace: string): Promise<readonly string[]>;
  now?(): number;
}

const READ = "office.range.read";
const READ_BASE = "office.base.read";
const targetInput = (target: TableTarget) => ({ id: target.file, sheet: target.sheet, ...(target.table ? { table: target.table } : { name: target.name! }) });

export function startTables(options: TablesOptions) {
  const { repository, registry, events, runner } = options;
  const now = options.now ?? Date.now;
  const hasOffice = () => registry.definitions().some((definition) => definition.id === READ);
  const hasBase = () => registry.definitions().some((definition) => definition.id === READ_BASE);

  /** Reads a spreadsheet table or smart table through the office module's capability, as the caller and nobody else. */
  async function read(context: ExecutionContext, target: TableTarget): Promise<TableRead> {
    const { idempotencyKey: _key, ...asked } = context;
    if (target.isBase) {
      if (!hasBase()) throw new WorkspaceError("unavailable", "Smart tables are not available in this workspace, so a table cannot be read.", { retryable: false });
      try {
        const result = await registry.execute(READ_BASE, { id: target.file, ...(target.table ? { table: target.table } : {}), limit: 1000 }, asked) as {
          table: string;
          fields: { id: string; name: string }[];
          records: { id: string; values: Record<string, unknown> }[];
        };
        const headers = result.fields.map((f) => f.name);
        const rows = result.records.map((rec) =>
          headers.map((header) => {
            const val = rec.values[header];
            if (val === undefined || val === null) return null;
            if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
            return Array.isArray(val) ? val.join(", ") : JSON.stringify(val);
          }),
        );
        return { state: "found", sheet: { id: result.table, name: result.table }, range: "A1", headers, rows };
      } catch (problem) {
        if (isWorkspaceError(problem) && problem.code === "invalid_input" && /no table/i.test(problem.message)) {
          return { state: "missing", missing: "table" };
        }
        throw problem;
      }
    }
    if (!hasOffice()) throw new WorkspaceError("unavailable", "Spreadsheets are not available in this workspace, so a table cannot be read.", { retryable: false });
    return await registry.execute(READ, targetInput(target), asked) as TableRead;
  }
  const missingText = (missing: string) => `The ${missing === "name" ? "named range" : missing === "sheet" ? "worksheet" : "table"} the flow reads was deleted.`;

  /** What the checks before turning on find at a table starter, as whom the flow would run as (FLW-020). */
  async function verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
    if (!startsOnTable(definition)) return [];
    const error = (code: string, message: string, fix: string): FlowFinding => ({ severity: "error", code, message, fix, pointer: "/schedule/on/one/with/data" });
    const target = tableStarterOf(definition);
    if (!target) return [error("table_unnamed", "The starter names no table.", "Choose the spreadsheet, then its table or named range.")];
    if (Object.values(target).some((value) => typeof value === "string" && /^\s*\$\{/.test(value))) return [error("table_expression", "The starter names its table by an expression.", "Choose the table itself: a starter is set before anything runs.")];
    if (target.isBase ? !hasBase() : !hasOffice()) return [error("table_unavailable", "Spreadsheets and smart tables are not available in this workspace.", "Ask an administrator to install the office module, or choose another starter.")];
    try {
      const found = await read(context, target);
      if (found.state === "missing") return [error("table_missing", missingText(found.missing), "Choose the table again.")];
      return [];
    } catch (problem) {
      if (!isWorkspaceError(problem)) throw problem;
      return [error(`table_${problem.code}`, problem.message, problem.code === "forbidden" || problem.code === "not_found" ? "Ask for access to the spreadsheet, or choose one you can open." : "Ask an administrator, or choose another starter.")];
    }
  }

  /**
   * The watch a revision turned on keeps: the table's records counted now, as whom the flow will run as, so that only
   * the records added after this start runs. Nothing for a flow that starts on no table.
   */
  async function baseline(definition: FlowDocument, flow: string, revision: number, asked: ExecutionContext): Promise<TableWatch | undefined> {
    const target = tableStarterOf(definition);
    if (!target) return undefined;
    const found = await read(asked, target);
    if (found.state === "missing") throw new WorkspaceError("precondition_failed", `${missingText(found.missing)} Choose the table again, then turn the flow on.`);
    const at = now();
    return { workspace: asked.workspace, flow, revision, file: target.file, target, seen: recordsOf(found).length, added: 0, armedAt: at, checkedAt: at, version: 1 };
  }

  /** The context a watching flow reads in: as whom it runs as, an organization's flow as its service account with a guest's standing. */
  const readerOf = (flow: DocumentFlow, actor: RunActor, change: EventEnvelope): ExecutionContext => {
    const context = runner.runContext({ workspace: flow.workspace, actor, correlationId: change.correlationid, event: change.id });
    return actor.kind === "service" ? { ...context, role: "guest" } : context;
  };

  /** Reads a watched table again after its spreadsheet changed, and starts a run for each record added. */
  async function scan(watch: TableWatch, change: EventEnvelope) {
    const flow = await repository.documentFlow(watch.workspace, watch.flow);
    if (!flow) { await repository.removeTableWatch(watch.workspace, watch.flow); return { flow: watch.flow, started: 0, skipped: "deleted" }; }
    if (!flow.enabled || !flow.enabledBy || flow.activeRevision !== watch.revision) return { flow: flow.id, started: 0, skipped: "off" };
    const blocked = await options.blocked(flow.workspace);
    if (blocked.includes("office") || blocked.includes("automation")) return { flow: flow.id, started: 0, skipped: "blocked" };
    const actor = flow.enabledBy;
    let found: TableRead;
    try { found = await read(readerOf(flow, actor, change), watch.target); } catch (problem) {
      // Whom the flow runs as may no longer read the spreadsheet: it starts nothing from it until they may again.
      if (isWorkspaceError(problem) && problem.code !== "unavailable" && problem.code !== "internal") return { flow: flow.id, started: 0, skipped: problem.code };
      throw problem;
    }
    if (found.state === "missing") return { flow: flow.id, started: 0, skipped: "missing" };
    const { seen, added, fresh } = scanOf(watch, recordsOf(found));
    const { runsPerDay } = await options.limits(flow.workspace);
    const publisher = readerOf(flow, actor, change);
    let started = 0;
    await repository.atomically(async (store) => {
      if (!await store.advanceTableWatch(watch.workspace, watch.flow, watch.version, { seen, added, checkedAt: now() })) return;
      // A change in a chain of work this flow already ran in is its own doing: its records start no run (EVT-06).
      const looped = fresh.length > 0 && await store.documentRanInChain(flow.id, change.correlationid, `table:${watch.armedAt}:-`);
      for (const [index, record] of fresh.entries()) {
        const data = { flow: flow.id, file: watch.target.file, sheet: watch.target.sheet || (found.state === "found" ? found.sheet.id : "base"), ...(watch.target.table ? { table: watch.target.table } : { name: watch.target.name! }), row: record.row };
        const published = await events.publish(publisher, TABLE_RECORD_ADDED, data, { subject: watch.target.file });
        const run: DocumentRun = {
          id: randomUUID(), flow: flow.id, workspace: flow.workspace, revision: watch.revision, mode: "live", state: "queued", at: now(),
          event: `table:${watch.armedAt}:${watch.added + index + 1}`, correlationId: change.correlationid, actor,
          input: [{ ...published, data: { ...data, record: record.values, headers: found.state === "found" ? found.headers : [] } }],
        };
        if (await runner.begin(store, flow, run, looped, runsPerDay) === "started") started += 1;
      }
    });
    return { flow: flow.id, started };
  }

  /** The spreadsheet a change names, when some flow watches it. */
  const fileOf = (event: EventEnvelope) => (event.data as { id?: unknown } | undefined)?.id;

  events.subscribe({
    name: "automation.tables", types: ["files.file.saved", "office.document.changed"],
    async wants(event) {
      const file = fileOf(event);
      return typeof file === "string" && (await repository.tableWatches(event.workspace, file)).length > 0;
    },
    async handle(event) {
      const file = fileOf(event);
      if (typeof file !== "string") return;
      for (const watch of await repository.tableWatches(event.workspace, file)) await scan(watch, event);
    },
  });

  /** Find records: the records of a table that meet every condition, read as the caller. */
  async function find(input: TableTarget & { where?: TableCondition[]; limit?: number }, context: ExecutionContext) {
    if (Boolean(input.table) === Boolean(input.name)) throw new WorkspaceError("invalid_input", "Name the table or the named range to read, one of the two.", { detail: { fields: ["table", "name"] } });
    const found = await read(context, input);
    if (found.state === "missing") return { state: "missing", records: [], count: 0 };
    const where = input.where ?? [];
    const unknown = where.map((condition) => condition.header).filter((header) => !found.headers.includes(header));
    if (unknown.length) {
      throw new WorkspaceError("invalid_input", `The table has no column headed ${unknown.map((header) => `"${header}"`).join(", ")}. Its headers are: ${found.headers.filter(Boolean).join(", ")}.`, {
        detail: { fields: ["where"], allowed: { header: found.headers.filter(Boolean) } }, hint: "Choose one of the table's headers, then run it again.",
      });
    }
    const matching = recordsOf(found).filter((record) => where.every((condition) => meets(record.values[condition.header], condition)));
    return { state: "found", headers: found.headers, records: matching.slice(0, input.limit ?? MOST_FOUND), count: matching.length };
  }

  const definition: CapabilityDefinition = {
    id: tableSteps.find.id, version: 1, module: "automation", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: false,
    acts: [{ act: "read", resource: "drive.file", target: "file" }],
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
    input: tableSteps.find.input, output: tableSteps.find.output,
    description: "Finds the records of a spreadsheet's table or named range that meet every condition on their headers (equals, notEquals, contains, above, below, empty, notEmpty), read as the caller with their own access to the spreadsheet: each record with its row and its values by header, in the table's order. Answers state missing when the worksheet, table or named range was deleted. In a flow it is the step Find records, whose records a loop goes through field by field.",
  };
  const capabilities: Capability[] = [{ definition, run: (input, context) => find(input as unknown as Parameters<typeof find>[0], context) }];

  return { capabilities, verify, baseline, scan, read, events: Object.values(tableEvents) };
}

export type Tables = ReturnType<typeof startTables>;
