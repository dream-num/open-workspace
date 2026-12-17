import type { FlowDocument } from "@open-workspace/automation-contracts";
import { readFlow, walk } from "@open-workspace/automation-contracts/tree";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { knowledgeGraphCapabilities as graph, type DescribedType, type GraphContext, type OntologyDescription } from "@open-workspace/core/knowledge";
import { TRACE_REFS_DRIVERS_EVENTS } from "@open-workspace/core/trace-propagation";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { expressionBody, isExpression, parse, references } from "@open-workspace/automation-contracts/expression";
import { clarify } from "./draft-clarification.ts";
import { negativeRisk, personalRisk, quotedMaterial, relatedRead, riskRead, riskRequired, stateEquality } from "./starter-words.zh-CN.ts";

const observed = TRACE_REFS_DRIVERS_EVENTS.externalRefObserved;
const contextId = graph.context.id;
type Reader = Pick<CapabilityRegistry, "execute">;
type Observation = { kind: "observation"; type: string; state?: string };
type Lookup = { kind: "lookup"; entity?: string; type?: string; risk: boolean };
type Scope = Observation | Lookup;
export interface BusinessIntent {
  term?: DescribedType;
  ambiguous?: boolean;
  states: string[];
  query?: string;
  entity?: string;
  lookup: boolean;
  personal: boolean;
  risk: boolean;
}

async function vocabulary(registry: Reader, context: ExecutionContext) {
  const schema = await registry.execute(graph.describe.id, {}, { ...context, idempotencyKey: undefined }) as OntologyDescription;
  return schema.types;
}

const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();

