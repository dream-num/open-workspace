import { Agent } from "node:https";
import { HEARTBEAT_MS } from "@open-workspace/core/cluster";
import { callNode, type NodeIdentity } from "./cluster/control.ts";
import type { Cluster } from "./cluster/service.ts";
import { token } from "./module.ts";

export interface SearchReplicas {
  serving: boolean;
  signal: AbortSignal;
  register<I, O>(key: string, execute: (input: I) => Promise<O | undefined>): void;
  /** A score-based cursor needs to address the same copy across requests. */
  routes(): Promise<string[]>;
  query<O>(key: string, input: unknown, target?: string): Promise<O | undefined>;
  metrics(read: () => Record<string, number>): void;
  stats(): Record<string, number>;
}
export const SEARCH_REPLICAS = token<SearchReplicas>("workspace.searchReplicas", "rank candidates on the cluster's search nodes");

/** A miss is an empty list. An unavailable or lagging copy returns undefined so the caller tries another copy or its database. */
export function searchReplicas(cluster: Cluster, identity: NodeIdentity) {
  const serving = identity.roles.includes("search");
  const lifetime = new AbortController();
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  const measures: (() => Record<string, number>)[] = [];
  const stats = { searchQueries: 0, searchSuccesses: 0, searchFailures: 0, searchFallbacks: 0, searchInFlight: 0 };
  // Separate pools keep certificate pins isolated even if a node address is reassigned.
  const peers = new Map<string, { agent: Agent; retryAt: number }>();
  let sequence = 0;

  async function execute(request: unknown) {
    if (lifetime.signal.aborted || !serving || !request || typeof request !== "object" || !("key" in request) || typeof request.key !== "string" || !("input" in request)) return;
    const handler = handlers.get(request.key);
    if (!handler) return;
    stats.searchQueries++;
    stats.searchInFlight++;
    try {
      const result = await handler(request.input);
      if (result !== undefined) stats.searchSuccesses++;
      else stats.searchFailures++;
      return result;
    } catch {
      stats.searchFailures++;
      return;
    } finally {
      stats.searchInFlight--;
    }
  }

  async function routes() {
    if (serving || lifetime.signal.aborted) return [];
    const nodes = await cluster.routable("search");
    const start = nodes.length ? sequence++ % nodes.length : 0;
    return [...nodes.slice(start), ...nodes.slice(0, start)].map(node => node.id);
  }

  async function query<O>(key: string, input: unknown, target?: string): Promise<O | undefined> {
    if (lifetime.signal.aborted || serving) return;
    stats.searchQueries++;
    stats.searchInFlight++;
    try {
      const nodes = await cluster.routable("search");
      for (const [id, peer] of peers) {
        if (!nodes.some(node => node.id === id)) {
          peer.agent.destroy();
          peers.delete(id);
        }
      }
      const first = target ? 0 : sequence++;
      // Bound retries to one alternate and the whole RPC budget to less than a heartbeat.
      const deadline = Date.now() + HEARTBEAT_MS / 2;
      let attempts = 0;
      for (let i = 0; i < nodes.length && attempts < 2; i++) {
        const node = nodes[(first + i) % nodes.length];
        if (target && target !== node.id) continue;
        let peer = peers.get(node.id);
        if (!peer) {
          peer = { agent: new Agent({ keepAlive: true }), retryAt: 0 };
          peers.set(node.id, peer);
        }
        if (peer.retryAt > Date.now()) continue;
        const remaining = Math.min(HEARTBEAT_MS / 4, deadline - Date.now());
        if (remaining <= 0) break;
        attempts++;
        try {
          const reply = await callNode<{ result?: O }>(identity, node.address, "/cluster/search", { key, input }, {
            node: node.id, agent: peer.agent, signal: AbortSignal.timeout(remaining),
          });
          if (reply.status === 200 && reply.body?.result !== undefined) {
            stats.searchSuccesses++;
            return reply.body.result;
          }
          // A building workspace is independent of the other indexes served by this node.
          stats.searchFailures++;
        } catch {
          stats.searchFailures++;
          peer.retryAt = Date.now() + HEARTBEAT_MS;
        }
      }
    } catch {
      stats.searchFailures++;
    } finally {
      stats.searchInFlight--;
    }
    stats.searchFallbacks++;
    return;
  }

  return {
    serving, execute, routes, query, signal: lifetime.signal,
    register<I, O>(key: string, handler: (input: I) => Promise<O | undefined>) {
      if (!serving || handlers.has(key)) throw new Error("Invalid search handler registration: " + key);
      handlers.set(key, input => handler(input as I));
    },
    metrics(read: () => Record<string, number>) { measures.push(read); },
    stats(): Record<string, number> { return Object.assign({}, ...measures.map(read => read()), stats); },
    close() {
      lifetime.abort();
      for (const { agent } of peers.values()) agent.destroy();
      peers.clear();
    },
  };
}
