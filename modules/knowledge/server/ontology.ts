import { createHash } from "node:crypto";
import type { ServiceDisplay } from "@open-workspace/core/configuration";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { DescribedRelation, DescribedType, OntologyDescription } from "@open-workspace/core/knowledge";
import { coreRelations, coreTypes, type FactDeclaration, type FactEnd, type OntologyRelation, type OntologyType } from "@open-workspace/core/ontology";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { ModuleManifest } from "@open-workspace/server-core/module";
import type { GraphEntity, GraphFact } from "./repository.ts";
import { coreDisplayZhCN } from "./settings.zh-CN.ts";

const coreDisplay: ServiceDisplay = { name: "Core", translations: { "zh-CN": coreDisplayZhCN } };

/*
 * The registry of the ontology (KNO-010, KNO-011): the core's types and relations and what the loaded modules declare
 * in their manifests, and the reading of a module's event into the facts it states. The manifests were checked when the
 * server started (server-core, manifest.ts); nothing here trusts a client, and nothing is drawn by a model: a fact is
 * what a module's event says for certain, taken from the resource the declaration names.
 */

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const identity = (ref: ResourceRef) => [ref.type, ref.id, ref.source?.connection ?? null, ref.source?.id ?? null];

/** The entity a resource or a principal is, as a type: the same thing stated by two sources is one entity. */
export function entityOf(workspace: string, type: string, of: { resource: ResourceRef } | { principal: string }): GraphEntity {
  if ("resource" in of) return { id: hash(["entity", workspace, type, "resource", ...identity(of.resource)]), type, resource: of.resource };
  return { id: hash(["entity", workspace, type, "principal", of.principal]), type, principal: of.principal };
}
export const relationId = (workspace: string, type: string, from: string, to: string) => hash(["relation", workspace, type, from, to]);

