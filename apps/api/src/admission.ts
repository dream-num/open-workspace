import { API } from "@open-workspace/core/api";
import type { FastifyReply, FastifyRequest } from "fastify";

type PoolStatus = () => { max: number; waiting: number } | undefined;

/** Keep a burst in front of the API, before authentication and side effects.
 * Pool slots belong to the deployment. Overlap non-SQL work with checkouts.
 * A full wave waiting on the pool halves the next admission window. */
export function capabilityAdmission(pool: PoolStatus) {
  type Lane = { active: number; queued: number };
  type Waiter = { lane: Lane; start(): void };
  let active = 0;
  const pending = new Set<Waiter>();
  const byRoute = new Map<string, Lane>();

  function capacity(status: { max: number; waiting: number }) {
    return status.max * (status.waiting >= status.max ? 2 : 4);
  }

  function resume() {
    const status = pool();
    const limit = status ? capacity(status) : Infinity;
    for (const waiter of pending) {
      if (active >= limit) break;
      // Preserve order within each route without blocking a read behind a
      // full write window. A waiter never owns a database connection.
      if (status && waiter.lane.active >= status.max * 2) continue;
      waiter.start();
    }
  }

  return {
    acquire(route: string) {
      const status = pool();
      if (!status) return;
      resume();
      const lane = byRoute.get(route) ?? { active: 0, queued: 0 };
      const immediate = active < capacity(status) && lane.active < status.max * 2;
      // Leave one waiting slot per connection for reads and one for marks
      // even if every write permit and every other write slot is taken.
      if (!immediate && (lane.queued >= status.max * 6 || pending.size >= status.max * 8)) return false;
      byRoute.set(route, lane);
      let state: "waiting" | "running" | "done" = "waiting";
      let resolve!: (admitted: boolean) => void;
      const ready = new Promise<boolean>(done => { resolve = done; });
      let timeout: NodeJS.Timeout | undefined;
      const waiter = { lane, start };
      function dequeue() {
        if (pending.delete(waiter)) lane.queued--;
        clearTimeout(timeout);
      }
      function start() {
        dequeue();
        active++;
        lane.active++;
        state = "running";
        resolve(true);
      }
      function release() {
        if (state === "done") return;
        if (state === "waiting") {
          dequeue();
          resolve(false);
        } else {
          active--;
          lane.active--;
        }
        if (!lane.active && !lane.queued) byRoute.delete(route);
        state = "done";
        resume();
      }
      if (immediate) start();
      else {
        pending.add(waiter);
        lane.queued++;
        // Never queue longer than a primary connection checkout.
        timeout = setTimeout(release, 10_000);
        timeout.unref();
      }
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
