import { auditFamilyPrefixes, type AuditFamily } from "@open-workspace/core/audit-families";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { TaskState } from "@open-workspace/core/task";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import { resultQuota, temporaryResultKind, type IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import type { RequestRepository } from "@open-workspace/server-core/requests/repository";
import { positionFromCounts, type TaskEnd, type TaskPositionCounts, type TaskRecord, type TaskRepository } from "@open-workspace/server-core/tasks/repository";
import {
  auditColumnCount, auditColumns, auditRow, auditValues, deciderNeedle, decidersText, envelopeOf, idempotencyRow, json, requestColumns, requestRow, requestValues, taskColumns, taskPositionCountsSql, taskRow, taskValues,
  type AuditRow, type IdempotencyRow, type RequestRow, type TaskRow,
} from "../schema/work.ts";
import { commitOutcome, keyOf, lockResource, repositoryOf, resourceSpace, type PostgresDatabase, type Queryable } from "./database.ts";
import { credentialReads } from "./credential-reads.ts";

/* The platform's own stores in PostgreSQL (schema/work.ts), with SQLite's rules. Each joins a transaction it is called in. */

const WAITING = "'queued', 'waiting', 'retrying'";
const placeholders = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `$${index + from}`).join(", ");

export function postgresTasks(database: PostgresDatabase): TaskRepository {
  const due = `SELECT * FROM (
    (SELECT * FROM tasks WHERE queue = $1 AND state = 'queued' AND run_after <= $2 AND workspace_id <> ALL($4::text[]) ORDER BY priority, created_at, id LIMIT $3)
    UNION ALL
    (SELECT * FROM tasks WHERE queue = $1 AND state = 'waiting' AND run_after <= $2 AND workspace_id <> ALL($4::text[]) ORDER BY priority, created_at, id LIMIT $3)
    UNION ALL
    (SELECT * FROM tasks WHERE queue = $1 AND state = 'retrying' AND run_after <= $2 AND workspace_id <> ALL($4::text[]) ORDER BY priority, created_at, id LIMIT $3)
    UNION ALL
    (SELECT * FROM tasks WHERE queue = $1 AND state = 'running' AND lease_until < $2 AND workspace_id <> ALL($4::text[]) ORDER BY priority, created_at, id LIMIT $3)
  ) AS due_tasks ORDER BY priority, created_at, id LIMIT $3`;
  const rows = async (on: Queryable, text: string, values: unknown[]) => (await on.query<TaskRow>(text, values)).rows.map(taskRow);
  const one = async (on: Queryable, id: string) => (await rows(on, "SELECT * FROM tasks WHERE id = $1", [id]))[0];
  const byKey = async (on: Queryable, workspace: string, kind: string, key: string) =>
    (await rows(on, "SELECT * FROM tasks WHERE workspace_id = $1 AND kind = $2 AND idempotency_key = $3", [workspace, kind, key]))[0];
  const count = async (on: Queryable, text: string, values: unknown[]) => (await on.query<{ n: number }>(text, values)).rows[0].n;
  const finish = async (on: Queryable, id: string, owner: string, end: TaskEnd, returning: boolean, queue?: string) =>
    on.query<TaskRow>(`UPDATE tasks SET state = $1, output = $2, error = $3, ended_at = $4, lease_owner = NULL, lease_until = NULL, waiting_for = NULL
      WHERE id = $5 AND state = 'running' AND lease_owner = $6 AND ($7::text IS NULL OR queue = $7)${returning ? " RETURNING *" : ""}`,
    [end.state, json(end.output), json(end.error), end.at, id, owner, queue]);
  type Queues = Required<Omit<TaskRepository, "inQueue">> & {
    atomically<T>(parts: string[], change: (store: TaskRepository) => Promise<T>): Promise<T>;
  };
  const tasks = repositoryOf<Queues>(database, {
    async addDeliveries(on, queue, records) {
      if (!records.length) return;
      if (records.some(t => t.queue !== queue || !t.idempotencyKey || t.state !== "queued")) {
        throw new Error("A delivery batch requires one queue and a key for every task.");
      }
      // Use the same guard as individual admissions, including inside the outbox transaction.
      // Count with a fresh snapshot after acquiring it, and only charge rows we inserted.
      await on.query("SELECT pg_advisory_xact_lock($1, $2)", [resourceSpace("task-admission"), keyOf(queue)]);
      const changed = new Set<string>();
      let inserted = 0;
      for (let offset = 0; offset < records.length; offset += 200) {
        const args: unknown[] = [];
        const tuples = records.slice(offset, offset + 200).map(record => {
          const values = taskValues(record);
          const tuple = "(" + placeholders(values.length, args.length + 1) + ")";
          args.push(...values);
          return tuple;
        });
        const result = await on.query<{ workspace_id: string }>(`INSERT INTO tasks (${taskColumns}) VALUES ${tuples.join(",")}
          ON CONFLICT (workspace_id, kind, idempotency_key) DO NOTHING RETURNING workspace_id`, args);
        for (const row of result.rows) changed.add(row.workspace_id);
        inserted += result.rows.length;
      }
      if (!changed.size) return;
      const result = await on.query<{ total: number; largest: number }>(`
        SELECT SUM(n)::int AS total, MAX(n) FILTER (WHERE workspace_id=ANY($2::text[]))::int AS largest
        FROM (SELECT workspace_id, COUNT(*) AS n FROM tasks WHERE queue=$1 AND state IN (${WAITING}) GROUP BY workspace_id) counts`,
      [queue, [...changed]]);
      return { ...result.rows[0], inserted };
    },
    async retryFailedKeys(on, queue, workspace, kind, keys, at) {
      const result = await on.query(`UPDATE tasks SET state='queued', attempts=0, run_after=$5, error=NULL, ended_at=NULL, cancel_requested=0
        WHERE queue=$1 AND workspace_id=$2 AND kind=$3 AND state='failed' AND idempotency_key=ANY($4::text[])`,
      [queue, workspace, kind, keys, at]);
      return result.rowCount ?? 0;
    },
    async add(on, task) {
      // Joined publishers can hold different stores' locks. Order them by queue before
      // reserving any idempotency key, including a second key in the same transaction.
      // Take the lock as the input to INSERT. The quota check still needs a fresh
      // statement to see the preceding admission after a wait on this lock.
      const [added] = await rows(on, `WITH admission AS MATERIALIZED (SELECT pg_advisory_xact_lock($1, $2))
        INSERT INTO tasks (${taskColumns}) SELECT ${placeholders(26, 3)} FROM admission ON CONFLICT DO NOTHING RETURNING *`,
      [resourceSpace("task-admission"), keyOf(task.queue), ...taskValues(task)]);
      if (added) return added;
      return task.idempotencyKey === undefined ? (await one(on, task.id))!
        : byKey(on, task.workspace, task.kind, task.idempotencyKey);
    },
    get: async (on, id, queue) => queue === undefined ? one(on, id)
      : (await rows(on, "SELECT * FROM tasks WHERE id = $1 AND queue = $2", [id, queue]))[0],
    byKey,
    async list(on, { workspace, actor, queue, states, before, limit }) {
      const where: string[] = [];
      const values: unknown[] = [];
      const add = (clause: (at: string) => string, value: unknown) => { values.push(value); where.push(clause(`$${values.length}`)); };
      if (workspace) add((at) => `workspace_id = ${at}`, workspace);
      if (actor) add((at) => `(actor::jsonb ->> 'id') = ${at}`, actor);
      if (queue) add((at) => `queue = ${at}`, queue);
      if (states?.length) add((at) => `state = ANY(${at})`, states);
      if (before !== undefined) add((at) => `created_at < ${at}`, before);
      values.push(limit);
      return rows(on, `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT $${values.length}`, values);
    },
    waiting: (on, queue, workspace) => workspace === undefined
      ? count(on, `SELECT COUNT(*)::integer AS n FROM tasks WHERE queue = $1 AND state IN (${WAITING})`, [queue])
      : count(on, `SELECT COALESCE(SUM(CASE WHEN workspace_id = $2 THEN 1 ELSE 0 END), 0)::integer AS n FROM tasks WHERE queue = $1 AND state IN (${WAITING})`, [queue, workspace]),
    async admission(on, task, at, share) {
      // One scan under the admission lock. Future tasks use capacity but do not rank ahead.
      // Expired leases do rank ahead, without counting a second time against waiting capacity.
      const result = await on.query<TaskPositionCounts & { waiting: number }>(`WITH entries AS (
        SELECT workspace_id, state <> 'running' AS waiting, state = 'running' AND lease_until >= $2 AS live,
          CASE WHEN state = 'running' THEN lease_until < $2 ELSE run_after <= $2 END AS due,
          (priority, created_at, id) < ($3, $4, $5) AS earlier
        FROM tasks WHERE queue = $1 AND state IN (${WAITING}, 'running')
      ) SELECT workspace_id AS workspace, (COUNT(*) FILTER (WHERE waiting))::integer AS waiting,
        (COUNT(*) FILTER (WHERE live))::integer AS live, (COUNT(*) FILTER (WHERE due))::integer AS pending,
        (COUNT(*) FILTER (WHERE due AND earlier))::integer AS earlier FROM entries GROUP BY workspace_id`,
      [task.queue, at, task.priority === "interactive" ? 0 : 1, task.createdAt, task.id]);
      let total = 0, own = 0;
      for (const row of result.rows) {
        total += row.waiting;
        if (row.workspace === task.workspace) own = row.waiting;
      }
      return { total, own, position: positionFromCounts(task.workspace, share, result.rows) };
    },
    async ahead(on, task, at, share) {
      const result = await on.query<TaskPositionCounts>(taskPositionCountsSql("$1", "$2"), [at, task.id]);
      return positionFromCounts(task.workspace, share, result.rows);
    },
    async dueQueues(on, queues, now) {
      // Seek tasks_due in index order for each state. An IN or an OR of
      // EXISTS can scan historical rows again for every idle queue.
      const result = await on.query<{ name: string }>(`SELECT name FROM unnest($1::text[]) AS q(name)
        WHERE (SELECT true FROM tasks WHERE queue = q.name AND state = 'queued' AND run_after <= $2 ORDER BY priority, created_at LIMIT 1)
          OR (SELECT true FROM tasks WHERE queue = q.name AND state = 'waiting' AND run_after <= $2 ORDER BY priority, created_at LIMIT 1)
          OR (SELECT true FROM tasks WHERE queue = q.name AND state = 'retrying' AND run_after <= $2 ORDER BY priority, created_at LIMIT 1)
          OR (SELECT true FROM tasks WHERE queue = q.name AND state = 'running' AND lease_until < $2 ORDER BY priority, created_at LIMIT 1)`, [queues, now]);
      return new Set(result.rows.map(row => row.name));
    },
    // Use per-state UNION ALL branches so PostgreSQL seeks tasks_due (queue, state, priority, created_at)
    // and never scans historical done/failed/cancelled rows under sustained 1-minute wake load (BP64 Step S.2).
    due: (on, queue, now, limit, saturated = []) => rows(on, due, [queue, now, limit, saturated]),
    async takeNext(on, queue, now, saturated, owner, leaseUntil) {
      const [task] = await rows(on, `WITH selected AS (${due})
        UPDATE tasks AS t SET state = 'running', attempts = t.attempts + 1, lease_owner = $5, lease_until = $6,
          started_at = COALESCE(t.started_at, $2), waiting_for = NULL
        FROM selected WHERE t.id = selected.id AND t.queue = $1 RETURNING t.*`,
      [queue, now, 1, saturated, owner, leaseUntil]);
      return task;
    },
    async running(on, queue, now, inspect) {
      // Heartbeats and retries run outside the scheduling transaction. Lock just the expired
      // leases through selection and takeover. If a heartbeat won, count its new lease.
      const live = `FROM tasks AS candidate
          WHERE queue = $1 AND state = 'running' AND CASE WHEN lease_until >= $2 THEN true ELSE
            (SELECT lease_until >= $2 FROM tasks WHERE id = candidate.id AND state = 'running' FOR NO KEY UPDATE)
          END`;
      if (inspect) {
        const counts: Record<string, number> = {};
        for (const task of await rows(on, `SELECT * ${live}`, [queue, now])) {
          inspect(task);
          counts[task.workspace] = (counts[task.workspace] ?? 0) + 1;
        }
        return counts;
      }
      const found = await on.query<{ workspace_id: string; n: number }>(
        `SELECT workspace_id, COUNT(*)::integer AS n ${live} GROUP BY workspace_id`, [queue, now]);
      return Object.fromEntries(found.rows.map((row) => [row.workspace_id, row.n]));
    },
    async take(on, id, owner, now, leaseUntil, queue) {
      const changed = await on.query(`UPDATE tasks SET state = 'running', attempts = attempts + 1, lease_owner = $1, lease_until = $2,
        started_at = COALESCE(started_at, $3), waiting_for = NULL WHERE id = $4 AND ($5::text IS NULL OR queue = $5)`,
      [owner, leaseUntil, now, id, queue]);
      if (changed.rowCount !== 1) throw new Error("A task selected for a lease is missing.");
    },
    async takeMany(on, leases, now, leaseUntil, queue) {
      const changed = await on.query(`UPDATE tasks SET state = 'running', attempts = attempts + 1, lease_owner = lease.owner,
        lease_until = $3, started_at = COALESCE(started_at, $4), waiting_for = NULL
        FROM unnest($1::text[], $2::text[]) AS lease(id, owner) WHERE tasks.id = lease.id AND ($5::text IS NULL OR tasks.queue = $5)`,
      [leases.map(lease => lease.id), leases.map(lease => lease.owner), leaseUntil, now, queue]);
      if (changed.rowCount !== leases.length) throw new Error("A task selected for a lease is missing.");
    },
    async saveCheckpoint(on, id, owner, now, value) {
      const changed = await on.query("UPDATE tasks SET checkpoint = $1 WHERE id = $2 AND state = 'running' AND lease_owner = $3 AND lease_until >= $4 AND cancel_requested = 0", [json(value), id, owner, now]);
      return (changed.rowCount ?? 0) > 0;
    },
    async releaseHeld(on, owner, at) {
      const changed = await on.query("UPDATE tasks SET lease_owner = 'released:' || lease_owner, lease_until = $1 WHERE state = 'running' AND left(lease_owner, length($2)) = $2", [at - 1, owner]);
      return changed.rowCount ?? 0;
    },
    async renew(on, id, owner, leaseUntil) {
      const [held] = (await on.query<{ cancel_requested: number }>(
        "UPDATE tasks SET lease_until = $1 WHERE id = $2 AND state = 'running' AND lease_owner = $3 RETURNING cancel_requested", [leaseUntil, id, owner])).rows;
      if (held) return { held: true, cancelRequested: Boolean(held.cancel_requested) };
      const row = (await on.query<{ cancel_requested: number }>("SELECT cancel_requested FROM tasks WHERE id = $1", [id])).rows[0];
      return { held: false, cancelRequested: Boolean(row?.cancel_requested) };
    },
    finish: async (on, id, owner, end) => (await finish(on, id, owner, end, false)).rowCount === 1,
    async completeMany(on, queue, entries, at) {
      if (!entries.length) return [];
      // A takeover can put both the expired owner and its successor in one page.
      const result = await on.query<TaskRow & { ordinal: string }>(`UPDATE tasks t SET state='done', output=v.output, error=NULL, ended_at=$2,
          lease_owner=NULL, lease_until=NULL, waiting_for=NULL
        FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS v(id,owner,output,ordinal)
        WHERE t.queue=$1 AND t.id=v.id AND t.state='running' AND t.lease_owner=v.owner RETURNING t.*,v.ordinal`,
        [queue, at, entries.map(e => e.id), entries.map(e => e.owner), entries.map(e => json(e.output))]);
      const completed = entries.map((): TaskRecord | undefined => undefined);
      for (const row of result.rows) completed[Number(row.ordinal) - 1] = taskRow(row);
      return completed;
    },
    async finishAndGet(on, id, owner, end, queue) {
      const [row] = (await finish(on, id, owner, end, true, queue)).rows;
      return row && taskRow(row);
    },
    async reschedule(on, id, owner, next) {
      const changed = await on.query(`UPDATE tasks SET state = $1, run_after = $2, error = $3, waiting_for = $4, lease_owner = NULL, lease_until = NULL
        WHERE id = $5 AND state = 'running' AND lease_owner = $6`, [next.state, next.runAfter, json(next.error), next.waitingFor ?? null, id, owner]);
      return (changed.rowCount ?? 0) > 0;
    },
    async cancel(on, id, at) {
      return (await rows(on, `UPDATE tasks SET
        state = CASE WHEN state IN (${WAITING}) THEN 'cancelled' ELSE state END,
        ended_at = CASE WHEN state IN (${WAITING}) THEN $1 ELSE ended_at END,
        waiting_for = CASE WHEN state IN (${WAITING}) THEN NULL ELSE waiting_for END,
        cancel_requested = CASE WHEN state = 'running' THEN 1 ELSE cancel_requested END
        WHERE id = $2 RETURNING *`, [at, id]))[0];
    },
    async wake(on, id, at) {
      return ((await on.query("UPDATE tasks SET run_after = $1 WHERE id = $2 AND state = 'waiting'", [at, id])).rowCount ?? 0) > 0;
    },
    async retry(on, id, at) {
      await on.query("UPDATE tasks SET state = 'queued', attempts = 0, run_after = $1, error = NULL, ended_at = NULL, cancel_requested = 0 WHERE id = $2 AND state IN ('failed', 'cancelled')", [at, id]);
      return one(on, id);
    },
    async purge(on, before) { await on.query("DELETE FROM tasks WHERE ended_at IS NOT NULL AND ended_at < $1", [before]); },
    async counts(on) {
      return (await on.query<{ queue: string; state: TaskState; count: number }>("SELECT queue, state, COUNT(*)::integer AS count FROM tasks GROUP BY queue, state ORDER BY queue, state")).rows;
    },
  }, { lock: "tasks", joined: "none", joins: true,
    partOf(method, args) {
      switch (method) {
        case "get": return args[1] as string | undefined;
        case "add": case "admission": return (args[0] as TaskRecord).queue;
        case "running": case "due": case "takeNext": case "waiting": case "addDeliveries": case "retryFailedKeys": case "completeMany": return args[0] as string;
        case "take": return args[4] as string | undefined;
        case "takeMany": case "finishAndGet": return args[3] as string | undefined;
        default: return undefined;
      }
    },
  });
  // A queue still has a single lease scheduler. Whole-store operations and older
  // workers take the parent exclusively. Joined writes retain the admission lock.
  return { ...tasks, inQueue: (queue, change) => tasks.atomically([queue], change) };
}

