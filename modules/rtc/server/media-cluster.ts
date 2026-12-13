import { MEDIA_RPC, mediaRpcMethods, mediaServiceRoutes, type MediaNode } from "@open-workspace/core/media-service";
import type { Cluster } from "@open-workspace/server-core/cluster";
import { callNode, startAgent, type NodeIdentity } from "@open-workspace/server-core/cluster/control";
import { token } from "@open-workspace/server-core/module";
import { cascadeClient, pairId, pairOf } from "./media-cascade.ts";
import { mediaServiceClient, MediaServiceError, type MediaServiceClient } from "./media-client.ts";

interface MediaTarget {
  id: string;
  cpu: number;
  draining: boolean;
  client: MediaServiceClient;
}
export type MediaNodes = (secret: string, timeoutMs: number) => Promise<MediaTarget[]>;
export const RTC_MEDIA_NODES = token<MediaNodes>("rtc.media-nodes", "the cluster's media machines");

interface Envelope { body: string; headers: Record<string, string> }
interface Answer extends Envelope { status: number }
const rpcHeaders = (headers: Headers) => Object.fromEntries(Object.values(MEDIA_RPC.headers).map(name => [name, headers.get(name) ?? ""]));

/** The agent holds no stores or signing key. It forwards only signed media RPC to the local SFU. */
export function startMediaAgent(identity: NodeIdentity, local = "http://127.0.0.1:3030") {
  const url = new URL(local);
  if (identity.roles.length !== 1 || identity.roles[0] !== "media" || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("The media agent needs a media-only node and a loopback HTTP service.");
  }
  const colon = identity.address.lastIndexOf(":");
  const listen = { host: identity.address.slice(0, colon).replace(/^\[|\]$/g, ""), port: Number(identity.address.slice(colon + 1)) };
  const handlers = Object.fromEntries(mediaRpcMethods.map(method => {
    const path = "/" + mediaServiceRoutes.rpc(method);
    return [path, async (input: unknown): Promise<Answer> => {
      const { body, headers } = input as Envelope;
      const response = await fetch(new URL(path, url), {
        method: "POST", redirect: "error", body, headers: { ...rpcHeaders(new Headers(headers)), "content-type": "application/json" },
        signal: AbortSignal.timeout(MEDIA_RPC.waitMs + 5000),
      });
      return { body: await response.text(), headers: rpcHeaders(response.headers), status: response.status };
    }];
  }));
  return startAgent({ identity, listen, handlers });
}

/** Pin TLS to the roster id. The inner signature and nonce still cover the exact request and response bytes. */
export function clusterMediaNodes(cluster: Pick<Cluster, "view">, identity?: NodeIdentity): MediaNodes {
  // Concurrent track negotiations share a pending roster read. Never reuse a completed view after a drain or removal.
  let reading: ReturnType<Cluster["view"]> | undefined;
  return async (secret, timeoutMs) => {
    if (!identity) return [];
    reading ??= cluster.view().finally(() => { reading = undefined; });
    const { nodes } = await reading;
    return nodes.filter(node => node.roles.includes("media") && (node.reachable || node.state === "draining")).map(node => {
      const send: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        const result = await callNode<Answer>(identity, node.address, path, { body: init?.body, headers: init?.headers }, {
          node: node.id, signal: init?.signal ?? undefined, timeoutMs: Math.max(timeoutMs, MEDIA_RPC.waitMs + 5000),
        });
        if (result.status !== 200) throw unavailable();
        return new Response(result.body.body, { headers: result.body.headers, status: result.body.status });
      };
      return { id: node.id, cpu: node.load.cpu ?? 0, draining: node.state === "draining",
        client: mediaServiceClient({ url: "https://" + node.address, secret, timeoutMs }, send) };
    });
  };
}

export const unavailable = () => new MediaServiceError("unreachable", "No eligible media machine answered.");

/** Resolve the epoch's pinned pair on each API. A missing peer must never fall through to a different room. */
export function boundClient(nodes: MediaTarget[], id?: string) {
  const pair = pairOf(id);
  if (!pair) return nodes.find(node => node.id === id)?.client;
  const origin = nodes.find(node => node.id === pair.origin), edge = nodes.find(node => node.id === pair.edge);
  return origin && edge ? cascadeClient(origin.client, edge.client) : undefined;
}

/** Probe outside the placement transaction. Draining machines keep serving their existing bindings. */
export async function chooseMediaNode(nodes: MediaTarget[]) {
  const probes = await Promise.allSettled(nodes.filter(node => !node.draining).map(async node => {
    const description = await node.client.call("node.describe", {});
    return { node, description };
  }));
  const eligible: { node: MediaTarget; description: MediaNode; utilization: number }[] = [];
  for (const probe of probes) {
    if (probe.status === "rejected") continue;
    const { node, description } = probe.value;
    const { workers, consumersPerWorker } = description.capacity;
    const utilization = description.consumers / (workers * consumersPerWorker);
    if (description.protocol === MEDIA_RPC.version && description.leases && utilization >= 0 && utilization < 1) {
      eligible.push({ node, description, utilization });
    }
  }
  eligible.sort((a, b) => a.utilization - b.utilization || a.description.rooms - b.description.rooms || a.node.cpu - b.node.cpu || a.node.id.localeCompare(b.node.id));
  const origin = eligible.find(item => item.description.cascade?.role !== "edge");
  if (!origin) throw unavailable();
  const pool = origin.description.cascade;
  if (pool?.role !== "origin") return origin;
  const edge = eligible.find(item => item.description.cascade?.role === "edge" &&
    item.description.cascade.group === pool.group && item.description.bootId !== origin.description.bootId);
  if (!edge) return origin;
  const node = { ...origin.node, id: pairId(origin.node.id, edge.node.id),
    client: cascadeClient(origin.node.client, edge.node.client) };
  return { ...origin, node };
}
