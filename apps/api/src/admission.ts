import { API } from "@open-workspace/core/api";
import type { FastifyReply, FastifyRequest } from "fastify";

type PoolStatus = () => { max: number; waiting: number } | undefined;

/** Keep a burst in front of the API, before authentication and side effects.
 * Pool slots belong to the deployment. Overlap non-SQL work with checkouts.
 * A full wave waiting on the pool halves the next admission window. */
export function capabilityAdmission(pool: PoolStatus) {
  let active = 0;
  const pending = new Set<() => void>();
  const byRoute = new Map<string, number>();

  function capacity() {
    const status = pool();
    return status ? status.max * (status.waiting >= status.max ? 2 : 4) : Infinity;
  }
  function resume() {
    const limit = capacity();
    for (const start of pending) {
      if (active >= limit) break;
      pending.delete(start);
      start();
    }
  }

  return {
    acquire(route: string) {
      const status = pool();
      if (!status) return;
      // A single producer cannot fill the FIFO with sends and starve the
      // corresponding reads. Use the registered route, never the raw URL.
      const admitted = byRoute.get(route) ?? 0;
      if (admitted >= status.max * 2) return false;
      let state: "waiting" | "running" | "done" = "waiting";
      let resolve!: (admitted: boolean) => void;
      const ready = new Promise<boolean>(done => { resolve = done; });
      let timeout: NodeJS.Timeout | undefined;
      function start() {
        clearTimeout(timeout);
        active++;
        state = "running";
        resolve(true);
      }
      function release() {
        if (state === "done") return;
        if (state === "waiting") {
          pending.delete(start);
          clearTimeout(timeout);
          resolve(false);
        } else active--;
        const remaining = byRoute.get(route)! - 1;
        if (remaining) byRoute.set(route, remaining);
        else byRoute.delete(route);
        state = "done";
        resume();
      }
      resume();
      if (active < capacity()) start();
      else if (pending.size < status.max * 8) {
        // Keep a bounded burst of callers outside the pool. A send can
        // immediately trigger reads and marks while the next sends arrive.
        pending.add(start);
        // Never queue longer than a primary connection checkout.
        timeout = setTimeout(release, 10_000);
        timeout.unref();
      } else return false;
      byRoute.set(route, admitted + 1);
      return { ready, release };
    },
  };
}

/** Health, upgrades and control routes remain reachable with a full queue. */
export function admitCapabilities(pool: PoolStatus) {
  const admission = capabilityAdmission(pool);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method !== "POST" || !request.routeOptions.url?.startsWith(`${API}/capabilities/`)) return;
    const status = pool();
    if (!status) return;
    // Feed the gateway without a separate database probe or a permit round trip.
    reply.header("x-workspace-window", String(status.max * (status.waiting >= status.max ? 1 : 2)));
    const turn = admission.acquire(request.routeOptions.url);
    if (turn === undefined) return;
    if (turn) {
      reply.raw.once("finish", turn.release);
      reply.raw.once("close", turn.release);
      if (await turn.ready && !reply.raw.destroyed) return;
      if (reply.raw.destroyed) return reply;
    }
    return reply.code(503).header("x-workspace-admission", "refused").header("Retry-After", "1").header("Cache-Control", "no-store")
      .send({ code: "unavailable", message: "The server is busy. Try again shortly.", retryable: true, retryAfter: 1, admitted: false });
  };
}