/** Only published names in the request can select a mapping. Neighbours in a search result cannot. */
export async function businessIntent(
  registry: Reader, context: ExecutionContext, description: string, sample: GraphContext | undefined,
  catalog: ReadonlyMap<string, CatalogEntry>,
): Promise<BusinessIntent | undefined> {
  if (!sample || !catalog.has(contextId)) return;
  const plain = description.replace(quotedMaterial, " ");
  const terms: DescribedType[] = [];
  if (sample.types.some(type => type.startsWith("org.")) && catalog.has(graph.describe.id)) {
    const text = normalize(plain);
    const tokens = new Set(text.match(/[a-z0-9_.-]+/g));
    const named = (name: string) => {
      const key = normalize(name);
      return /^[a-z0-9_.-]+$/.test(key) ? tokens.has(key) : key.length > 1 && text.includes(key);
    };
    // A missing optional schema must not widen a generated outside starter.
    const types = await vocabulary(registry, context).catch(() => []);
    for (const term of types) {
      if (sample.types.includes(term.id) && term.id.startsWith("org.") && (named(term.id) || term.aliases?.some(named))) terms.push(term);
    }
  }
  const term = terms.length === 1 ? terms[0] : undefined;
  const states = new Set<string>();
  for (const pattern of [stateEquality, /\b(?:state|status)\s*(?:is|equals|=|becomes)\s*["“]([^"”]+)["”]/gi]) {
    for (const match of description.matchAll(pattern)) states.add(match[1].trim());
  }
  const negative = negativeRisk.test(plain) || /\b(?:no|without) (?:current )?risks?\b/i.test(plain);
  const risk = !negative && (riskRequired.test(plain) || /\bonly if\b[^.]{0,50}\brisks?\b/i.test(plain));
  const personal = personalRisk.test(plain) || /\b(?:my|personal|all visible)\b[^.]{0,40}\brisks?\b/i.test(plain);
  const lookup = risk || relatedRead.test(plain) || riskRead.test(plain) || /\b(?:related|relationships?|linked|risks?|graph)\b/i.test(plain);
  const names = Array.from(description.matchAll(quotedMaterial), match => match[0].slice(1, -1).trim());
  // A quoted action label is not a named risk. A non-unique search can still be read,
  // but it cannot authorize a write on the first matching record.
  const targets = sample.entities.filter(item => item.name && names.includes(item.name) && (!term?.outside || item.type === term.id));
  const target = targets.length === 1 && !sample.sample?.truncated ? targets[0] : undefined;
  const query = target?.name ?? (names.length === 1 && !personal && !risk ? names[0] : undefined);
  return { term, ambiguous: terms.length > 1, states: [...states], lookup, risk, personal, query, entity: target?.id };
}

function readsResult(input: unknown, name: string): boolean {
  if (isExpression(input)) {
    try { return references(parse(expressionBody(input))).some(ref => ref.variable === "context" && ref.path[0] === name); }
    catch { return false; }
  }
  return !!input && typeof input === "object" && Object.values(input).some(value => readsResult(value, name));
}

function filters(term: DescribedType, state?: string) {
  return { connectionId: term.outside!.connectionId, recordType: term.outside!.recordType, ...(state && { lastSeenStatus: state }) };
}

function bind(document: FlowDocument, scope: Scope) {
  document.document.metadata = { ...document.document.metadata, businessScope: scope };
}

/** Materialize predicates in the workflow itself. The model supplies no connection or graph IDs. */
export function compileBusinessScope(document: FlowDocument, intent: BusinessIntent | undefined, entries: ReadonlyMap<string, CatalogEntry>) {
  const filter = document.schedule?.on?.one?.with;
  if (filter?.type === observed) {
    const term = intent?.term;
    if (!intent || !term?.outside || !term.lifecycle?.includes(observed)) clarify("source");
    const { states } = intent;
    const state = states[0];
    if (states.length > 1 || state && !term.states?.includes(state)) clarify("state");
    const data = (filter.data ?? {}) as Record<string, unknown>;
    const required = filters(term, state);
    if (Object.entries(required).some(([field, value]) => field in data && data[field] !== value)) {
      return ["Remove conflicting starter filters. The workspace binds the record type, connection and observed state."];
    }
    if (!state && "lastSeenStatus" in data) return ["Do not assume a status filter without an explicit equality."];
    filter.data = { ...data, ...required };
    bind(document, { kind: "observation", type: term.id, ...(state && { state }) });
    return [];
  }
  if (!intent?.lookup) return [];
  const nodes = [...walk(readFlow(document))];
  const calls = nodes.filter(node => node.kind === "call");
  const reads = calls.filter(node => node.function.split(":")[0] === contextId);
  if (!intent.term && !intent.entity && !intent.query && !intent.risk && !reads.length) return [];
  if (intent.ambiguous) clarify("target");
  if (reads.length !== 1 || reads[0] !== nodes[0]) return ["Start with one scoped knowledge.graph.context read."];
  const root = reads[0];
  if (!("with" in root.task)) return ["Provide graph context inputs."];
  const changes = calls.filter(node => entries.get(node.function.split(":")[0])?.effect !== "none");
  if (intent.entity) {
    root.task.with = { entity: intent.entity };
  } else if ((intent.term || intent.query) && changes.length) {
    clarify("target");
  } else if (intent.query) {
    root.task.with = { ...(intent.term && { type: intent.term.id }), query: intent.query };
  } else if (intent.personal && !intent.term) {
    // The graph's empty selector is the authenticated caller's scope. A keyword
    // search is a different operation and would miss records without that word.
    root.task.with = {};
  } else if (intent.term) {
    clarify("target");
  }
  if (intent.entity || intent.term || intent.query || intent.personal) {
    // A second unbound search can mix unrelated records into the result of an otherwise scoped lookup.
    for (const call of calls.slice(1)) {
      const id = call.function.split(":")[0];
      const input = "with" in call.task ? call.task.with : undefined;
      if (entries.get(id)?.effect === "none" && /\.(list|search|list[A-Z]\w*)$/.test(id) && !readsResult(input, root.name)) {
        return ["Use the relations of the first graph read. Do not independently search or list unrelated records."];
      }
    }
  }
  if (intent.risk && changes.length) {
    if (!intent.entity && (!intent.personal || Object.keys(root.task.with ?? {}).length)) clarify("target");
    const test = riskGuard(root.name, intent.entity);
    for (const node of changes) node.task.if = test;
  }
  if (intent.entity || intent.risk && changes.length) bind(document, {
    kind: "lookup", ...(intent.entity && { entity: intent.entity }), ...(intent.term?.outside && { type: intent.term.id }), risk: intent.risk && changes.length > 0,
  });
  return [];
}

function riskGuard(step: string, entity?: string) {
  const source = "$context." + step;
  const predicate = entity ? source + ".risks | contains(" + JSON.stringify([{ entity }]) + ")" : source + ".sample.risks > 0";
  return "${ " + predicate + " }";
}

/** Both verification and resumed runs validate a saved binding against the current caller's vocabulary. */
export async function businessScopeValid(
  registry: Pick<CapabilityRegistry, "execute" | "definitions">, context: ExecutionContext, document: FlowDocument,
) {
  const scope = document.document.metadata?.businessScope as Scope | undefined;
  if (scope === undefined) return true;
  if (!scope || typeof scope !== "object") return false;
  const reader = { ...context, channel: "automation" as const, idempotencyKey: undefined };
  if (scope.kind === "observation") {
    const filter = document.schedule?.on?.one?.with;
    if (filter?.type !== observed || typeof scope.type !== "string") return false;
    const term = (await vocabulary(registry, reader)).find(item => item.id === scope.type);
    if (!term?.outside || !term.lifecycle?.includes(observed)) return false;
    if (scope.state !== undefined && (!scope.state || !term.states?.includes(scope.state))) return false;
    const data = filter.data as Record<string, unknown> | undefined;
    return data?.lastSeenStatus === scope.state && Object.entries(filters(term, scope.state)).every(([key, value]) => data?.[key] === value);
  }
  if (scope.kind !== "lookup" || typeof scope.risk !== "boolean" || (!scope.entity && !scope.risk)) return false;
  const nodes = readFlow(document);
  const root = nodes[0];
  if (root?.kind !== "call" || root.function.split(":")[0] !== contextId || !("with" in root.task) || root.task.if) return false;
  const params = root.task.with ?? {};
  if (Object.keys(params).length !== (scope.entity ? 1 : 0) || params.entity !== scope.entity) return false;
  if (scope.entity !== undefined) {
    if (typeof scope.entity !== "string" || !scope.entity || scope.entity.includes("${")) return false;
    const current = await registry.execute(contextId, { entity: scope.entity }, reader) as GraphContext;
    if (!current.entities.some(item => item.id === scope.entity && (!scope.type || scope.type === item.type))) return false;
  }
  if (scope.risk) {
    const guard = riskGuard(root.name, scope.entity);
    const effects = new Map(registry.definitions().map(entry => [entry.id, entry.effect]));
    for (const node of walk(nodes)) {
      if (node.kind === "call" && effects.get(node.function.split(":")[0]) !== "none" && node.task.if !== guard) return false;
    }
  }
  return true;
}

/** A completed read can be replayed after an approval or a wait. Its old risk cannot authorize a new effect. */
export async function currentRisk(registry: Reader, context: ExecutionContext, document: FlowDocument) {
  const scope = document.document.metadata?.businessScope as Scope | undefined;
  if (scope?.kind !== "lookup" || !scope.risk) return true;
  const current = await registry.execute(contextId, scope.entity ? { entity: scope.entity } : {}, context) as GraphContext;
  return current.risks.some(risk => scope.entity === undefined || risk.entity === scope.entity);
}
