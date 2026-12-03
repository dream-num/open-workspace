import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { knowledgeCapabilities, type KnowledgePassage, type KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import type { RunSourceCitation, RunSourceSelection } from "@open-workspace/copilot-contracts";
import { fingerprintOf, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { OPERATIONS, type UsableOperation } from "./connections.ts";
import type { StoredRun } from "./repository.ts";
import { captureSourceRead, verifySourceRead, type SelectedReadProof } from "./source-evidence.ts";

export type SelectedConnection = Extract<RunSourceSelection, { kind: "connection" }>;
export interface SelectedRunSources {
  sourceSelection: RunSourceSelection[];
  connections: SelectedReadProof[];
  passages: { id: string; digest: string }[];
}

export const sourceSearch = knowledgeCapabilities.search.id;
export const sourceUnavailable = "The selected sources could not be verified. Choose a current source and try again.";
const unavailable = () => new WorkspaceError("forbidden", sourceUnavailable);
const MAX_PROOFS = 60;
const PAGE_SIZE = 10;

export function selectedSources(record: StoredRun): SelectedRunSources | undefined {
  return record.context && "sourceSelection" in record.context ? record.context : undefined;
}

export function sameSelection(left: RunSourceSelection[] = [], right: RunSourceSelection[] = []) {
  const keys = (items: RunSourceSelection[]) => items.map(item => item.kind === "workspace" ? JSON.stringify([item.type]) : JSON.stringify([item.connector, item.connection])).sort();
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right));
}

export function newSelection(selection: RunSourceSelection[]): SelectedRunSources {
  if (!Array.isArray(selection) || !selection.length || selection.length > CONTEXT_MAX_RESOURCES ||
      selection.some(item => !item || (item.kind === "workspace" ? !item.type : item.kind !== "connection" || !item.connector || !item.connection)))
    throw new WorkspaceError("invalid_input", "Choose one or more available sources for this conversation.");
  return { sourceSelection: structuredClone(selection), connections: [], passages: [] };
}

export function workspaceTypes(state: SelectedRunSources) {
  return state.sourceSelection.flatMap(item => item.kind === "workspace" ? [item.type] : []);
}

/** Discovery contains no records. Require the exact currently usable source before sending a query or replaying its data. */
export async function requireSelected(state: SelectedRunSources, registry: CapabilityRegistry, context: ExecutionContext) {
  const connections = state.sourceSelection.filter(item => item.kind === "connection");
  if (connections.length) {
    const usable = await registry.execute(OPERATIONS, {}, context) as UsableOperation[];
    if (!connections.every(item => usable.some(op => op.reads && op.connector === item.connector && op.connection === item.connection))) throw unavailable();
  }
  const types = workspaceTypes(state);
  if (types.length) {
    const { sources } = await registry.execute(knowledgeCapabilities.sources.id, {}, context) as { sources: { type: string }[] };
    if (!types.every(type => sources.some(source => source.type === type))) throw unavailable();
    if ((await registry.agentDecision(context, { id: sourceSearch, effect: "none" })).decision === "forbidden") throw unavailable();
  }
}

export function scopedQuery(state: SelectedRunSources, input: unknown) {
  const query = input as { type?: string; query?: string; limit?: number; cursor?: string } | null;
  const types = workspaceTypes(state);
  const type = query?.type ?? (types.length === 1 ? types[0] : undefined);
  if (!type || !types.includes(type) || !query?.query) throw unavailable();
  return { type, query: query.query, ranking: "keyword", limit: Math.min(query.limit ?? PAGE_SIZE, PAGE_SIZE), ...(query.cursor && { cursor: query.cursor }) };
}

export function rememberConnection(state: SelectedRunSources, connection: SelectedConnection, operation: string, args: unknown, output: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw unavailable();
  const proof = captureSourceRead(connection, operation, args as Record<string, unknown>, output);
  if (!proof) throw unavailable();
  const digest = fingerprintOf(operation, proof);
  if (state.connections.some(kept => fingerprintOf(operation, kept) === digest)) return;
  if (state.connections.length >= CONTEXT_MAX_RESOURCES) throw unavailable();
  state.connections.push(proof);
}

/** Persist only a fingerprint of precisely what the model will see. Drop untrusted search metadata. */
export function rememberPassages(state: SelectedRunSources, workspace: string, type: string, output: unknown) {
  const page = output as KnowledgeSearchPage | null;
  if (!page || !Array.isArray(page.passages) || page.passages.length > PAGE_SIZE ||
      page.passages.some(hit => !hit?.id || !hit.revision || hit.resource?.workspace !== workspace || hit.resource.type !== type)) throw unavailable();
  const receipts = page.passages.map(hit => ({ id: hit.id, digest: fingerprintOf(sourceSearch, hit) }));
  const fresh = receipts.filter(hit => !state.passages.some(kept => kept.id === hit.id && kept.digest === hit.digest));
  if (state.passages.length + fresh.length > MAX_PROOFS) throw unavailable();
  state.passages.push(...fresh);
  return { passages: page.passages, ...(page.nextCursor && { nextCursor: page.nextCursor }) };
}

/** A saved answer is as private as every record the model used, including earlier tool calls in this turn. */
export async function currentCitations(state: SelectedRunSources, registry: CapabilityRegistry, context: ExecutionContext): Promise<RunSourceCitation[]> {
  await requireSelected(state, registry, context);
  const citations: RunSourceCitation[] = [];
  for (const proof of state.connections) {
    if (!await verifySourceRead(proof, registry, context)) throw unavailable();
    citations.push(...proof.citations);
  }
  for (const receipt of state.passages) {
    const passage = await registry.execute(knowledgeCapabilities.get.id, { id: receipt.id }, context) as KnowledgePassage;
    if (fingerprintOf(sourceSearch, passage) !== receipt.digest) throw unavailable();
    citations.push({ kind: "workspace", passage });
  }
  const seen = new Set<string>();
  return citations.filter(hit => {
    const key = hit.kind === "workspace" ? hit.passage.id :
      JSON.stringify([hit.connector, hit.connection, hit.recordId ?? hit.href ?? [hit.operation, hit.label]]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
