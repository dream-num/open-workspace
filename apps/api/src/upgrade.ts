import { setTimeout as sleep } from "node:timers/promises";
import { UNREACHABLE_MS } from "@open-workspace/core/cluster";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ClusterRepository, LeaseRecord, NodeRecord } from "@open-workspace/server-core/cluster/repository";

/*
 * Upgrading a cluster one machine at a time (N7; docs/design/cluster.md, section 11; docs/guides/operations.md): before
 * a machine is upgraded, every other machine is back and serving, so that only one is ever away; after, the machine
 * is in the roster again with the new release, heard from and serving. Between the two, `open-workspace upgrade`
 * installs the release and restarts the service, whose process drains on the way out (N5) and says which release it
 * runs on the way in (`Cluster.arrive`). Both read the roster alone and change nothing in it.
 *
 * Two machines whose upgrades start at the same moment would both find the others serving. The upgrade's turn is a
 * lease of the cluster's (`holdUpgradeTurn`): one machine holds it from before its own check until it is back, and the
 * other waits for it; a holder whose upgrade stopped half way stops renewing it, and once it lapses another takes over.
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

/** The lease that is the upgrade's turn. */
export const UPGRADE_LEASE = "upgrade";
/**
 * How long the turn holds without being renewed, and how often its holder renews it and a machine that waits asks
 * again: the defaults of Kubernetes' leader election (client-go's LeaseDuration of 15 s and RetryPeriod of 2 s).
 */
export const LEASE_MS = 15_000;
export const RENEW_MS = 2_000;
/** How long a machine waits for another's upgrade before it gives up: a Kubernetes Deployment's progressDeadlineSeconds, 600. */
export const TURN_WAIT_MS = 600_000;

/** The upgrade's turn, held by this machine until it lets it go. */
export interface UpgradeTurn {
  /** Whether it still holds the turn: not once another took it over after a renewal failed for longer than the lease. */
  held(): boolean;
  /** Stops renewing it and lets it go. */
  release(): Promise<void>;
}

/** The machine that holds the turn, named for the operator. */
export interface Holder { node: string; name: string; since: number; until: number }

/**
 * Takes the upgrade's turn for `self`, waiting while another machine holds it, for `waitMs` at most, and keeps it,
 * renewed every `renewMs`, until it is let go. A holder that stops renewing it (its upgrade stopped, its terminal was
 * closed) holds it for `leaseMs` more; then the machine that waits takes it over. Times are the database's.
 */
export async function holdUpgradeTurn(repository: Pick<ClusterRepository, "takeLease" | "releaseLease" | "node" | "now">, self: string, options: {
  leaseMs?: number; renewMs?: number; waitMs?: number; everyMs?: number;
  /** Told when it starts to wait for a holder, and again when the holder changes. */
  waiting?(holder: Holder): void;
  /** Told when another took the turn over while this machine held it. */
  lost?(holder: Holder): void;
} = {}): Promise<UpgradeTurn> {
  const leaseMs = options.leaseMs ?? LEASE_MS;
  const renewMs = options.renewMs ?? RENEW_MS;
  const until = Date.now() + (options.waitMs ?? TURN_WAIT_MS);
  const take = async () => {
    const at = await repository.now();
    return repository.takeLease(UPGRADE_LEASE, self, at, at + leaseMs);
  };
  const holder = async (lease: LeaseRecord): Promise<Holder> => ({
    node: lease.holder, name: (await repository.node(lease.holder))?.name ?? lease.holder, since: lease.takenAt, until: lease.expiresAt,
  });
  let told: string | undefined;
  for (;;) {
    const lease = await take();
    if (lease.holder === self) break;
    const other = await holder(lease);
    if (told !== other.node) { told = other.node; options.waiting?.(other); }
    if (Date.now() >= until) {
      throw new WorkspaceError("precondition_failed", `${other.name} is being upgraded and holds the upgrade's turn: machines of a cluster are upgraded one at a time. Run it again once ${other.name} is back.`, { retryable: true });
    }
    await sleep(options.everyMs ?? renewMs);
  }
  let held = true;
  let renewing: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    renewing = take().then(async (lease) => {
      if (lease.holder === self || !held) return;
      held = false;
      clearInterval(timer);
      options.lost?.(await holder(lease));
    }, () => { /* The database did not answer: the next renewal tries again, within the lease. */ });
  }, renewMs);
  timer.unref();
  return {
    held: () => held,
    async release() {
      clearInterval(timer);
      await renewing;
      if (held) await repository.releaseLease(UPGRADE_LEASE, self);
      held = false;
    },
  };
}