/**
 * Events are numbered when they are written, and the transactions that write them commit in any order, so an event
 * with a lower number can commit after one with a higher. A publisher therefore says, before it draws its number,
 * that it is publishing: a lock of its transaction, shared, keyed by the last number drawn so far, which it holds to
 * its end. A reader that goes on from a cursor reads only the events numbered below the lowest such key, so it never
 * steps past an event that may still commit. The keys are the outbox's own range of advisory locks.
 */
const PUBLISHING = 2_000_000_000;
const eventLocks = resourceSpace("outbox");
const publishing = `SELECT min(((classid::bigint - ${PUBLISHING}) << 31) + objid::bigint) FROM pg_locks
  WHERE locktype = 'advisory' AND objsubid = 2 AND classid::bigint BETWEEN ${PUBLISHING} AND ${PUBLISHING + 1023}
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()`;

interface BatchOutbox extends OutboxRepository {
  claim: NonNullable<OutboxRepository["claim"]>;
  addBatch: NonNullable<OutboxRepository["addBatch"]>;
  confirmed(ids: readonly string[]): Promise<Set<string>>;
}

type FreshEvents = Parameters<BatchOutbox["addBatch"]>[0];
type Projection = { database: PostgresDatabase; write(entries: FreshEvents): Promise<ReadonlySet<string>> };
const projections = new WeakMap<object, Projection>();

