import { setImmediate as yieldTurn } from "node:timers/promises";
import { DISPATCH_PAGE, type Events } from "./events/bus.ts";
import type { IdempotencyRepository } from "./idempotency.ts";
import type { Tasks } from "./tasks/queue.ts";

/*
 * The worker (decision 0021): hands published events to their subscribers and runs tasks, in the API's process
 * by default or in one of its own (WORKSPACE_WORKER). It looks for work every `intervalMs`, and at once when
 * something it can see was enqueued. Once an hour it forgets expired idempotency keys, tasks that ended a week ago and
 * dispatched events outside each organization’s retention window. The audit log is kept.
 */
export interface Worker {
  /** One round, as a pass of the loop does it: events handed on, tasks started. */
  round(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Stops as a machine that is asked to stop does (N5): no more events handed on and no task taken; the tasks in hand
   * finish within `graceMs`, and those that do not are given back for another worker. Answers how many were given back.
   */
  drain(graceMs: number): Promise<number>;
}

export function startWorker(options: {
  tasks: Tasks; events: Events; idempotency?: IdempotencyRepository;
  databasePool?(): { waiting: number } | undefined;
  /** A page is loading on the same event loop as our synchronous database. */
  foreground?(): boolean;
  /** Forgets what is old, once an hour: tasks that ended, events handed on. */
  purge?(now: number): Promise<void>;
  /** A standalone worker has no listening server to keep its event loop alive. */
  keepAlive?: boolean;
  intervalMs: number; now?: () => number; onError?(error: unknown): void;
}): Worker {
  const { tasks, events } = options;
  const now = options.now ?? Date.now;
  let stopped = false;
  let swept = 0;
  let deferredSweep: number | undefined;
  async function round() {
    // Handing on can hand on more than one batch: what is left goes in the next round.
    await events.dispatch();
    await tasks.tick();
  }
  let running: Promise<void> = Promise.resolve();
  let polling = false;
  // The tasks keep their own passes (tasks.start); the loop hands events on, which become tasks.
  const timer = setInterval(() => {
    // Waiting on storage must not accumulate an unbounded chain of overdue polls.
    // Explicit rounds stay serialized with the current pass.
    if (polling || stopped) return;
    polling = true;
    running = running.then(async () => {
      if (stopped) return;
      // Catch up only while pages are full. Yield to foreground I/O and leave a bounded
      // turn even if producers never stop. Explicit rounds still dispatch one page.
      for (let page = 0; page < 4 && !stopped; page++) {
        // Keep handing off events under steady traffic, but bound each turn.
        const busy = options.foreground?.();
        const count = await events.dispatch(busy ? 8 : DISPATCH_PAGE);
        if (!count || stopped || busy || options.foreground?.()) break;
        // An embedded worker has its own task timer. Give waiting foreground
        // checkouts the next turn, but keep dispatching one page per interval.
        if (options.databasePool?.()?.waiting) break;
        await tasks.tick();
        if (count < DISPATCH_PAGE) break;
        await yieldTurn();
      }
      if (now() - swept > 3_600_000) {
        // The first retention scan may touch the entire backlog. Let the
        // page finish loading first, but bound the delay under steady traffic.
        if (options.foreground?.()) {
          deferredSweep ??= now();
          if (now() - deferredSweep < 60_000) return;
        }
        deferredSweep = undefined;
        swept = now();
        await options.idempotency?.sweep(now());
        await options.purge?.(now());
      }
    }).catch((error: unknown) => options.onError?.(error)).finally(() => { polling = false; });
  }, options.intervalMs);
  if (!options.keepAlive) timer.unref();
  tasks.start(options.intervalMs);
  return {
    round: () => (running = running.then(round)),
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running.catch(() => undefined);
      await tasks.stop();
    },
    async drain(graceMs) {
      stopped = true;
      clearInterval(timer);
      // Tasks poll on their own timer, even while an outbox dispatch is still pending.
      const [, released] = await Promise.all([running.catch(() => undefined), tasks.drain(graceMs)]);
      return released;
    },
  };
}
