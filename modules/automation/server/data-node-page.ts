import { createHash } from "node:crypto";
import { MAX_RUN_SAMPLE_ROWS, type DataSyncStepSummary } from "@open-workspace/automation-contracts/data-sync";
import { WorkspaceError } from "@open-workspace/core/errors";
import { pageBudget, paging } from "@open-workspace/server-core/agent-access";
import { textCost } from "@open-workspace/server-core/models";

const operations = ["count", "sum", "min", "max", "average"] as const;
type Aggregate = { operation: typeof operations[number]; column?: string };
export interface RowSelection {
  offset?: number;
  limit?: number;
  snapshot?: string;
  aggregate?: Aggregate;
}

export const rowSelection = {
  ...paging,
  snapshot: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Return the previous snapshot when continuing a page." },
  aggregate: {
    type: "object", additionalProperties: false, required: ["operation"],
    description: "Compute over all authorized rows across pages. Specify the numeric column except for row count.",
    properties: { operation: { enum: operations }, column: { type: "string", minLength: 1 } },
  },
};

// Only projected rows enter the reducer. Never put a caller-supplied expression into the query.
function reduceRows(rows: Record<string, unknown>[], columns: string[], { operation, column }: Aggregate) {
  if (column === undefined) {
    if (operation !== "count") throw new WorkspaceError("invalid_input", "Choose a numeric result column.");
    return { operation, value: rows.length, count: rows.length };
  }
  if (!columns.includes(column)) throw new WorkspaceError("invalid_input", "Choose a visible result column.");
  let count = 0;
  let value = 0;
  let coefficient = 0n;
  let places = 0;
  for (const row of rows) {
    if (!Object.hasOwn(row, column) || row[column] == null) continue;
    const cell = row[column];
    count++;
    if (operation === "count") continue;
    const n = typeof cell === "string" && /^[-+]?\d+(?:\.\d+)?$/.test(cell) ? Number(cell) : cell;
    if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) {
      throw new WorkspaceError("invalid_input", "The result column contains non-numeric or out-of-range values.");
    }
    if (operation === "min") value = count === 1 ? n : Math.min(value, n);
    else if (operation === "max") value = count === 1 ? n : Math.max(value, n);
    else {
      // Accumulate the decimal representations at a shared scale. Convert to the wire number only once.
      const [mantissa, exponent] = String(n).split("e");
      const scale = (mantissa.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
      if (scale > places) {
        coefficient *= 10n ** BigInt(scale - places);
        places = scale;
      }
      coefficient += BigInt(mantissa.replace(".", "")) * 10n ** BigInt(places - scale);
    }
  }
  if (operation === "sum" || operation === "average") {
    value = Number(String(coefficient) + "e-" + places);
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new WorkspaceError("invalid_input", "The total exceeds the supported range.");
  }
  if (operation === "count") return { operation, column, count, value: count };
  return { operation, column, count, value: count === 0 ? null : operation === "average" ? value / count : value };
}

/** Re-execute with current grants on every page. A changed result must never be stitched to an older one. */
export function selectRows(
  rows: Record<string, unknown>[],
  summary: DataSyncStepSummary,
  selection: RowSelection,
): DataSyncStepSummary {
  const { offset = 0, limit = MAX_RUN_SAMPLE_ROWS, aggregate } = selection;
  const snapshotOf = () => {
    const hash = createHash("sha256").update(JSON.stringify([summary.nodeId, summary.nodeVersion, summary.connectionId, summary.columnNames]));
    for (const row of rows) hash.update(JSON.stringify(row));
    return hash.digest("hex");
  };
  const snapshot = selection.snapshot;
  if (snapshot && snapshot !== snapshotOf()) {
    throw new WorkspaceError("conflict", "The result changed. Restart from the first page.");
  }
  if (aggregate) {
    if (summary.truncated) throw new WorkspaceError("precondition_failed", "The source row limit prevents a complete aggregate. Narrow the query.");
    return { ...summary, sampleRows: [], aggregate: reduceRows(rows, summary.columnNames, aggregate) };
  }
  const sampleRows = [];
  let cost = textCost(JSON.stringify({ ...summary, sampleRows: [], snapshot: "0".repeat(64), offset }));
  for (const row of rows.slice(offset, offset + Math.min(limit, MAX_RUN_SAMPLE_ROWS))) {
    cost += textCost(JSON.stringify(row)) + 1;
    // A single oversized row is split by the common context reader.
    if (sampleRows.length && cost > pageBudget - 32) break;
    sampleRows.push(row);
  }
  const next = offset + sampleRows.length;
  return { ...summary, sampleRows, offset, ...(next < rows.length ? { next, snapshot: snapshot ?? snapshotOf() } : {}) };
}
