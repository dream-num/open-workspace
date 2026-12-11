import type { CanonicalPassages, IndexedSource, NativeKnowledgeSource, PassageProjection, PassageSources } from "@open-workspace/server-core/knowledge";

export function passageSources() {
  const types = new Map<string, IndexedSource>();
  const queries = new Map<string, NativeKnowledgeSource>();
  const projections = new Map<string, PassageProjection>();
  const canonical = new Map<string, CanonicalPassages>();
  const port: PassageSources = {
    register(type, source) {
      if (queries.has(type) || types.has(type)) throw new Error("Two knowledge sources registered " + type);
      types.set(type, source);
      if (source.original) queries.set(type, { route: () => "index", ...source.original });
    },
    registerQuery(type, source) {
      if (queries.has(type) || types.has(type)) throw new Error("Two knowledge sources registered " + type);
      queries.set(type, source);
    },
    registerProjection(kinds, project, main) {
      for (const kind of kinds) {
        if (projections.has(kind)) throw new Error("Two knowledge projections registered " + kind);
        projections.set(kind, project);
        if (main) canonical.set(kind, main);
      }
    },
    canonical: kind => canonical.get(kind),
    projectionEvents: () => [...new Set([...new Set(canonical.values())].flatMap(source => source.events))],
    project(kind, snapshot) { return projections.get(kind)?.(kind, snapshot) ?? []; },
  };
  return { port, types, queries };
}
