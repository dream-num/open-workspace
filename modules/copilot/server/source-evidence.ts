import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import type { RunSourceCitation, RunSourceSelection } from "@open-workspace/copilot-contracts";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";

type ConnectionSelection = Extract<RunSourceSelection, { kind: "connection" }>;
type ExternalCitation = Extract<RunSourceCitation, { kind: "connection" }>;

/** Private run state. Store the read needed to check the evidence again, never the external response body. */
export interface SelectedReadProof {
  selection: ConnectionSelection;
  operation: string;
  arguments: Record<string, unknown>;
  digest: string;
  citations: ExternalCitation[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Property order is not part of the evidence. The order and content of returned records are. */
function resultDigest(data: unknown) {
  const serialized = JSON.stringify(data, (_key, value: unknown) => {
    const row = object(value);
    return row ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : value;
  });
  return createHash("sha256").update(serialized).digest("hex");
}

function safeHref(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("https://") || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.protocol === "https:") return url.href;
  } catch { return; }
}

/** Accept only the response produced by the read capability, never URLs or record IDs proposed by the model. */
export function captureSourceRead(selection: ConnectionSelection, operation: string, args: Record<string, unknown>, output: unknown): SelectedReadProof | undefined {
  const answer = object(output);
  if (!answer || answer.failed || answer.operation !== operation || typeof answer.connector !== "string" || !("data" in answer) || typeof answer.note !== "string") return;
  const citations: ExternalCitation[] = [];
  if (Array.isArray(answer.records)) {
    for (const entry of answer.records.slice(0, CONTEXT_MAX_RESOURCES)) {
      const row = object(entry);
      if (!row || typeof row.label !== "string" || !row.label.trim()) continue;
      const recordId = typeof row.recordId === "string" && row.recordId.length <= 2048 ? row.recordId : undefined;
      const href = safeHref(row.href);
      if (recordId || href) citations.push({ ...selection, operation, label: row.label.slice(0, 300), ...(recordId && { recordId }), ...(href && { href }) });
    }
  }
  if (!citations.length) citations.push({ ...selection, operation, label: answer.connector + " · " + operation });
  return { selection, operation, arguments: args, digest: resultDigest([answer.data, citations]), citations };
}

/** Re-enter the ordinary capability as the same caller. A refusal or different response invalidates the whole proof. */
export async function verifySourceRead(proof: SelectedReadProof, registry: CapabilityRegistry, context: ExecutionContext): Promise<boolean> {
  try {
    const { selection, operation } = proof;
    const response = await registry.execute("automation.connection.read", {
      connector: selection.connector, connection: selection.connection, operation, arguments: proof.arguments,
    }, context);
    return captureSourceRead(selection, operation, proof.arguments, response)?.digest === proof.digest;
  } catch { return false; }
}