/** Extracts the source's own timestamp from event data when present, falling back to the event time (U.2). */
function sourceTimeOf(event: EventEnvelope, data: Record<string, unknown>): number | undefined {
  for (const field of ["effectiveAt", "validFrom", "startsAt", "joinedAt", "savedAt", "updatedAt", "createdAt"]) {
    const raw = data[field];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  const eventMs = Date.parse(event.time);
  return Number.isFinite(eventMs) && eventMs >= 0 ? eventMs : undefined;
}

function sourceEndTimeOf(data: Record<string, unknown>): number | null {
  for (const field of ["validTo", "endsAt", "expiresAt"]) {
    const raw = data[field];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}
/** An id an event carries: a string that is not empty, or a number. */
const idIn = (data: Record<string, unknown>, field: string) => {
  const value = data[field];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value !== "" && value.length <= 512 ? value : undefined;
};

export interface StatedFacts { resource: ResourceRef; facts: GraphFact[] }
export interface Ontology {
  /** The types and relations for an organization that turned these modules off. */
  describe(off: ReadonlySet<string>): OntologyDescription;
  /** Whether an event of this type states facts. */
  feeds(type: string): boolean;
  /** The resource types facts are taken from, for the module to say at start which of them nothing offers to the index. */
  sourceTypes(): string[];
  /** The facts an event states, by the resource each is taken from. */
  facts(event: EventEnvelope): StatedFacts[];
}

export function ontologyOf(manifests: readonly Pick<ModuleManifest, "id" | "knowledge">[], labels?: Readonly<Record<string, ServiceDisplay>>): Ontology {
  const declaring = manifests.filter(manifest => manifest.knowledge);
  const byEvent = new Map<string, { module: string; fact: FactDeclaration }[]>();
  for (const { id, knowledge } of declaring) {
    for (const fact of knowledge?.facts ?? []) byEvent.set(fact.event, [...byEvent.get(fact.event) ?? [], { module: id, fact }]);
  }

  function end(of: FactEnd, event: EventEnvelope, data: Record<string, unknown>): GraphEntity | undefined {
    if ("actor" in of) {
      // The workspace's own work, a retention run or a migration, is nobody's: it states no fact about an actor.
      const type = event.actorkind === "person" ? "Person" : event.actorkind === "agent" ? "Agent" : undefined;
      return type && event.actorid ? entityOf(event.workspace, type, { principal: event.actorid }) : undefined;
    }
    if ("principal" in of) {
      const principal = idIn(data, of.principal);
      return principal ? entityOf(event.workspace, of.type, { principal }) : undefined;
    }
    const id = idIn(data, of.id);
    return id ? entityOf(event.workspace, of.type, { resource: { workspace: event.workspace, type: of.resource, id } }) : undefined;
  }

  return {
    feeds: type => byEvent.has(type),
    sourceTypes: () => [...new Set([...byEvent.values()].flat().map(({ fact }) => fact.source.resource))],
    facts(event) {
      const data = (event.data ?? {}) as Record<string, unknown>;
      const stated = new Map<string, StatedFacts>();
      for (const { module, fact } of byEvent.get(event.type) ?? []) {
        // An event type belongs to the module that declares it; a fact of another module's event was refused at start.
        if (event.module !== module) continue;
        if (fact.when) {
          const value = data[fact.when.field];
          const text = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
          if (fact.when.in ? text === undefined || !fact.when.in.includes(text) : text !== undefined && Boolean(fact.when.notIn?.includes(text))) continue;
        }
        const source = idIn(data, fact.source.id);
        if (!source) continue;
        const resource: ResourceRef = { workspace: event.workspace, type: fact.source.resource, id: source };
        const key = JSON.stringify(identity(resource));
        const entry = stated.get(key) ?? { resource, facts: [] };
        const sourceTime = sourceTimeOf(event, data);
        const validTo = sourceEndTimeOf(data);
        for (const relation of fact.relations) {
          const from = end(relation.from, event, data), to = end(relation.to, event, data);
          if (!from || !to || from.id === to.id) continue;
          entry.facts.push({
            id: relationId(event.workspace, relation.type, from.id, to.id),
            type: relation.type,
            from,
            to,
            module,
            origin: "module",
            ...(sourceTime !== undefined ? { validFrom: sourceTime, sourceTime } : {}),
            ...(validTo !== null ? { validTo } : {}),
          });
        }
        if (entry.facts.length) stated.set(key, entry);
      }
      return [...stated.values()];
    },
    describe(off) {
      const on = declaring.filter(manifest => !off.has(manifest.id));
      const facts = on.flatMap(manifest => manifest.knowledge?.facts ?? []);
      const resources = new Map<string, Set<string>>();
      const lifecycle = new Map<string, Set<string>>();
      for (const binding of on.flatMap(manifest => manifest.knowledge?.bindings ?? [])) {
        resources.set(binding.type, (resources.get(binding.type) ?? new Set()).add(binding.resource));
        lifecycle.set(binding.type, new Set([...lifecycle.get(binding.type) ?? [], ...binding.events]));
      }
      const events = new Map<string, Set<string>>();
      for (const fact of facts) {
        for (const relation of fact.relations) {
          events.set(relation.type, (events.get(relation.type) ?? new Set()).add(fact.event));
          for (const side of [relation.from, relation.to]) {
            if ("resource" in side) resources.set(side.type, (resources.get(side.type) ?? new Set()).add(side.resource));
          }
        }
      }
      const displayOf = (module: string) => labels?.[module] ?? (module === "core" ? coreDisplay : undefined);
      const type = (module: string, entry: OntologyType): DescribedType => {
        const display = displayOf(module);
        return {
          id: entry.id, module, ...(display ? { moduleDisplay: display } : {}), description: entry.description, ...(entry.sameAs ? { sameAs: entry.sameAs } : {}), ...(entry.kindOf ? { kindOf: entry.kindOf } : {}),
          properties: (entry.properties ?? []).map(property => ({ id: property.id, description: property.description, ...(property.sameAs ? { sameAs: property.sameAs } : {}) })),
          resources: [...resources.get(entry.id) ?? []].sort(),
          ...(lifecycle.has(entry.id) && { lifecycle: [...lifecycle.get(entry.id)!].sort() }),
        };
      };
      const relation = (module: string, entry: OntologyRelation): DescribedRelation => {
        const display = displayOf(module);
        return {
          id: entry.id, module, ...(display ? { moduleDisplay: display } : {}), description: entry.description, ...(entry.sameAs ? { sameAs: entry.sameAs } : {}), ...(entry.inverseOf ? { inverseOf: entry.inverseOf } : {}),
          ...(entry.from ? { from: [...entry.from] } : {}), ...(entry.to ? { to: [...entry.to] } : {}), events: [...events.get(entry.id) ?? []].sort(),
        };
      };
      return {
        types: [...coreTypes.map(entry => type("core", entry)), ...on.flatMap(manifest => (manifest.knowledge?.types ?? []).map(entry => type(manifest.id, entry)))],
        relations: [...coreRelations.map(entry => relation("core", entry)), ...on.flatMap(manifest => (manifest.knowledge?.relations ?? []).map(entry => relation(manifest.id, entry)))],
      };
    },
  };
}
