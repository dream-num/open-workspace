import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgeAnswerInput, KnowledgeFilters, KnowledgePassage, KnowledgeSearchInput, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { LinkedSourceAllowed, NativeKnowledgeHit, NativeKnowledgeSource, SharedFileAccess } from "@open-workspace/server-core/knowledge";
import { type knowledgeService, passageId } from "./service.ts";

type Index = Pick<ReturnType<typeof knowledgeService>, "get" | "search">;
type Position = [source: string, after?: string];
const indexed = "";
const missing = () => new WorkspaceError("not_found", "This passage is unavailable.");
const invalidCursor = () => new WorkspaceError("invalid_input", "The cursor does not belong to this search.");
const samePlace = (a: ResourceRef, b: ResourceRef) => a.type === b.type && a.id === b.id && a.workspace === b.workspace &&
  a.source?.connection === b.source?.connection && a.source?.id === b.source?.id;

export function workspaceSearch(index: Index, queries: ReadonlyMap<string, NativeKnowledgeSource>, key: () => Buffer,
  disabled: (workspace: string) => Promise<ReadonlySet<string>>,
  enabled: (workspace: string, module: string, places: readonly ResourceRef[]) => Promise<boolean>,
  indexedEvidence: (ids: string[], filters: KnowledgeFilters, context: ExecutionContext, shared?: SharedFileAccess) => Promise<KnowledgePassage[]>) {
  // Source identifiers are stable for links. Neither an identifier nor a signed cursor grants read access.
  function signed(label: string, value: unknown) {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    const tag = createHmac("sha256", key()).update(label + "\n" + payload).digest("base64url");
    return payload + "." + tag;
  }
  function unpack(label: string, token: string, failure: () => Error) {
    const [payload, tag, extra] = token.split(".");
    if (!payload || !tag || extra !== undefined) throw failure();
    const expected = createHmac("sha256", key()).update(label + "\n" + payload).digest();
    const actual = Buffer.from(tag, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw failure();
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  }
  function passage(hit: NativeKnowledgeHit): KnowledgePassage {
    const { key: sourceKey, places: _places, ...rest } = hit;
    return { ...rest, id: "source." + signed("knowledge.source", [hit.resource, sourceKey]) };
  }
  function valid(hit: NativeKnowledgeHit, workspace: string, type: string) {
    return hit.resource.workspace === workspace && hit.resource.type === type && hit.key && hit.revision && hit.text &&
      (hit.anchor.kind !== "source" || /^#\/[a-zA-Z0-9]/.test(hit.anchor.href)) && !hit.places?.some(p => p.workspace !== workspace);
  }
  function inScope(hit: NativeKnowledgeHit, module: string, scope: KnowledgeFilters) {
    if (scope.module && scope.module !== module || scope.type && scope.type !== hit.resource.type) return false;
    if (scope.field ? scope.field !== (hit.field ?? "body") : hit.field === "formula") return false;
    if (scope.from !== undefined || scope.to !== undefined) {
      if (!hit.updatedAt || hit.updatedAt < (scope.from ?? -Infinity) || hit.updatedAt >= (scope.to ?? Infinity)) return false;
    }
    if (scope.person && !hit.people?.some(p => p.toLowerCase() === scope.person!.trim().toLowerCase())) return false;
    return !scope.place || !!hit.places?.some(p => samePlace(p, scope.place!));
  }
  function allowed(workspace: string): LinkedSourceAllowed {
    return async (module, place) => (!place || place.workspace === workspace) && await enabled(workspace, module, place ? [place] : []);
  }
  type Reopen = (type: string) => Promise<ReadonlyMap<string, NativeKnowledgeHit> | undefined>;
  type Checks = Map<string, Promise<boolean>>;
  // Only identical organization settings can be shared. Use a new map for each
  // provider response and each group of concurrent rechecks, never for grants.
  function placeEnabled(workspace: string, provider: NativeKnowledgeSource, hit: NativeKnowledgeHit, checks?: Checks) {
    const { module } = provider;
    const places = hit.places ?? [];
    if (!checks) return enabled(workspace, module, places);
    const scope = JSON.stringify([module, hit.resource.type, places]);
    if (!checks.has(scope)) checks.set(scope, enabled(workspace, module, places));
    return checks.get(scope)!;
  }
  async function moduleEnabled(workspace: string, module: string) {
    return !(await disabled(workspace)).has(module) && await enabled(workspace, module, []);
  }
  async function native(id: string, context: ExecutionContext, group?: { reopen: Reopen; modules: Checks; places: Checks }) {
    const [resource, key] = unpack("knowledge.source", id.slice(7), missing) as [ResourceRef, string];
    const provider = queries.get(resource.type);
    if (resource.workspace !== context.workspace || !provider) throw missing();
    const active = group?.modules.get(provider.module) ?? moduleEnabled(context.workspace, provider.module);
    group?.modules.set(provider.module, active);
    if (!await active) throw missing();
    const page = await group?.reopen(resource.type);
    const hit = page ? page.get(id) : await provider.get(context, resource, key, allowed(context.workspace));
    if (!hit || !valid(hit, context.workspace, resource.type) || hit.key !== key || !samePlace(hit.resource, resource) ||
      !await placeEnabled(context.workspace, provider, hit, page ? group?.places : undefined)) throw missing();
    return { hit, provider };
  }
  async function get(id: string, context: ExecutionContext) {
    if (!id.startsWith("source.")) return index.get(id, context);
    return { ...passage((await native(id, context)).hit), id };
  }
  async function evidence(refs: NonNullable<KnowledgeAnswerInput["evidence"]>, filters: KnowledgeFilters, context: ExecutionContext, shared?: SharedFileAccess) {
    const changed = () => new WorkspaceError("precondition_failed", "The selected sources changed. Search again.");
    const localIds = refs.map(r => r.id).filter(id => !id.startsWith("source."));
    const current = new Map((await indexedEvidence(localIds, filters, context, shared)).map(p => [p.id, p]));
    for (const ref of refs) {
      if (!ref.id.startsWith("source.")) continue;
      if (shared || filters.entity || filters.entityType) throw changed();
      try {
        const { hit, provider } = await native(ref.id, context);
        if (!inScope(hit, provider.module, filters)) throw changed();
        current.set(ref.id, { ...passage(hit), id: ref.id });
      } catch (error) {
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled"].includes(error.code)) throw changed();
        throw error;
      }
    }
    return refs.map(ref => {
      const hit = current.get(ref.id);
      if (!hit || hit.revision !== ref.revision) throw changed();
      return hit;
    });
  }
  async function search(input: KnowledgeSearchInput, context: ExecutionContext, shared?: Parameters<Index["search"]>[2]): Promise<KnowledgeSearchPage> {
    if (input.from !== undefined && input.to !== undefined && input.from >= input.to)
      throw new WorkspaceError("invalid_input", "The end of a search period must follow its start.");
    if (input.place && input.place.workspace !== context.workspace) throw new WorkspaceError("invalid_input", "The search place must belong to this organization.");
    // The shared service's allowlist, graph entities, and bitemporal historical queries (`asOf`/`knownAt`) run against indexed resources only.
    if (shared || input.entity || input.entityType || input.asOf !== undefined || input.knownAt !== undefined || !queries.size) return index.search(input, context, shared);
    if (!input.query.trim()) return { passages: [] };
    const { workspace } = context;
    const off = await disabled(workspace);
    const providers = new Map<string, NativeKnowledgeSource>();
    for (const [type, provider] of queries) {
      if (provider.route?.(input) === "index" || off.has(provider.module) || input.type && type !== input.type || input.module && provider.module !== input.module ||
        input.place && !provider.placeTypes?.includes(input.place.type)) continue;
      if (await enabled(workspace, provider.module, input.place ? [input.place] : [])) providers.set(type, provider);
    }
    if (!providers.size && !input.cursor?.startsWith("sources.")) return index.search(input, context);
    const { cursor, limit = 20, ...filters } = input;
    // Include the caller and every filter, in a canonical order independent of the JSON sent by HTTP or MCP.
    const q = createHash("sha256").update(JSON.stringify([workspace, context.actor.kind, context.actor.id, context.actor.agent?.id,
      context.delegation?.grant, context.localization?.uiLocale, input.query, input.module, input.type,
      input.place && [input.place.type, input.place.id, input.place.source?.connection, input.place.source?.id],
      input.field, input.person, input.from, input.to, input.ranking, input.entityType, input.expandEntities])).digest("hex");
    const label = "knowledge.sources " + q;
    let pending: Position[];
    if (cursor?.startsWith("sources.")) pending = unpack(label, cursor.slice(8), invalidCursor) as Position[];
    else if (cursor) return index.search(input, context);
    else {
      const nativeOnly = !!(input.type && providers.has(input.type) && providers.get(input.type)?.route?.(input) !== "both") ||
        [...providers.values()].some(provider => provider.route?.(input) === "native");
      pending = [...(nativeOnly ? [] : [indexed]), ...Array.from(providers.keys()).sort()].map(type => [type]);
    }
    const passages: KnowledgePassage[] = [];
    const indexedIds = new Map<string, string>();
    const unavailable = new Set<string>();
    let conflicts: KnowledgeSearchPage["conflicts"];
    let facts: KnowledgeSearchPage["facts"];
    async function read([type, after]: Position, count: number): Promise<KnowledgeSearchPage> {
      const request = { ...filters, limit: count, cursor: after };
      if (type === indexed) return index.search(request, context);
      const provider = providers.get(type);
      if (!provider) return { passages: [] };
      try {
        const page = await provider.search(context, request, allowed(workspace));
        if (page.hits.length > count || page.nextCursor !== undefined && page.nextCursor === after) throw new Error("A native source returned an invalid page.");
        const accepted: KnowledgePassage[] = [];
        const checks: Checks = new Map();
        for (const hit of page.hits) {
          if (!valid(hit, workspace, type) || !inScope(hit, provider.module, input)) continue;
          if (!await placeEnabled(workspace, provider, hit, checks)) continue;
          const result = passage(hit);
          if (provider.route?.(input) === "native") indexedIds.set(result.id, passageId(hit.resource, hit.key));
          accepted.push(result);
        }
        return { passages: accepted, nextCursor: page.nextCursor };
      } catch (error) {
        // An unconfigured or inaccessible personal source contributes no results. A selected source reports its own error.
        if (isWorkspaceError(error) && ["not_found", "forbidden", "not_enabled", "not_configured"].includes(error.code)) return { passages: [] };
        if (!input.type && !input.module && isWorkspaceError(error) && ["unavailable", "rate_limited", "timeout"].includes(error.code)) {
          unavailable.add(provider.module);
          return { passages: [] };
        }
        throw error;
      }
    }
    while (passages.length < limit && pending.length) {
      const remaining = limit - passages.length;
      const count = Math.min(remaining, pending.length, 4);
      const share = Math.max(1, Math.floor(remaining / pending.length));
      const group = pending.splice(0, count);
      const pages = await Promise.all(group.map(position => read(position, share)));
      for (let row = 0; row < share; row++)
        for (const page of pages) if (page.passages[row]) passages.push(page.passages[row]);
      pages.forEach((page, i) => {
        if (group[i][0] === indexed && page.conflicts?.length) {
          conflicts = page.conflicts;
          facts = page.facts;
        }
        if (page.nextCursor) pending.push([group[i][0], page.nextCursor]);
      });
    }
    // Another product can still be listing its matches when an earlier result is edited or its share ends.
    const localIds = passages.filter(hit => !hit.id.startsWith("source.")).map(hit => hit.id);
    localIds.push(...indexedIds.values());
    const currentLocal = new Map((await indexedEvidence(localIds, input, context)).map(hit => [hit.id, hit]));
    // Only the final recheck can share a read. Neither the candidate phase nor
    // opening a citation later may supply the original for this result page.
    const batches = new Map<string, ReturnType<Reopen>>();
    const reopen: Reopen = async type => {
      const source = providers.get(type);
      if (!source?.getMany) return;
      if (!batches.has(type)) {
        const refs = passages.filter(p => p.resource.type === type && p.id.startsWith("source.")).map(({ id }) => {
          const [resource, key] = unpack("knowledge.source", id.slice(7), missing) as [ResourceRef, string];
          return { id, resource, key };
        });
        batches.set(type, source.getMany(context, refs, allowed(workspace)));
      }
      return batches.get(type);
    };
    const reopened: KnowledgePassage[] = [];
    for (let i = 0; i < passages.length; i += 4) {
      const group = { reopen, modules: new Map<string, Promise<boolean>>(), places: new Map<string, Promise<boolean>>() };
      const batch = await Promise.all(passages.slice(i, i + 4).map(async hit => {
        try {
          if (!hit.id.startsWith("source.")) {
            const fresh = currentLocal.get(hit.id);
            return fresh?.revision === hit.revision ? fresh : undefined;
          }
          const { hit: fresh, provider } = await native(hit.id, context, group);
          if (fresh.revision !== hit.revision || !inScope(fresh, provider.module, input)) return;
          // An occurrence-specific search can find the very same indexed passage. Keep its stable citation only
          // after both readers authorize it, and preserve the live citation for a different segment time.
          const id = indexedIds.get(hit.id);
          const local = id && currentLocal.get(id);
          if (local && local.revision === fresh.revision && local.updatedAt === fresh.updatedAt && local.text === fresh.text) return local;
          return passage(fresh);
        } catch (error) {
          if (isWorkspaceError(error) && ["forbidden", "not_found", "not_enabled"].includes(error.code)) return undefined;
          if (!input.type && !input.module && hit.id.startsWith("source.") && isWorkspaceError(error) && ["unavailable", "rate_limited", "timeout"].includes(error.code)) {
            const module = queries.get(hit.resource.type)?.module;
            if (module) unavailable.add(module);
            return undefined;
          }
          throw error;
        }
      }));
      for (const hit of batch) if (hit) reopened.push(hit);
    }
    return {
      passages: reopened,
      ...(unavailable.size ? { unavailableModules: [...unavailable].sort() } : {}),
      ...(pending.length ? { nextCursor: "sources." + signed(label, pending) } : {}),
      ...(conflicts ? { conflicts, ...(facts ? { facts } : {}) } : {}),
    };
  }
  return { search, get, evidence };
}