export function projectionTicket(database: PostgresDatabase, write: Projection["write"]) {
  const ticket = {};
  projections.set(ticket, { database, write });
  return ticket;
}

// Keep the same publication and per-event locks for regular inserts and
// for a conditional outbox embedded in a larger data-modifying statement.
export function outboxInsert(entries: FreshEvents, values: unknown[], conditions?: { required: (string | null)[]; inserted: string }) {
  const parameter = (value: unknown) => "$" + values.push(value);
  const space = parameter(eventLocks);
  const parameters = [
    parameter(entries.map(({ event }) => keyOf(event.id))) + "::integer[]",
    parameter(entries.map(({ event }) => event.id)) + "::text[]",
    parameter(entries.map(({ event }) => event.workspace)) + "::text[]",
    parameter(entries.map(({ event }) => event.type)) + "::text[]",
    parameter(entries.map(({ event }) => JSON.stringify(event))) + "::text[]",
    parameter(entries.map(entry => entry.at)) + "::bigint[]",
  ];
  if (conditions) parameters.push(parameter(conditions.required) + "::text[]");
  const filter = conditions ? `WHERE batch.required IS NULL OR batch.required = ANY(${conditions.inserted})` : "";
  return `WITH publishing AS MATERIALIZED (
    SELECT pg_advisory_xact_lock_shared(${PUBLISHING} + (last_value >> 31)::integer, (last_value & 2147483647)::integer)
    FROM outbox_seq_seq
  ), guarded AS MATERIALIZED (
    SELECT batch.*, pg_advisory_xact_lock(${space}, batch.key)
    FROM unnest(${parameters.join(", ")})
      WITH ORDINALITY AS batch(key, id, workspace_id, type, envelope, created_at${conditions ? ", required" : ""}, ordinal)
    ${filter}
  ) INSERT INTO outbox (id, workspace_id, type, envelope, created_at)
    SELECT id, workspace_id, type, envelope, created_at FROM publishing CROSS JOIN guarded ORDER BY ordinal`;
}

