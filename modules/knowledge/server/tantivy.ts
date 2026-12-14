import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { LocalSearchStatus } from "@open-workspace/core/knowledge";
import { isSearchCorruption, type SearchBatch, type SearchDocument, type SearchEngine } from "@open-workspace/engine-search";
import type { Authorization, CallerSearchTokens } from "@open-workspace/server-core/authorization";
import type { IndexCandidate, IndexQuery, KnowledgeRepository, SearchCheckpoint } from "./repository.ts";
import { hydrate, placeKey, projection } from "./ranker.ts";

const backend = "local:tantivy:v1";
const start = { version: 0, key: "" };
const same = (a: SearchCheckpoint, b: SearchCheckpoint) => a.version === b.version && a.key === b.key;
const fallback: LocalSearchStatus = { state: "fallback_database", docs: 0, lag: 0, diskBytes: 0 };

export function tantivy(store: KnowledgeRepository, engine: SearchEngine | undefined, authorization: Authorization | undefined,
  sharedDatabaseDirectory?: string) {
  const observed = new Map<string, LocalSearchStatus>();
  // A shared queue can give a job to a machine that cannot see this disk. Each process follows the
  // durable SQL change stream locally. The native writer checks the preceding cursor under its lock.
  const target = sharedDatabaseDirectory
    ? backend + ":" + createHash("sha256").update(JSON.stringify([hostname(), sharedDatabaseDirectory])).digest("hex")
    : backend;
  const pending = new Set<string>();
  const retrying = new Set<string>();
  const debounceMs = 200;
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let poll: NodeJS.Timeout | undefined;

  function enqueue(workspace: string, delay = debounceMs) {
    if (!engine || stop.signal.aborted) return;
    pending.add(workspace);
    if (timer || running) return;
    timer = setTimeout(() => {
      timer = undefined;
      const next = pending.values().next().value!;
      pending.delete(next);
      const retry = retrying.delete(next);
      running = sync(next, stop.signal, retry).catch(() => {
        observed.set(next, fallback);
        // A brief file lock can interrupt the last page with no later write to wake it.
        // Re-read the durable cursor once, then leave persistent failures to the poll.
        if (!retry && !stop.signal.aborted) {
          retrying.add(next);
          pending.add(next);
        }
      }).finally(() => {
        running = undefined;
        const other = pending.values().next().value;
        if (other !== undefined) enqueue(other, retrying.has(other) ? debounceMs : 0);
      });
    }, delay).unref();
  }

  function stopSync() {
    stop.abort();
    clearTimeout(timer);
    clearInterval(poll);
  }

  async function close() {
    stopSync();
    await running;
    await engine?.close();
  }

  async function position(workspace: string) {
    const [saved, disk] = await Promise.all([store.searchCheckpoint(workspace, target), engine!.checkpoint(workspace)]);
    return { saved, disk, consistent: same(saved, disk ?? start) };
  }

  async function status(workspace: string): Promise<LocalSearchStatus> {
    if (!engine) return fallback;
    try {
      const { disk, consistent } = await position(workspace);
      const lag = await store.searchLag(workspace, disk ?? start);
      const { docs, diskBytes } = disk ? await engine.stats(workspace) : fallback;
      const state = consistent && lag === 0 ? "active" : "catching_up";
      const value: LocalSearchStatus = { state, docs, diskBytes, lag };
      observed.set(workspace, value);
      return value;
    } catch {
      observed.set(workspace, fallback);
      return fallback;
    }
  }

  function summary(): LocalSearchStatus {
    if (!engine) return fallback;
    const total: LocalSearchStatus = { ...fallback, state: "active" };
    for (const value of observed.values()) {
      total.docs += value.docs;
      total.lag += value.lag;
      total.diskBytes += value.diskBytes;
      if (value.state === "fallback_database" || total.state === "active") total.state = value.state;
    }
    return total;
  }

  async function schedule(workspace: string) {
    if (!engine) return;
    enqueue(workspace);
  }

  async function recover(workspace: string) {
    if (!engine) return;
    // A restore, an interrupted checkpoint write or a damaged directory invalidates just this derived copy.
    await engine.dropWorkspace(workspace);
    await store.resetSearchCheckpoint(workspace, target);
    observed.set(workspace, { ...fallback, state: "catching_up" });
    enqueue(workspace);
  }

  async function ensure(workspace: string) {
    if (!engine || stop.signal.aborted) return;
    // Other nodes may publish changes while this node is idle.
    poll ??= setInterval(() => {
      for (const id of observed.keys()) enqueue(id);
    }, 30_000).unref();
    const state = await status(workspace);
    if (state.state !== "active") enqueue(workspace);
  }

  async function sync(workspace: string, signal: AbortSignal, retry: boolean) {
    if (!engine) return;
    try {
      const { saved, disk, consistent } = await position(workspace);
      if (!consistent) {
        // A disk commit may have succeeded before its SQL acknowledgement failed.
        // A quick retry must never turn that gap into a loop of full rebuilds.
        if (retry) return;
        // Another writer may be between its filesystem commit and the SQL compare-and-set.
        if (!(await position(workspace)).consistent) await recover(workspace);
        else enqueue(workspace);
        return;
      }
      const changes = await store.searchChanges(workspace, saved, store.searchExportPage ? 128 : 32);
      if (!changes.length) {
        if (observed.get(workspace)?.state !== "active") await status(workspace);
        return;
      }
      const before = observed.get(workspace) ?? fallback;
      observed.set(workspace, { ...before, state: "catching_up", lag: Math.max(before.lag, changes.length) });
      const documents: SearchDocument[] = [];
      const resources: string[] = [];
      const acls: Array<NonNullable<SearchBatch["acls"]>[number]> = [];
      const keys = changes.filter(change => !change.aclOnly).map(change => change.key);
      const page = keys.length > 1 ? await store.searchExportPage?.(workspace, keys) : undefined;
      const grants = new Map<string, Awaited<ReturnType<typeof projection>>>();
      if (page) {
        // Bound the concurrent lookups even during a rebuild. Each original retains
        // its own projection, including source-qualified IDs and dynamic rules.
        const originals = [...page];
        for (let i = 0; i < originals.length; i += 4) {
          signal.throwIfAborted();
          await Promise.all(originals.slice(i, i + 4).map(async ([key, entries]) => {
            if (entries.length) grants.set(key, await projection(authorization, entries[0].resource));
          }));
        }
      }
      let checkpoint = saved, purge = false;
      // Retain the previous cursor budget for pages with large originals.
      const pendingChanges = !page && keys.length > 1 ? changes.slice(0, 32) : changes;
      for (const change of pendingChanges) {
        signal.throwIfAborted();
        checkpoint = { version: change.version, key: change.key };
        if (change.aclOnly && change.resource) {
          const { allow, labels } = await projection(authorization, change.resource);
          acls.push({ resource: change.key, aclTokens: allow, labels });
          continue;
        }
        // An erasure published by a different host must compact this replica too, even if the
        // surviving document has since been updated and still exports ordinary passages.
        if (change.purge) purge = true;
        resources.push(change.key);
        let after = "";
        for (;;) {
          const entries = page ? page.get(change.key) ?? [] : await store.searchExport(workspace, change.key, after, 256);
          if (!entries.length) { if (!after && disk) purge = true; break; }
          const { allow, labels } = grants.get(change.key) ?? await projection(authorization, entries[0].resource);
          for (const entry of entries) {
            documents.push({ pid: entry.id, revision: entry.revision, resource: change.key, version: change.version,
              type: entry.type, module: entry.module, places: entry.places.map(placeKey), field: entry.field,
              updatedAt: entry.updatedAt, persons: entry.persons, words: entry.words, aclTokens: allow, labels,
              entityIds: entry.entityIds, entityTypes: entry.entityTypes });
          }
          if (page || entries.length < 256) break;
          after = entries.at(-1)!.id;
          signal.throwIfAborted();
        }
        if (documents.length >= 4096) break;
      }
      signal.throwIfAborted();
      await engine.applyBatch(workspace, { resources, documents, acls, previous: disk ?? start, checkpoint, purge });
      await store.saveSearchCheckpoint(workspace, target, saved, checkpoint);
      enqueue(workspace);
    } catch (error) {
      if (!retry && isSearchCorruption(error)) return recover(workspace);
      observed.set(workspace, fallback);
      throw error;
    }
  }

  async function ranker({ workspace }: Pick<ExecutionContext, "workspace">, tokens?: CallerSearchTokens) {
    if (!engine) return;
    try {
      const { consistent, saved } = await position(workspace);
      if (!consistent) { enqueue(workspace); return; }
      if ((await store.searchChanges(workspace, saved, 1)).length) { enqueue(workspace); return; }
      if (!saved.version) return;
      return { id: backend, async rank(query: IndexQuery) {
        const filter = {
          modules: query.module ? [query.module] : undefined, types: query.type ? [query.type] : undefined,
          places: query.place ? [placeKey(query.place)] : undefined, field: query.field,
          persons: query.person ? [query.person.includes("@") ? query.person.toLowerCase() : query.person] : undefined,
          updatedFrom: query.from, updatedTo: query.to, entityIds: query.about ? [query.about] : undefined,
          entityTypes: query.entityType ? [query.entityType] : undefined,
          aclTokens: tokens?.allow, blockedLabels: tokens?.blockedLabels,
        };
        const found: IndexCandidate[] = [];
        let after = query.after && { pid: query.after.id, score: query.after.score };
        try {
          while (found.length < query.limit) {
            const hits = await engine.search(workspace, query.words, filter, query.limit, after);
            found.push(...await hydrate(store, query, hits));
            if (hits.length < query.limit) break;
            after = hits.at(-1);
          }
        } catch (error) {
          if (isSearchCorruption(error)) enqueue(workspace);
          throw error;
        }
        if ((await store.searchChanges(workspace, saved, 1)).length) throw new Error("The local index changed during the search.");
        return found.slice(0, query.limit);
      } };
    } catch (error) {
      if (isSearchCorruption(error)) enqueue(workspace);
      return;
    }
  }

  async function erase(workspace: string, ids: string[]) {
    if (!engine || !ids.length) return;
    await engine.deleteByPids(workspace, ids);
    await engine.commit(workspace);
    await schedule(workspace);
  }

  return { ranker, status, summary, schedule, ensure, stopSync, close, erase, rebuild: recover, available: !!engine };
}
