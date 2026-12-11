import { createHash, createHmac, randomUUID } from "node:crypto";
import { knowledgeOcrSettings, searchBackendSettings as backendKeys } from "@open-workspace/core/knowledge";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { RegionPolicyService } from "@open-workspace/server-core/region";
import type { Authorization, CallerSearchTokens } from "@open-workspace/server-core/authorization";
import { hydrate, projection } from "./ranker.ts";
import type { IndexCandidate, IndexQuery, KnowledgeRepository, SearchCheckpoint } from "./repository.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const unavailable = () => new WorkspaceError("unavailable", "The configured OpenSearch index is unavailable. Check its connection in Admin.", { retryable: true });
interface Binding { termKey: Buffer; address: string; target: string; stamp: string; requireEnabled: boolean; index: string; region?: string; user?: string }
type Hit = { _id: string; _source: { revision: string }; sort: [number, string] };

export function openSearch(store: KnowledgeRepository, configuration: ConfigurationService, key: () => Buffer, active: (workspace: string) => Promise<boolean>, policy?: RegionPolicyService, authorization?: Authorization) {
  async function binding(workspace: string, requireEnabled: boolean): Promise<Binding | undefined> {
    const at = { organization: workspace };
    if (requireEnabled && !await configuration.value<boolean>(backendKeys.enabled, at)) return;
    if (!await active(workspace)) return;
    const settings = await configuration.snapshot(at);
    if (requireEnabled && !(await settings.resolve(backendKeys.enabled, at)).value) return;
    const input = (await settings.resolve(backendKeys.address, at)).value;
    if (!input || typeof input !== "string") return;
    const url = URL.parse(input);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    const address = url.href.replace(/\/+$/, "");
    const region = (await settings.resolve(backendKeys.region, at)).value as string | undefined;
    const user = (await settings.resolve(backendKeys.user, at)).value as string | undefined;
    const hasCredential = (await settings.resolve(backendKeys.password, at)).set;
    if (hasCredential && url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    const versions = await Promise.all(Object.values(backendKeys).map(async name => (await settings.stored(name, "organization", at)).version));
    const signingKey = key();
    const index = "ows-knowledge-v2-" + createHmac("sha256", signingKey).update(workspace).digest("hex").slice(0, 32);
    const termKey = createHmac("sha256", signingKey).update("knowledge:words:" + workspace).digest();
    return { termKey, address, target: digest(JSON.stringify([address, index, region, user])), stamp: versions.join(","), requireEnabled, index, region, user };
  }
  policy?.declareProviders("knowledge", async workspace => {
    const address = await configuration.value<string>(backendKeys.address, { organization: workspace });
    const region = address && await configuration.value<string>(backendKeys.region, { organization: workspace });
    const ocr = await configuration.value<string>(knowledgeOcrSettings.address, { organization: workspace });
    const ocrRegion = ocr && await configuration.value<string>(knowledgeOcrSettings.region, { organization: workspace });
    return [...address ? [{ id: "knowledge.opensearch", name: "OpenSearch", kind: "search", region, stores: true, processes: true }] : [],
      ...ocr ? [{ id: "knowledge.ocr", name: "Document Intelligence", kind: "ocr", region: ocrRegion, stores: true, processes: true }] : []];
  });
  async function request(b: Binding, ctx: ExecutionContext, method: string, path: string, body?: string, contentType = "application/json") {
    const password = await configuration.secret(backendKeys.password, { organization: ctx.workspace });
    const destination = new URL(b.address).hostname;
    const target = { service: "knowledge.opensearch", region: b.region, destination };
    await policy?.check(ctx, "send", target);
    const actions = method === "GET" || method === "HEAD" || path.endsWith("/_search") ? ["process"] as const : ["process", "store"] as const;
    for (const action of actions) {
      // A cluster without a declared region is outside the deployment. The default local region only describes our own stores.
      if (!b.region && (await policy?.decide(ctx, action, target))?.limited) throw new WorkspaceError("forbidden", "Declare the search cluster region before using a restricted destination.");
      await policy?.check(ctx, action, target);
    }
    // Secret resolution and policy checks can span a settings change. Reset versions survive, including a switch away and back.
    const current = await binding(ctx.workspace, b.requireEnabled);
    if (current?.target !== b.target || current.stamp !== b.stamp) throw unavailable();
    const headers: Record<string, string> = { "content-type": contentType };
    if (password) headers.authorization = b.user ? "Basic " + Buffer.from(b.user + ":" + password).toString("base64") : "Bearer " + password;
    try { return await fetch(b.address + path, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(7000) }); }
    catch { throw unavailable(); }
  }
  const word = (b: Binding, value: string) => createHmac("sha256", b.termKey).update(value).digest("hex");
  const tokens = (b: Binding, field: string, values: readonly string[]) => values.map(value => word(b, field + "\0" + value));
  async function ensure(b: Binding, ctx: ExecutionContext) {
    const location = "/" + b.index;
    const existing = await request(b, ctx, "HEAD", location);
    if (existing.ok) return;
    if (existing.status !== 404) throw unavailable();
    const created = await request(b, ctx, "PUT", location, JSON.stringify({ mappings: { dynamic: "strict", properties: {
      words: { type: "text", analyzer: "whitespace" }, pid: { type: "keyword" }, resource: { type: "keyword" }, revision: { type: "keyword" },
      module: { type: "keyword" }, type: { type: "keyword" }, version: { type: "long" },
      acl_tokens: { type: "keyword" }, labels: { type: "keyword" }, entity_ids: { type: "keyword" }, entity_types: { type: "keyword" },
    } } }));
    if (!created.ok && !(await request(b, ctx, "HEAD", location)).ok) throw unavailable();
  }
  async function state(workspace: string) {
    const selected = await configuration.value<boolean>(backendKeys.enabled, { organization: workspace }) === true;
    const b = await binding(workspace, false);
    if (!b) return { enabled: selected, configured: false, current: false };
    const checkpoint = await store.searchCheckpoint(workspace, b.target);
    return { enabled: selected, configured: true, current: !(await store.searchChanges(workspace, checkpoint, 1)).length };
  }
  async function test(ctx: ExecutionContext) {
    const b = await binding(ctx.workspace, false);
    if (!b) return { ok: false, state: "not_configured" };
    try {
      const root = await request(b, ctx, "GET", "/");
      if (!root.ok || (await root.json() as { version?: { distribution?: string } }).version?.distribution !== "opensearch") return { ok: false, state: "incompatible" };
      await ensure(b, ctx);
      const probe = "probe-" + randomUUID(), path = "/" + b.index + "/_doc/" + probe;
      const wrote = await request(b, ctx, "PUT", path + "?refresh=wait_for", JSON.stringify({ pid: probe, words: probe }));
      if (!wrote.ok) throw unavailable();
      try {
        const found = await request(b, ctx, "POST", "/" + b.index + "/_search", JSON.stringify({ size: 1, query: { term: { pid: probe } } }));
        if (!found.ok || (await found.json() as { hits: { hits: { _id: string }[] } }).hits.hits[0]?._id !== probe) throw unavailable();
      } finally { if (!(await request(b, ctx, "DELETE", path + "?refresh=wait_for")).ok) throw unavailable(); }
      return { ok: true, state: "ready" };
    } catch { return { ok: false, state: "unavailable" }; }
  }
  async function next(workspace: string) {
    const b = await binding(workspace, true);
    if (!b) return;
    const previous = await store.searchCheckpoint(workspace, b.target);
    const changes = await store.searchChanges(workspace, previous, 20);
    return changes.length ? { b, previous, changes } : undefined;
  }
  async function sync(ctx: ExecutionContext, signal: AbortSignal) {
    const work = await next(ctx.workspace);
    if (!work) return;
    const { b, changes } = work;
    let previous: SearchCheckpoint = work.previous;
    const current = async () => {
      signal.throwIfAborted();
      if ((await binding(ctx.workspace, true))?.target !== b.target) throw new WorkspaceError("precondition_failed", "The organization's search connection changed.");
    };
    await current(); await ensure(b, ctx);
    for (const change of changes) {
      let after = "";
      const resource = word(b, "resource\0" + change.key);
      for (;;) {
        const entries = await store.searchExport(ctx.workspace, change.key, after, 64);
        if (!entries.length) break;
        const { allow, labels } = await projection(authorization, entries[0].resource);
        const body = entries.flatMap(entry => [
          JSON.stringify({ index: { _id: entry.id, version: change.version, version_type: "external_gte" } }),
          JSON.stringify({ pid: entry.id, resource, revision: word(b, "revision\0" + entry.revision), version: change.version, module: entry.module, type: entry.type,
            acl_tokens: tokens(b, "acl", allow), labels: tokens(b, "labels", labels),
            entity_ids: tokens(b, "entity", entry.entityIds), entity_types: tokens(b, "type", entry.entityTypes),
            words: entry.words.split(" ").filter(Boolean).map(value => word(b, value)).join(" ") }),
        ]).join("\n") + "\n";
        await current();
        const wrote = await request(b, ctx, "POST", "/" + b.index + "/_bulk?refresh=wait_for", body, "application/x-ndjson");
        if (!wrote.ok || (await wrote.json() as { errors: boolean }).errors) throw unavailable();
        after = entries[entries.length - 1].id;
        if (entries.length < 64) break;
      }
      await current();
      const cleaned = await request(b, ctx, "POST", "/" + b.index + "/_delete_by_query?refresh=true&conflicts=proceed", JSON.stringify({
        query: { bool: { filter: [{ term: { resource } }, { range: { version: { lt: change.version } } }] } },
      }));
      if (!cleaned.ok) throw unavailable();
      const cleanup = await cleaned.json() as { timed_out?: boolean; failures?: unknown[]; version_conflicts?: number };
      if (cleanup.timed_out || cleanup.failures?.length || cleanup.version_conflicts) throw unavailable();
      await current();
      await store.saveSearchCheckpoint(ctx.workspace, b.target, previous, change);
      previous = change;
    }
  }
  async function ranker(ctx: ExecutionContext, acl?: CallerSearchTokens) {
    const b = await binding(ctx.workspace, true);
    if (!b) return;
    const checkpoint = await store.searchCheckpoint(ctx.workspace, b.target);
    if (!checkpoint.version || (await store.searchChanges(ctx.workspace, checkpoint, 1)).length) return;
    const rank = async (query: IndexQuery): Promise<IndexCandidate[]> => {
      const candidates: IndexCandidate[] = [];
      let after = query.after;
      for (;;) {
        if ((await binding(ctx.workspace, true))?.target !== b.target) throw unavailable();
        const filters = [...(query.type ? [{ term: { type: query.type } }] : []), ...(query.module ? [{ term: { module: query.module } }] : []),
          ...(acl ? [{ terms: { acl_tokens: tokens(b, "acl", acl.allow) } }] : []),
          ...(query.about ? [{ terms: { entity_ids: tokens(b, "entity", [query.about]) } }] : []),
          ...(query.entityType ? [{ terms: { entity_types: tokens(b, "type", [query.entityType]) } }] : [])];
        const excluded = acl?.blockedLabels.length ? [{ terms: { labels: tokens(b, "labels", acl.blockedLabels) } }] : [];
        const response = await request(b, ctx, "POST", "/" + b.index + "/_search", JSON.stringify({ size: query.limit, _source: ["revision"],
          sort: [{ _score: "desc" }, { pid: "asc" }], ...(after && { search_after: [after.score, after.id] }),
          query: { bool: { must: query.words.length ? [{ match: { words: query.words.map(value => word(b, value)).join(" ") } }] : [], filter: filters, must_not: excluded } },
        }));
        if (!response.ok) throw unavailable();
        const page = (await response.json() as { hits: { hits: Hit[] } }).hits?.hits;
        if (!Array.isArray(page) || page.length > query.limit) throw unavailable();
        for (const hit of page) {
          const [score, id] = hit.sort;
          if (id !== hit._id || !Number.isFinite(score) || after && (score > after.score || score === after.score && id <= after.id)) throw unavailable();
          after = { score, id };
        }
        candidates.push(...await hydrate(store, query, page.map(hit => ({ pid: hit._id, score: hit.sort[0], revision: hit._source.revision })),
          revision => word(b, "revision\0" + revision)));
        if (page.length < query.limit || candidates.length >= query.limit) break;
      }
      if ((await binding(ctx.workspace, true))?.stamp !== b.stamp || (await store.searchChanges(ctx.workspace, checkpoint, 1)).length) throw unavailable();
      return candidates.slice(0, query.limit);
    };
    return { id: b.target, rank };
  }
  return { state, test, next, sync, ranker };
}