export function postgresOutbox(database: PostgresDatabase): OutboxRepository {
  const envelopes = async (on: Queryable, text: string, values: unknown[]) => (await on.query<{ envelope: string }>(text, values)).rows.map(envelopeOf);
  const delivered = credentialReads<string>(database.primary, async (on, _partition, ids) => {
    if (ids.length === 1) await lockResource(on, "outbox", ids[0]);
    else {
      const keys = [...new Set(ids.map(keyOf))].sort((a, b) => a - b);
      await on.query("SELECT pg_advisory_xact_lock($1, key) FROM unnest($2::integer[]) AS locks(key)", [eventLocks, keys]);
    }
    const events = await on.query<{ id: string; envelope: string }>("SELECT id, envelope FROM outbox WHERE id=ANY($1::text[])", [ids]);
    return new Map(events.rows.map(row => [row.id, row.envelope]));
  });
  const repository = repositoryOf<BatchOutbox>(database, {
    async add(on, event: EventEnvelope, at) {
      // The event's own lock, kept to the end of the transaction it is published in: a reader that asks for it by its
      // id waits for that transaction, which is how the events' listeners learn that it committed (server-core's
      // events/bus.ts), now that transactions of different stores no longer take turns.
      // Materialize the two guards before INSERT draws its sequence number. Keeping them in one
      // statement also keeps the writer off the network between the locks and each outbox row.
      await on.query(`WITH guarded AS MATERIALIZED (
        SELECT pg_advisory_xact_lock($6, $7),
          pg_advisory_xact_lock_shared(${PUBLISHING} + (last_value >> 31)::integer, (last_value & 2147483647)::integer)
        FROM outbox_seq_seq
      ) INSERT INTO outbox (id, workspace_id, type, envelope, created_at) SELECT $1, $2, $3, $4, $5 FROM guarded`,
      [event.id, event.workspace, event.type, JSON.stringify(event), at, eventLocks, keyOf(event.id)]);
    },
    async addBatch(on, entries) {
      if (!entries.length) return;
      // One publishing fence covers every sequence number drawn by the statement.
      // Each event still has its own commit guard for listeners in other transactions.
      const values: unknown[] = [];
      await on.query(outboxInsert(entries, values), values);
    },
    undispatched: (on, limit) => envelopes(on, "SELECT envelope FROM outbox WHERE dispatched_at IS NULL ORDER BY seq LIMIT $1", [limit]),
    async stats(on) {
      const row = (await on.query<{ undispatched: number; oldest: string | null }>(
        "SELECT COUNT(*)::integer AS undispatched, MIN(created_at)::text AS oldest FROM outbox WHERE dispatched_at IS NULL",
      )).rows[0];
      const oldest = row?.oldest !== null && row?.oldest !== undefined ? Number(row.oldest) : undefined;
      return { undispatched: row?.undispatched ?? 0, ...(oldest !== undefined && Number.isFinite(oldest) ? { oldestUndispatchedAt: oldest } : {}) };
    },
    async claim(on, ids, at) {
      const { rows } = await on.query<{ id: string }>(
        "UPDATE outbox SET dispatched_at = $1 WHERE id = ANY($2::text[]) AND dispatched_at IS NULL RETURNING id", [at, ids]);
      return new Set(rows.map(row => row.id));
    },
    async dispatched(on, ids, at) {
      if (ids.length) await on.query("UPDATE outbox SET dispatched_at = $1 WHERE id = ANY($2)", [at, ids]);
    },
    async confirmed(on, ids) {
      const found = new Set<string>();
      // Take the same event locks as get(). A separate statement sees commits that finished
      // during the wait, because READ COMMITTED refreshes the snapshot between statements.
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        const keys = [...new Set(batch.map(keyOf))].sort((a, b) => a - b);
        await on.query("SELECT pg_advisory_xact_lock($1, key) FROM unnest($2::integer[]) AS locks(key)", [eventLocks, keys]);
        const { rows } = await on.query<{ id: string }>("SELECT id FROM outbox WHERE id = ANY($1::text[])", [batch]);
        for (const row of rows) found.add(row.id);
      }
      return found;
    },
    async get(on, id) {
      const envelope = await delivered(on, "outbox", id);
      return envelope === undefined ? undefined : envelopeOf({ envelope });
    },
    async position(on, workspace, id) { return (await on.query<{ position: string }>("SELECT seq::text AS position FROM outbox WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]?.position; },
    async expiring(on, before) {
      const result = await on.query<{ workspace: string; oldest: string }>(
        "SELECT workspace_id AS workspace, MIN(dispatched_at) AS oldest FROM outbox WHERE dispatched_at < $1 GROUP BY workspace_id", [before]);
      return result.rows.map(row => ({ workspace: row.workspace, oldest: Number(row.oldest) }));
    },
    async purge(on, before, workspace) {
      await on.query("DELETE FROM outbox WHERE workspace_id = $1 AND dispatched_at IS NOT NULL AND dispatched_at < $2", [workspace, before]);
    },
    list(on, { workspace, type, before, since, until, actorId, limit, reader }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (type) { values.push(type); where.push(`type = $${values.length}`); }
      if (since !== undefined) { values.push(since); where.push(`created_at >= $${values.length}`); }
      if (until !== undefined) { values.push(until); where.push("created_at < $" + values.length); }
      if (actorId !== undefined) { values.push(actorId); where.push("envelope::json->>'actorid' = $" + values.length); }
      if (reader) {
        values.push(reader.kind === "person" ? reader.id : null);
        where.push(`(envelope::json->>'audience' IS DISTINCT FROM 'actor' OR (envelope::json->>'actorkind' = 'person' AND envelope::json->>'actorid' = $${values.length}))`);
      }
      if (before !== undefined) { values.push(before); where.push(`seq < COALESCE((SELECT seq FROM outbox WHERE id = $${values.length}), 0)`); }
      values.push(limit);
      return envelopes(on, `SELECT envelope FROM outbox WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${values.length}`, values);
    },
    following(on, { workspace, after, since, limit }) {
      const values: unknown[] = [workspace, since];
      let from = "";
      if (after !== undefined) { values.push(after); from = `AND seq > COALESCE((SELECT seq FROM outbox WHERE id = $${values.length}), 0)`; }
      values.push(limit);
      // Never past an event that is not committed yet: only below the number every publisher still under way drew from.
      return envelopes(on, `SELECT envelope FROM outbox WHERE workspace_id = $1 AND created_at >= $2 ${from}
        AND seq < COALESCE((${publishing}), seq + 1) ORDER BY seq LIMIT $${values.length}`, values);
    },
  }, { lock: "outbox", joined: "none", joins: true });
  const outbox: OutboxRepository = { ...repository, commitOutcome: () => commitOutcome(database) };
  // The ordinary pg client can execute the projection and COMMIT separately on its pinned connection.
  // A transport with its own terminal statement can still opt out.
  if (!("projectedWrites" in database.pool) || database.pool.projectedWrites) {
    outbox.project = async (ticket, entries) => {
      const projection = projections.get(ticket);
      if (!projection || projection.database !== database) throw new Error("Invalid outbox projection.");
      projections.delete(ticket);
      return projection.write(entries);
    };
  }
  return outbox;
}

export function postgresAudit(database: PostgresDatabase): AuditRepository {
  const familyJsonKey: Record<AuditFamily, string> = {
    email: "mail", groups: "groupChange", search: "search", profile: "profileChange", rules: "ruleExecution", takeout: "takeout",
  };
  const likeEscape = (text: string) => `%${text.trim().toLowerCase().replaceAll(/[\\%_]/g, "\\$&")}%`;
  return repositoryOf<AuditRepository>(database, {
    async add(on, record, options) {
      const conflict = options?.ifAbsent ? " ON CONFLICT (id) DO NOTHING" : "";
      await on.query(`INSERT INTO audit_log (${auditColumns}) VALUES (${placeholders(auditColumnCount)})${conflict}`, auditValues(record));
    },
    async list(on, { workspace, actor, capability, outcome, kind, resource, from, to, task, operation, grant, agent, actedBy, query, family, sender, recipient, messageId, deliveryStatus, ruleId, exportStage, exportScope, searchScope, changeKind, before, limit }) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const add = (column: string, value: unknown, operator = "=") => { values.push(value); where.push(`${column} ${operator} $${values.length}`); };
      if (actor) add("actor_id", actor);
      if (capability) add("capability", capability);
      if (outcome) add("outcome", outcome);
      // A prefix compared as text, so that `%` and `_` in it are themselves and not patterns.
      if (kind) { values.push(kind); where.push(`left(capability, char_length($${values.length}::text)) = $${values.length}::text`); }
      if (resource) add("resource_id", resource);
      if (from !== undefined) add("at", from, ">=");
      if (to !== undefined) add("at", to, "<");
      if (task) add("activity_task", task);
      if (operation) add("operation_id", operation);
      if (grant) add("grant_id", grant);
      if (agent === true) where.push("agent_id IS NOT NULL");
      else if (agent) add("agent_id", agent);
      if (actedBy === "agent") {
        where.push("((operation IS NOT NULL AND ((operation::jsonb -> '_attribution' ->> 'actedBy') = 'agent' OR (operation::jsonb ->> 'actedBy') = 'agent')) OR ((operation IS NULL OR COALESCE(operation::jsonb -> '_attribution' ->> 'actedBy', operation::jsonb ->> 'actedBy') IS NULL) AND agent_id IS NOT NULL))");
      } else if (actedBy === "person") {
        where.push("((actor::jsonb ->> 'kind') = 'person' AND ((operation IS NOT NULL AND ((operation::jsonb -> '_attribution' ->> 'actedBy') = 'person' OR (operation::jsonb ->> 'actedBy') = 'person')) OR ((operation IS NULL OR COALESCE(operation::jsonb -> '_attribution' ->> 'actedBy', operation::jsonb ->> 'actedBy') IS NULL) AND agent_id IS NULL)))");
      }
      if (family) {
        const prefixes = auditFamilyPrefixes[family];
        const parts: string[] = [];
        for (const prefix of prefixes) {
          values.push(prefix);
          parts.push(`left(capability, char_length($${values.length}::text)) = $${values.length}::text`);
        }
        const jsonKey = familyJsonKey[family];
        if (jsonKey) parts.push(`(operation IS NOT NULL AND (operation::jsonb -> '${jsonKey}') IS NOT NULL)`);
        where.push(`(${parts.join(" OR ")})`);
      }
      if (sender?.trim()) {
        values.push(likeEscape(sender));
        where.push(`(operation IS NOT NULL AND LOWER(COALESCE(operation::jsonb -> 'mail' ->> 'sender', '')) LIKE $${values.length} ESCAPE '\\')`);
      }
      if (recipient?.trim()) {
        values.push(likeEscape(recipient));
        const p = `$${values.length}`;
        where.push(`(operation IS NOT NULL AND ((jsonb_typeof(operation::jsonb -> 'mail' -> 'recipients') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(operation::jsonb -> 'mail' -> 'recipients') AS r(val) WHERE LOWER(r.val) LIKE ${p} ESCAPE '\\')) OR (jsonb_typeof(operation::jsonb -> 'recipients') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(operation::jsonb -> 'recipients') AS r(val) WHERE LOWER(r.val) LIKE ${p} ESCAPE '\\'))))`);
      }
      if (messageId?.trim()) {
        values.push(likeEscape(messageId));
        where.push(`(operation IS NOT NULL AND LOWER(COALESCE(operation::jsonb -> 'mail' ->> 'messageId', '')) LIKE $${values.length} ESCAPE '\\')`);
      }
      if (deliveryStatus?.trim()) {
        values.push(deliveryStatus.trim().toLowerCase());
        where.push(`(operation IS NOT NULL AND LOWER(COALESCE(operation::jsonb -> 'mail' ->> 'deliveryStatus', '')) = $${values.length})`);
      }
      if (ruleId?.trim()) {
        values.push(ruleId.trim());
        const p = `$${values.length}`;
        where.push(`(operation IS NOT NULL AND (operation::jsonb -> 'ruleExecution' ->> 'ruleId' = ${p} OR operation::jsonb -> 'mail' ->> 'ruleId' = ${p} OR operation::jsonb -> 'retention' ->> 'ruleId' = ${p}))`);
      }
      if (exportStage?.trim()) {
        values.push(exportStage.trim().toLowerCase());
        where.push(`(operation IS NOT NULL AND LOWER(COALESCE(operation::jsonb -> 'takeout' ->> 'stage', '')) = $${values.length})`);
      }
      if (exportScope?.trim()) {
        values.push(exportScope.trim().toLowerCase());
        where.push(`(operation IS NOT NULL AND LOWER(COALESCE(operation::jsonb -> 'takeout' ->> 'scope', '')) = $${values.length})`);
      }
      if (searchScope?.trim()) {
        values.push(searchScope.trim().toLowerCase());
        where.push(`(operation IS NOT NULL AND jsonb_typeof(operation::jsonb -> 'search' -> 'scope') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(operation::jsonb -> 'search' -> 'scope') AS s(val) WHERE LOWER(s.val) = $${values.length}))`);
      }
      if (changeKind?.trim()) {
        values.push(changeKind.trim().toLowerCase());
        const p = `$${values.length}`;
        where.push(`(operation IS NOT NULL AND (LOWER(COALESCE(operation::jsonb -> 'groupChange' ->> 'action', '')) = ${p} OR LOWER(COALESCE(operation::jsonb -> 'profileChange' ->> 'changeKind', '')) = ${p}))`);
      }
      const trimmed = query?.trim();
      if (trimmed) {
        const escaped = `%${trimmed.toLowerCase().replaceAll(/[\\%_]/g, "\\$&")}%`;
        values.push(escaped);
        const param = `$${values.length}`;
        where.push(`(LOWER(capability) LIKE ${param} ESCAPE '\\' OR LOWER(actor_id) LIKE ${param} ESCAPE '\\' OR LOWER(actor) LIKE ${param} ESCAPE '\\' OR LOWER(COALESCE(resource_id, '')) LIKE ${param} ESCAPE '\\' OR LOWER(outcome) LIKE ${param} ESCAPE '\\' OR LOWER(channel) LIKE ${param} ESCAPE '\\' OR LOWER(request_id) LIKE ${param} ESCAPE '\\' OR LOWER(COALESCE(operation, '')) LIKE ${param} ESCAPE '\\')`);
      }
      if (before !== undefined) { values.push(before); where.push(`seq < COALESCE((SELECT seq FROM audit_log WHERE id = $${values.length}), 0)`); }
      values.push(limit);
      return (await on.query<AuditRow>(`SELECT * FROM audit_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT $${values.length}`, values)).rows.map(auditRow);
    },
  }, { lock: "audit", joined: "none", joins: true, late: ["list"] });
}

export function postgresIdempotency(database: PostgresDatabase): IdempotencyRepository {
  return repositoryOf<IdempotencyRepository>(database, {
    async putResult(on, row) {
      // The caller opens a transaction. Concurrent API replicas reserve quota for this workspace in order.
      await on.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [temporaryResultKind, row.workspace]);
      const { rows } = await on.query("SELECT count(*) AS count, coalesce(sum(CAST(fingerprint AS bigint)), 0) AS bytes FROM idempotency_keys WHERE workspace_id = $1 AND capability = $2 AND expires_at > $3", [row.workspace, temporaryResultKind, row.createdAt]);
      const size = Buffer.byteLength(row.data);
      if (Number(rows[0].count) >= resultQuota.count || Number(rows[0].bytes) + size > resultQuota.bytes) return false;
      await on.query("INSERT INTO idempotency_keys (workspace_id, actor_id, key, capability, fingerprint, state, output, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,'done',$6,$7,$8)",
        [row.workspace, row.actor, row.key, temporaryResultKind, String(size), row.data, row.createdAt, row.expiresAt]);
      return true;
    },
    async readResult(on, workspace, actor, key, now) {
      const { rows } = await on.query("SELECT output FROM idempotency_keys WHERE workspace_id = $1 AND actor_id = $2 AND key = $3 AND capability = $4 AND expires_at > $5", [workspace, actor, key, temporaryResultKind, now]);
      return rows[0]?.output as string | undefined;
    },
    async get(on, workspace, actor, key, now) {
      const there = (await on.query<IdempotencyRow>("SELECT * FROM idempotency_keys WHERE workspace_id = $1 AND actor_id = $2 AND key = $3 AND expires_at > $4", [workspace, actor, key, now])).rows[0];
      return there && idempotencyRow(there);
    },
    async active(on, workspace, actor, key, now) {
      const result = await on.query("SELECT 1 FROM idempotency_keys WHERE workspace_id = $1 AND actor_id = $2 AND key = $3 AND expires_at > $4", [workspace, actor, key, now]);
      return result.rows.length > 0;
    },
    async claim(on, entry) {
      // A key is taken by one statement, so two processes asking at once cannot both have it.
      const put = await on.query(`INSERT INTO idempotency_keys (workspace_id, actor_id, key, capability, fingerprint, state, output, created_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, 'pending', NULL, $6, $7) ON CONFLICT DO NOTHING`,
      [entry.workspace, entry.actor, entry.key, entry.capability, entry.fingerprint, entry.createdAt, entry.expiresAt]);
      if (put.rowCount) return undefined;
      const renewed = await on.query(`UPDATE idempotency_keys SET capability = $1, fingerprint = $2, state = 'pending', output = NULL, created_at = $3, expires_at = $4
        WHERE workspace_id = $5 AND actor_id = $6 AND key = $7 AND expires_at <= $3`,
      [entry.capability, entry.fingerprint, entry.createdAt, entry.expiresAt, entry.workspace, entry.actor, entry.key]);
      if (renewed.rowCount) return undefined;
      const there = (await on.query<IdempotencyRow>("SELECT * FROM idempotency_keys WHERE workspace_id = $1 AND actor_id = $2 AND key = $3", [entry.workspace, entry.actor, entry.key])).rows[0];
      return there && idempotencyRow(there);
    },
    async complete(on, workspace, actor, key, output) {
      await on.query("UPDATE idempotency_keys SET state = 'done', output = $1 WHERE workspace_id = $2 AND actor_id = $3 AND key = $4", [json(output) ?? "null", workspace, actor, key]);
    },
    async release(on, workspace, actor, key) {
      await on.query("DELETE FROM idempotency_keys WHERE workspace_id = $1 AND actor_id = $2 AND key = $3", [workspace, actor, key]);
    },
    async sweep(on, now) {
      await on.query("DELETE FROM idempotency_keys WHERE expires_at <= $1", [now]);
    },
  }, { lock: "idempotency", joined: "none", joins: true });
}

