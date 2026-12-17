import { AsyncLocalStorage } from "node:async_hooks";
import { EVENT_STORAGE_DAYS, eventForActor, type EventEnvelope, type EventStorageDays } from "@open-workspace/core/event";

/*
 * The outbox (W7, decision 0021): events are written in the transaction of the change they report, so an event is
 * there exactly when its change is, and handed to their subscribers afterwards. The repository joins a transaction
 * it is called in, whichever repository began it.
 */
export interface OutboxRepository {
  add(event: EventEnvelope, at: number): Promise<void>;
  /** Insert a bounded group of fresh events in order inside the publishing transaction. */
  addBatch?(entries: readonly { event: EventEnvelope; at: number }[]): Promise<void>;
  /** A repository-specific, single-use projection commits the mutation and
   * returns exactly the event ids its conditional writes kept. */
  project?(ticket: object, entries: readonly { event: EventEnvelope; at: number }[]): Promise<ReadonlySet<string>>;
  /** Events not handed on yet, in the order they were published. */
  undispatched(limit: number): Promise<EventEnvelope[]>;
  /** Count of undispatched events and the creation timestamp (ms) of the oldest one, for monitoring lag. */
  stats(): Promise<{ undispatched: number; oldestUndispatchedAt?: number }>;
  /** In the outbox transaction, take only rows a competing dispatcher has not already handed on.
   * The mark and all resulting tasks roll back together. */
  claim?(ids: string[], at: number): Promise<Set<string>>;
  /** Marks events as handed on. */
  dispatched(ids: string[], at: number): Promise<void>;
  get(id: string): Promise<EventEnvelope | undefined>;
  /**
   * Capture the current publishing transaction's outcome. Never await it inside the
   * transaction. An absent or indeterminate result requires confirmation by event id.
   */
  commitOutcome?(): Promise<boolean | undefined> | undefined;
  /** Wait for pending publishers and return the ids that committed, in a transaction of the outbox's own. */
  confirmed?(ids: readonly string[]): Promise<Set<string>>;
  /** The stable outbox sequence for an event of this workspace, as a decimal integer. */
  position(workspace: string, id: string): Promise<string | undefined>;
  /** Only organizations with dispatched events old enough for the shortest policy. */
  expiring(dispatchedBefore: number): Promise<{ workspace: string; oldest: number }[]>;
  purge(dispatchedBefore: number, workspace: string): Promise<void>;
  /** An organization's events, newest first. Publication time is in [since, until). actorId narrows the author independently of reader visibility. */
  list(filter: { workspace: string; type?: string; before?: string; since?: number; until?: number; actorId?: string; limit: number; reader?: { id: string; kind: string } }): Promise<EventEnvelope[]>;
  /**
   * An organization's events in the order they were published, oldest first, for a reader that goes on from a cursor
   * (X1): those after the event `after`, and none published before `since`. An `after` that is not kept reads from
   * `since`.
   */
  following(filter: { workspace: string; after?: string; since: number; limit: number }): Promise<EventEnvelope[]>;
  /**
   * Runs `change` in a transaction. Transactions take turns: one asked for outside every transaction begins once the
   * one under way has ended, whichever repository began that one. Telling listeners after a commit relies on it (bus.ts).
   */
  atomically<T>(change: (store: OutboxRepository) => Promise<T>): Promise<T>;
}

/**
 * The outbox in memory, for tests and for the server without a database. Its transactions take turns, as the
 * databases' do: one asked for while another runs begins when that one has ended, and one asked for inside a
 * transaction is part of it.
 */
export function memoryOutbox(): OutboxRepository {
  let sequence = 0n;
  let rows: { position: string; event: EventEnvelope; at: number; dispatchedAt?: number }[] = [];
  const inside = new AsyncLocalStorage<boolean>();
  let turn: Promise<unknown> = Promise.resolve();
  const store: OutboxRepository = {
    async add(event, at) { rows.push({ position: String(++sequence), event: structuredClone(event), at }); },
    async undispatched(limit) { return rows.filter((row) => row.dispatchedAt === undefined).slice(0, limit).map((row) => structuredClone(row.event)); },
    async stats() {
      let count = 0;
      let oldest: number | undefined;
      for (const row of rows) {
        if (row.dispatchedAt !== undefined) continue;
        count += 1;
        if (oldest === undefined || row.at < oldest) oldest = row.at;
      }
      return { undispatched: count, ...(oldest !== undefined ? { oldestUndispatchedAt: oldest } : {}) };
    },
    async dispatched(ids, at) { for (const row of rows) if (ids.includes(row.event.id)) row.dispatchedAt = at; },
    async get(id) { const row = rows.find((entry) => entry.event.id === id); return row && structuredClone(row.event); },
    async position(workspace, id) { return rows.find(row => row.event.workspace === workspace && row.event.id === id)?.position; },
    async expiring(before) {
      const oldest = new Map<string, number>();
      for (const { event, dispatchedAt } of rows) {
        if (dispatchedAt === undefined || dispatchedAt >= before) continue;
        oldest.set(event.workspace, Math.min(oldest.get(event.workspace) ?? Infinity, dispatchedAt));
      }
      return [...oldest].map(([workspace, oldest]) => ({ workspace, oldest }));
    },
    async purge(before, workspace) {
      rows = rows.filter(row => row.event.workspace !== workspace || row.dispatchedAt === undefined || row.dispatchedAt >= before);
    },
    async list({ workspace, type, before, since, until, actorId, limit, reader }) {
      const end = before === undefined ? rows.length : rows.findIndex(row => row.event.id === before);
      return rows.slice(0, Math.max(0, end)).reverse()
        .filter(row => (until === undefined || row.at < until) && (actorId === undefined || row.event.actorid === actorId))
        .filter(row => row.event.workspace === workspace && (!type || row.event.type === type) && (since === undefined || row.at >= since))
        .filter(row => !reader || eventForActor(row.event, reader.id, reader.kind)).slice(0, limit).map(row => structuredClone(row.event));
    },
    async following({ workspace, after, since, limit }) {
      const start = after === undefined ? -1 : rows.findIndex((row) => row.event.id === after);
      return rows.slice(start + 1).filter((row) => row.event.workspace === workspace && row.at >= since).slice(0, limit).map((row) => structuredClone(row.event));
    },
    async atomically(change) {
      if (inside.getStore()) return change(store);
      const run = turn.then(() => inside.run(true, async () => {
        const before = structuredClone(rows);
        try { return await change(store); } catch (error) { rows = before; throw error; }
      }));
      turn = run.catch(() => undefined);
      return run;
    },
  };
  return store;
}

/** Resolve live settings outside the database query. Never apply one organization’s cutoff to another. */
export async function purgeExpiredEvents(outbox: OutboxRepository, now: number, daysFor: (workspace: string) => Promise<EventStorageDays>) {
  const day = 86_400_000;
  const candidates = await outbox.expiring(now - Math.min(...EVENT_STORAGE_DAYS.options) * day);
  for (const { workspace, oldest } of candidates) {
    const days = await daysFor(workspace);
    const cutoff = now - days * day;
    if (oldest < cutoff) await outbox.purge(cutoff, workspace);
  }
}
