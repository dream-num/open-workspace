import { UNREACHABLE_MS } from "@open-workspace/core/cluster";
import type { ClusterRepository, NodeRecord } from "@open-workspace/server-core/cluster/repository";

/*
 * Upgrading a cluster one machine at a time (N7; docs/design/cluster.md, section 11; docs/guides/operations.md): before
 * a machine is upgraded, every other machine is back and serving, so that only one is ever away; after, the machine
 * is in the roster again with the new release, heard from and serving. Between the two, `open-workspace upgrade`
 * installs the release and restarts the service, whose process drains on the way out (N5) and says which release it
 * runs on the way in (`Cluster.arrive`). Both read the roster alone and change nothing in it.
 */

/** A machine that may be away now: what it is waiting for, said for the operator. */
export interface Away { node: string; name: string; reason: string }

/**
 * Whether this machine may be upgraded now: every other machine heard from within thirty seconds, none leaving, none
 * with a process stopping, and each that joined for api or collab serving from at least one process.
 */
export async function upgradeTurn(repository: Pick<ClusterRepository, "nodes" | "endpoints" | "now">, self: string): Promise<{ ok: boolean; away: Away[] }> {
  const at = await repository.now();
  const nodes = await repository.nodes();
  if (!nodes.some((node) => node.id === self)) throw new Error("This machine is not in its cluster's roster: join again, or upgrade it as a machine of its own.");
  const others = nodes.filter((node) => node.id !== self && (node.state === "active" || node.state === "draining"));
  const served = (await repository.endpoints()).filter((entry) => entry.heartbeatAt > at - UNREACHABLE_MS);
  const away: Away[] = [];
  for (const node of others) {
    const heard = node.heartbeatAt ?? node.joinedAt;
    const routes = served.filter((entry) => entry.node === node.id);
    if (node.state === "draining") away.push({ node: node.id, name: node.name, reason: `${node.name} is leaving the cluster: wait until it has left.` });
    else if (heard <= at - UNREACHABLE_MS) {
      away.push({ node: node.id, name: node.name, reason: `${node.name} has not been heard from for ${Math.round((at - heard) / 1000)} s: it may be being upgraded or stopped. Wait until it is back, or remove it with open-workspace node remove ${node.id}.` });
    } else if (routes.some((entry) => entry.state === "draining")) {
      away.push({ node: node.id, name: node.name, reason: `A process of ${node.name} is stopping: wait until it serves again.` });
    } else if (node.roles.some((role) => role === "api" || role === "collab") && !routes.some((entry) => entry.state === "ready")) {
      // A machine of api or collab that answers no one is between two processes: being restarted, most likely.
      away.push({ node: node.id, name: node.name, reason: `${node.name} serves nothing now: it may be restarting. Wait until it serves again.` });
    }
  }
  return { ok: !away.length, away };
}

/** Where this machine is after its upgrade, once it is back: its row with the release, and how many of its processes serve people. */
export interface Back { node: NodeRecord; ready: number }

/**
 * Waits until this machine is back in the roster after an upgrade: its row says `release`, it was heard from after
 * `since`, and every process of it that serves people is ready. Fails after `timeoutMs` with what is still missing.
 */
export async function waitUntilBack(repository: Pick<ClusterRepository, "node" | "endpoints" | "now">, self: string, release: string,
  options: { since: number; timeoutMs?: number; everyMs?: number }): Promise<Back> {
  const until = Date.now() + (options.timeoutMs ?? 120_000);
  let missing = "it has not been heard from";
  for (;;) {
    const at = await repository.now();
    const node = await repository.node(self);
    if (!node || node.state === "removed" || node.state === "left") throw new Error("This machine was removed from its cluster while it was upgraded.");
    const served = (await repository.endpoints()).filter((entry) => entry.node === self && entry.heartbeatAt > at - UNREACHABLE_MS);
    if (node.version !== release) missing = `its row still says ${node.version}, not ${release}`;
    else if ((node.heartbeatAt ?? 0) < options.since) missing = "it has not been heard from since it restarted";
    else if (served.some((entry) => entry.state !== "ready")) missing = "a process of it is not ready yet";
    else return { node, ready: new Set(served.map((entry) => entry.process)).size };
    if (Date.now() >= until) throw new Error(`This machine is not back in its cluster: ${missing}. Look at its log, then run open-workspace status.`);
    await new Promise((resolve) => setTimeout(resolve, options.everyMs ?? 1_000));
  }
}