/** Requests (AP3). Every statement is safe on its own: a request ends, moves on and is used by one conditional update each. */
export function postgresRequests(database: PostgresDatabase): RequestRepository {
  const rows = async (on: Queryable, text: string, values: unknown[]) => (await on.query<RequestRow>(text, values)).rows.map(requestRow);
  const one = async (on: Queryable, id: string) => (await rows(on, `SELECT ${requestColumns} FROM requests WHERE id = $1`, [id]))[0];
  return repositoryOf<RequestRepository>(database, {
    async add(on, request, reviewInput) {
      const put = await on.query(`INSERT INTO requests (${requestColumns}, review_input) VALUES (${placeholders(requestColumns.split(",").length + 1)}) ON CONFLICT DO NOTHING`, [...requestValues(request), json(reviewInput)]);
      if (put.rowCount) return (await one(on, request.id))!;
      return (await rows(on, `SELECT ${requestColumns} FROM requests WHERE workspace_id = $1 AND key = $2 AND state = 'waiting'`, [request.workspace, request.key]))[0];
    },
    get: (on, id) => one(on, id),
    async reviewInput(on, id) {
      const { rows } = await on.query<{ review_input: string | null }>("SELECT review_input FROM requests WHERE id = $1", [id]);
      return rows[0]?.review_input ? JSON.parse(rows[0].review_input) : undefined;
    },
    async latest(on, workspace, key) {
      return (await rows(on, `SELECT ${requestColumns} FROM requests WHERE workspace_id = $1 AND key = $2 ORDER BY created_at DESC, id DESC LIMIT 1`, [workspace, key]))[0];
    },
    async list(on, { workspace, ids, asker, deciders, decidedBy, states, before, limit }) {
      const where: string[] = [];
      const values: unknown[] = [];
      const add = (clause: (at: string) => string, value: unknown) => { values.push(value); where.push(clause(`$${values.length}`)); };
      add((at) => `workspace_id = ${at}`, workspace);
      if (ids) add((at) => `id = ANY(${at})`, ids);
      if (asker) add((at) => `asker_id = ${at}`, asker);
      if (decidedBy) add((at) => `state IN ('approved', 'declined') AND decided_by::jsonb->>'id' = ${at}`, decidedBy);
      if (before) {
        values.push(before.createdAt, before.id);
        where.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
      }
      if (deciders) {
        if (!deciders.length) return [];
        const found = deciders.map((key) => { values.push(deciderNeedle(key)); return `strpos(deciders, $${values.length}) > 0`; });
        where.push(`state = 'waiting' AND (${found.join(" OR ")})`);
      }
      if (states?.length) add((at) => `state = ANY(${at})`, states);
      values.push(limit);
      return rows(on, `SELECT ${requestColumns} FROM requests WHERE ${where.join(" AND ")} ORDER BY ${decidedBy ? "decided_at" : "created_at"} DESC, id DESC LIMIT $${values.length}`, values);
    },
    async end(on, id, change) {
      return (await rows(on, `UPDATE requests SET state = $1, decided_at = $2, decided_by = $3, reason = $4, deciders = '' WHERE id = $5 AND state = 'waiting' RETURNING ${requestColumns}`,
        [change.state, change.at, json(change.by), change.reason ?? null, id]))[0];
    },
    async recordApproval(on, id, vote) {
      return (await rows(on, `
        UPDATE requests
        SET approvals_json = (approvals_json::jsonb || $2::jsonb)::text
        WHERE id = $1
          AND state = 'waiting'
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(approvals_json::jsonb) AS elem
            WHERE elem ->> 'id' = $3
          )
        RETURNING ${requestColumns}
      `, [id, JSON.stringify([vote]), vote.id]))[0];
    },
    async advance(on, id, from, expiresAt) {
      const request = await one(on, id);
      if (!request || from + 1 >= request.route.length) return false;
      const moved = await on.query("UPDATE requests SET stage = $1, expires_at = $2, deciders = $3 WHERE id = $4 AND state = 'waiting' AND stage = $5",
        [from + 1, expiresAt, decidersText(request.route[from + 1]), id, from]);
      return (moved.rowCount ?? 0) > 0;
    },
    async use(on, id, at) {
      return ((await on.query("UPDATE requests SET used_at = $1 WHERE id = $2 AND state = 'approved' AND used_at IS NULL", [at, id])).rowCount ?? 0) > 0;
    },
    expired: (on, now, limit) => rows(on, `SELECT ${requestColumns} FROM requests WHERE state = 'waiting' AND expires_at <= $1 ORDER BY expires_at, id LIMIT $2`, [now, limit]),
    decidedSince: (on, since, limit) => rows(on, `SELECT ${requestColumns} FROM requests WHERE task_id IS NOT NULL AND decided_at >= $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [since, limit]),
    async purge(on, before) { await on.query("DELETE FROM requests WHERE decided_at IS NOT NULL AND decided_at < $1", [before]); },
  }, { lock: "requests", joined: "none", joins: true });
}
