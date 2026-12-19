import { auditFamilyPrefixes, type AuditFamily } from "@open-workspace/core/audit-families";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { TaskState } from "@open-workspace/core/task";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import { resultQuota, temporaryResultKind, type IdempotencyRepository } from "@open-workspace/server-core/idempotency";
import type { RequestApprovalVote } from "@open-workspace/core/request";
import type { RequestRecord, RequestRepository } from "@open-workspace/server-core/requests/repository";
import { positionFromCounts, type TaskPositionCounts, type TaskRepository } from "@open-workspace/server-core/tasks/repository";
import {
  auditColumnCount, auditColumns, auditRow, auditValues, deciderNeedle, decidersText, envelopeOf, idempotencyRow, json, requestColumns, requestRow, requestValues, taskColumns, taskPositionCountsSql, taskRow, taskValues,
  type AuditRow, type IdempotencyRow, type RequestRow, type TaskRow,
} from "../schema/work.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/* The platform's own stores in SQLite (schema/work.ts). Each joins a transaction it is called in. */

const WAITING = "'queued', 'waiting', 'retrying'";

export function sqliteTasks(database: SqliteDatabase): TaskRepository {
  const sql = (text: string) => database.prepare(text);
  const insert = `INSERT INTO tasks (${taskColumns}) VALUES (${taskColumns.split(",").map(() => "?").join(", ")})`;
  const add = sql(insert + " ON CONFLICT DO NOTHING");
  const deliver = sql(insert + " ON CONFLICT (workspace_id, kind, idempotency_key) DO NOTHING");
  const capacity = sql(`SELECT SUM(n) AS total, MAX(n) FILTER (WHERE workspace_id IN (SELECT value FROM json_each(?))) AS largest
    FROM (SELECT workspace_id, COUNT(*) AS n FROM tasks WHERE queue = ? AND state IN (${WAITING}) GROUP BY workspace_id)`);
  const byKey = sql("SELECT * FROM tasks WHERE workspace_id = ? AND kind = ? AND idempotency_key = ?");
  const get = sql("SELECT * FROM tasks WHERE id = ?");
  const waiting = sql(`SELECT COUNT(*) AS n FROM tasks WHERE queue = ? AND state IN (${WAITING})`);
  // Aggregate workspace match over tasks_due (queue, state) so SQLite never picks tasks_workspace
  // and scans historical done/failed/cancelled rows (100x faster at 60k+ completed tasks; BP64 Step S.2).
  const waitingOf = sql(`SELECT COALESCE(SUM(CASE WHEN workspace_id = ? THEN 1 ELSE 0 END), 0) AS n FROM tasks WHERE queue = ? AND state IN (${WAITING})`);
  const ahead = sql(taskPositionCountsSql("?", "?"));
  // With one organization at its limit there may be tens of thousands of rows
  // to reject on every worker pass. Two range seeks on tasks_workspace tell us
  // if any other organization could have work, including an expired lease.
  const outside = sql("SELECT 1 FROM tasks WHERE workspace_id < ? OR workspace_id > ? LIMIT 1");
  // Use per-state UNION ALL branches so SQLite seeks tasks_due (queue, state, priority, created_at)
  // in priority/created_at order and skips historical done/failed/cancelled rows (BP64 Step S.2).
  const due = sql(`SELECT * FROM (
      SELECT * FROM tasks WHERE queue = ? AND state = 'queued' AND run_after <= ? AND workspace_id NOT IN (SELECT value FROM json_each(?))
      UNION ALL
      SELECT * FROM tasks WHERE queue = ? AND state = 'waiting' AND run_after <= ? AND workspace_id NOT IN (SELECT value FROM json_each(?))
      UNION ALL
      SELECT * FROM tasks WHERE queue = ? AND state = 'retrying' AND run_after <= ? AND workspace_id NOT IN (SELECT value FROM json_each(?))
      UNION ALL
      SELECT * FROM tasks WHERE queue = ? AND state = 'running' AND lease_until < ? AND workspace_id NOT IN (SELECT value FROM json_each(?))
    ) ORDER BY priority, created_at, id LIMIT ?`);
  const running = sql("SELECT workspace_id, COUNT(*) AS n FROM tasks WHERE queue = ? AND state = 'running' AND lease_until >= ? GROUP BY workspace_id");
  const take = sql("UPDATE tasks SET state = 'running', attempts = attempts + 1, lease_owner = ?, lease_until = ?, started_at = COALESCE(started_at, ?), waiting_for = NULL WHERE id = ?");
  const checkpoint = sql("UPDATE tasks SET checkpoint = ? WHERE id = ? AND state = 'running' AND lease_owner = ? AND lease_until >= ? AND cancel_requested = 0");
  const renew = sql("UPDATE tasks SET lease_until = ? WHERE id = ? AND state = 'running' AND lease_owner = ?");
  const releaseHeld = sql("UPDATE tasks SET lease_owner = 'released:' || lease_owner, lease_until = ? WHERE state = 'running' AND substr(lease_owner, 1, length(?)) = ?");
  const finish = sql(`UPDATE tasks SET state = ?, output = ?, error = ?, ended_at = ?, lease_owner = NULL, lease_until = NULL, waiting_for = NULL
    WHERE id = ? AND state = 'running' AND lease_owner = ?`);
  const reschedule = sql(`UPDATE tasks SET state = ?, run_after = ?, error = ?, waiting_for = ?, lease_owner = NULL, lease_until = NULL
    WHERE id = ? AND state = 'running' AND lease_owner = ?`);
  const cancelWaiting = sql(`UPDATE tasks SET state = 'cancelled', ended_at = ?, waiting_for = NULL WHERE id = ? AND state IN (${WAITING})`);
  const cancelRunning = sql("UPDATE tasks SET cancel_requested = 1 WHERE id = ? AND state = 'running'");
  const wake = sql("UPDATE tasks SET run_after = ? WHERE id = ? AND state = 'waiting'");
  const retry = sql("UPDATE tasks SET state = 'queued', attempts = 0, run_after = ?, error = NULL, ended_at = NULL, cancel_requested = 0 WHERE id = ? AND state IN ('failed', 'cancelled')");
  const counts = sql("SELECT queue, state, COUNT(*) AS count FROM tasks GROUP BY queue, state ORDER BY queue, state");
  const one = (row: unknown) => row ? taskRow(row as TaskRow) : undefined;

  return repositoryOf<TaskRepository & Required<Pick<TaskRepository, "addDeliveries">>>(database, {
    // The outbox already holds the SQLite writer. Charge only new deliveries,
    // once per page, without calculating a user-facing position for each one.
    addDeliveries(queue, records) {
      if (records.some(task => task.queue !== queue || !task.idempotencyKey || task.state !== "queued")) {
        throw new Error("A delivery batch requires one queue and a key for every task.");
      }
      const changed = new Set<string>();
      let inserted = 0;
      for (const task of records) {
        if (deliver.run(...taskValues(task)).changes) {
          inserted++;
          changed.add(task.workspace);
        }
      }
      if (!inserted) return;
      const { total, largest } = capacity.get(JSON.stringify([...changed]), queue) as { total: number; largest: number };
      return { total, largest, inserted };
    },
    add: (task) => {
      add.run(...taskValues(task));
      return one(task.idempotencyKey === undefined ? get.get(task.id) : byKey.get(task.workspace, task.kind, task.idempotencyKey))!;
    },
    get(id, queue) {
      const task = one(get.get(id));
      return queue === undefined || task?.queue === queue ? task : undefined;
    },
    byKey: (workspace, kind, key) => one(byKey.get(workspace, kind, key)),
    list: ({ workspace, actor, queue, states, before, limit }) => {
      const where: string[] = [];
      const values: unknown[] = [];
      if (workspace) { where.push("workspace_id = ?"); values.push(workspace); }
      if (actor) { where.push("json_extract(actor, '$.id') = ?"); values.push(actor); }
      if (queue) { where.push("queue = ?"); values.push(queue); }
      if (states?.length) { where.push(`state IN (${states.map(() => "?").join(", ")})`); values.push(...states); }
      if (before !== undefined) { where.push("created_at < ?"); values.push(before); }
      return (sql(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...values, limit) as TaskRow[]).map(taskRow);
    },
    waiting: (queue, workspace) => ((workspace === undefined ? waiting.get(queue) : waitingOf.get(workspace, queue)) as { n: number }).n,
    ahead: (task, at, share) => positionFromCounts(task.workspace, share, ahead.all(at, task.id) as unknown as TaskPositionCounts[]),
    due: (queue, now, limit, saturated = []) => {
      if (saturated.length === 1 && !outside.get(saturated[0], saturated[0])) return [];
      const sat = JSON.stringify(saturated);
      return (due.all(queue, now, sat, queue, now, sat, queue, now, sat, queue, now, sat, limit) as TaskRow[]).map(taskRow);
    },
    running(queue, now, inspect) {
      if (inspect) {
        const active = sql("SELECT * FROM tasks WHERE queue = ? AND state = 'running' AND lease_until >= ?");
        for (const row of active.all(queue, now) as TaskRow[]) inspect(taskRow(row));
      }
      return Object.fromEntries((running.all(queue, now) as { workspace_id: string; n: number }[]).map((row) => [row.workspace_id, row.n]));
    },
    take: (id, owner, now, leaseUntil) => void take.run(owner, leaseUntil, now, id),
    saveCheckpoint: (id, owner, now, value) => checkpoint.run(json(value), id, owner, now).changes > 0,
    releaseHeld: (owner, at) => Number(releaseHeld.run(at - 1, owner, owner).changes),
    renew: (id, owner, leaseUntil) => {
      const held = renew.run(leaseUntil, id, owner).changes > 0;
      return { held, cancelRequested: Boolean((get.get(id) as TaskRow | undefined)?.cancel_requested) };
    },
    finish: (id, owner, end) => finish.run(end.state, json(end.output), json(end.error), end.at, id, owner).changes > 0,
    reschedule: (id, owner, next) => reschedule.run(next.state, next.runAfter, json(next.error), next.waitingFor ?? null, id, owner).changes > 0,
    cancel: (id, at) => {
      if (!cancelWaiting.run(at, id).changes) cancelRunning.run(id);
      return one(get.get(id));
    },
    wake: (id, at) => wake.run(at, id).changes > 0,
    retry: (id, at) => { retry.run(at, id); return one(get.get(id)); },
    purge: (before) => void sql("DELETE FROM tasks WHERE ended_at IS NOT NULL AND ended_at < ?").run(before),
    counts: () => counts.all() as { queue: string; state: TaskState; count: number }[],
  }, { joins: true });
}

export function sqliteOutbox(database: SqliteDatabase): OutboxRepository {
  const sql = (text: string) => database.prepare(text);
  const add = sql("INSERT INTO outbox (id, workspace_id, type, envelope, created_at) VALUES (?, ?, ?, ?, ?)");
  const position = sql("SELECT CAST(seq AS TEXT) AS position FROM outbox WHERE workspace_id = ? AND id = ?");
  const undispatched = sql("SELECT envelope FROM outbox WHERE dispatched_at IS NULL ORDER BY seq LIMIT ?");
  const stats = sql("SELECT COUNT(*) AS undispatched, MIN(created_at) AS oldest FROM outbox WHERE dispatched_at IS NULL");
  const dispatched = sql("UPDATE outbox SET dispatched_at = ? WHERE id = ?");
  const get = sql("SELECT envelope FROM outbox WHERE id = ?");
  return repositoryOf<OutboxRepository>(database, {
    add: (event: EventEnvelope, at) => void add.run(event.id, event.workspace, event.type, JSON.stringify(event), at),
    undispatched: (limit) => (undispatched.all(limit) as { envelope: string }[]).map(envelopeOf),
    stats: () => {
      const row = stats.get() as { undispatched: number; oldest: number | null } | undefined;
      return { undispatched: row?.undispatched ?? 0, ...(row?.oldest !== null && row?.oldest !== undefined ? { oldestUndispatchedAt: row.oldest } : {}) };
    },
    dispatched: (ids, at) => { for (const id of ids) dispatched.run(at, id); },
    get: (id) => { const row = get.get(id) as { envelope: string } | undefined; return row && envelopeOf(row); },
    position: (workspace, id) => (position.get(workspace, id) as { position: string } | undefined)?.position,
    expiring: (before) => sql("SELECT workspace_id AS workspace, MIN(dispatched_at) AS oldest FROM outbox WHERE dispatched_at < ? GROUP BY workspace_id")
      .all(before) as { workspace: string; oldest: number }[],
    purge: (before, workspace) => void sql("DELETE FROM outbox WHERE workspace_id = ? AND dispatched_at IS NOT NULL AND dispatched_at < ?").run(workspace, before),
    list: ({ workspace, type, before, since, until, actorId, limit, reader }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (type) { where.push("type = ?"); values.push(type); }
      if (since !== undefined) { where.push("created_at >= ?"); values.push(since); }
      if (until !== undefined) { where.push("created_at < ?"); values.push(until); }
      if (actorId !== undefined) { where.push("json_extract(envelope,'$.actorid') = ?"); values.push(actorId); }
      if (reader) {
        where.push("(json_extract(envelope,'$.audience') IS NOT 'actor' OR (json_extract(envelope,'$.actorkind') = 'person' AND json_extract(envelope,'$.actorid') = ?))");
        values.push(reader.kind === "person" ? reader.id : null);
      }
      if (before !== undefined) { where.push("seq < COALESCE((SELECT seq FROM outbox WHERE id = ?), 0)"); values.push(before); }
      return (sql(`SELECT envelope FROM outbox WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...values, limit) as { envelope: string }[]).map(envelopeOf);
    },
    following: ({ workspace, after, since, limit }) => {
      const from = after === undefined ? "" : "AND seq > COALESCE((SELECT seq FROM outbox WHERE id = ?), 0)";
      return (sql(`SELECT envelope FROM outbox WHERE workspace_id = ? AND created_at >= ? ${from} ORDER BY seq LIMIT ?`)
        .all(...[workspace, since, ...(after === undefined ? [] : [after]), limit]) as { envelope: string }[]).map(envelopeOf);
    },
  }, { joins: true });
}

export function sqliteAudit(database: SqliteDatabase): AuditRepository {
  const insert = `INSERT INTO audit_log (${auditColumns}) VALUES (${Array(auditColumnCount).fill("?").join(", ")})`;
  const add = database.prepare(insert);
  const addOnce = database.prepare(`${insert} ON CONFLICT(id) DO NOTHING`);
  const familyJsonKey: Record<AuditFamily, string> = {
    email: "mail", groups: "groupChange", search: "search", profile: "profileChange", rules: "ruleExecution", takeout: "takeout",
  };
  const likeEscape = (text: string) => `%${text.trim().toLowerCase().replaceAll(/[\\%_]/g, "\\$&")}%`;
  return repositoryOf<AuditRepository>(database, {
    add: (record, options) => void (options?.ifAbsent ? addOnce : add).run(...auditValues(record)),
    list: ({ workspace, actor, capability, outcome, kind, resource, from, to, task, operation, grant, agent, actedBy, query, family, sender, recipient, messageId, deliveryStatus, ruleId, exportStage, exportScope, searchScope, changeKind, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (actor) { where.push("actor_id = ?"); values.push(actor); }
      if (capability) { where.push("capability = ?"); values.push(capability); }
      if (outcome) { where.push("outcome = ?"); values.push(outcome); }
      // A prefix compared as text, so that `%` and `_` in it are themselves and not patterns.
      if (kind) { where.push("substr(capability, 1, length(?)) = ?"); values.push(kind, kind); }
      if (resource) { where.push("resource_id = ?"); values.push(resource); }
      if (from !== undefined) { where.push("at >= ?"); values.push(from); }
      if (to !== undefined) { where.push("at < ?"); values.push(to); }
      if (task) { where.push("activity_task = ?"); values.push(task); }
      if (operation) { where.push("operation_id = ?"); values.push(operation); }
      if (grant) { where.push("grant_id = ?"); values.push(grant); }
      if (agent === true) where.push("agent_id IS NOT NULL");
      else if (agent) { where.push("agent_id = ?"); values.push(agent); }
      if (actedBy === "agent") {
        where.push("((operation IS NOT NULL AND (json_extract(operation, '$._attribution.actedBy') = 'agent' OR json_extract(operation, '$.actedBy') = 'agent')) OR ((operation IS NULL OR COALESCE(json_extract(operation, '$._attribution.actedBy'), json_extract(operation, '$.actedBy')) IS NULL) AND agent_id IS NOT NULL))");
      } else if (actedBy === "person") {
        where.push("(json_extract(actor, '$.kind') = 'person' AND ((operation IS NOT NULL AND (json_extract(operation, '$._attribution.actedBy') = 'person' OR json_extract(operation, '$.actedBy') = 'person')) OR ((operation IS NULL OR COALESCE(json_extract(operation, '$._attribution.actedBy'), json_extract(operation, '$.actedBy')) IS NULL) AND agent_id IS NULL)))");
      }
      if (family) {
        const prefixes = auditFamilyPrefixes[family];
        const parts = prefixes.map(() => "substr(capability, 1, length(?)) = ?");
        for (const prefix of prefixes) values.push(prefix, prefix);
        const jsonKey = familyJsonKey[family];
        if (jsonKey) parts.push(`(operation IS NOT NULL AND json_extract(operation, '$.${jsonKey}') IS NOT NULL)`);
        where.push(`(${parts.join(" OR ")})`);
      }
      if (sender?.trim()) {
        where.push("(operation IS NOT NULL AND LOWER(COALESCE(json_extract(operation, '$.mail.sender'), '')) LIKE ? ESCAPE '\\')");
        values.push(likeEscape(sender));
      }
      if (recipient?.trim()) {
        const needle = likeEscape(recipient);
        where.push("(operation IS NOT NULL AND ((json_type(operation, '$.mail.recipients') = 'array' AND EXISTS (SELECT 1 FROM json_each(operation, '$.mail.recipients') WHERE LOWER(value) LIKE ? ESCAPE '\\')) OR (json_type(operation, '$.recipients') = 'array' AND EXISTS (SELECT 1 FROM json_each(operation, '$.recipients') WHERE LOWER(value) LIKE ? ESCAPE '\\'))))");
        values.push(needle, needle);
      }
      if (messageId?.trim()) {
        where.push("(operation IS NOT NULL AND LOWER(COALESCE(json_extract(operation, '$.mail.messageId'), '')) LIKE ? ESCAPE '\\')");
        values.push(likeEscape(messageId));
      }
      if (deliveryStatus?.trim()) {
        where.push("(operation IS NOT NULL AND LOWER(COALESCE(json_extract(operation, '$.mail.deliveryStatus'), '')) = ?)");
        values.push(deliveryStatus.trim().toLowerCase());
      }
      if (ruleId?.trim()) {
        const needle = ruleId.trim();
        where.push("(operation IS NOT NULL AND (json_extract(operation, '$.ruleExecution.ruleId') = ? OR json_extract(operation, '$.mail.ruleId') = ? OR json_extract(operation, '$.retention.ruleId') = ?))");
        values.push(needle, needle, needle);
      }
      if (exportStage?.trim()) {
        where.push("(operation IS NOT NULL AND LOWER(COALESCE(json_extract(operation, '$.takeout.stage'), '')) = ?)");
        values.push(exportStage.trim().toLowerCase());
      }
      if (exportScope?.trim()) {
        where.push("(operation IS NOT NULL AND LOWER(COALESCE(json_extract(operation, '$.takeout.scope'), '')) = ?)");
        values.push(exportScope.trim().toLowerCase());
      }
      if (searchScope?.trim()) {
        where.push("(operation IS NOT NULL AND json_type(operation, '$.search.scope') = 'array' AND EXISTS (SELECT 1 FROM json_each(operation, '$.search.scope') WHERE LOWER(value) = ?))");
        values.push(searchScope.trim().toLowerCase());
      }
      if (changeKind?.trim()) {
        const needle = changeKind.trim().toLowerCase();
        where.push("(operation IS NOT NULL AND (LOWER(COALESCE(json_extract(operation, '$.groupChange.action'), '')) = ? OR LOWER(COALESCE(json_extract(operation, '$.profileChange.changeKind'), '')) = ?))");
        values.push(needle, needle);
      }
      const trimmed = query?.trim();
      if (trimmed) {
        const escaped = `%${trimmed.toLowerCase().replaceAll(/[\\%_]/g, "\\$&")}%`;
        where.push("(LOWER(capability) LIKE ? ESCAPE '\\' OR LOWER(actor_id) LIKE ? ESCAPE '\\' OR LOWER(actor) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(resource_id, '')) LIKE ? ESCAPE '\\' OR LOWER(outcome) LIKE ? ESCAPE '\\' OR LOWER(channel) LIKE ? ESCAPE '\\' OR LOWER(request_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(operation, '')) LIKE ? ESCAPE '\\')");
        values.push(escaped, escaped, escaped, escaped, escaped, escaped, escaped, escaped);
      }
      if (before !== undefined) { where.push("seq < COALESCE((SELECT seq FROM audit_log WHERE id = ?), 0)"); values.push(before); }
      return (database.prepare(`SELECT * FROM audit_log WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...values, limit) as AuditRow[]).map(auditRow);
    },
  }, { joins: true });
}

export function sqliteIdempotency(database: SqliteDatabase): IdempotencyRepository {
  const sql = (text: string) => database.prepare(text);
  const active = sql("SELECT 1 FROM idempotency_keys WHERE workspace_id = ? AND actor_id = ? AND key = ? AND expires_at > ?");
  const get = sql("SELECT * FROM idempotency_keys WHERE workspace_id = ? AND actor_id = ? AND key = ?");
  // A key is taken by one statement, so two processes asking at once cannot both have it.
  const put = sql(`INSERT INTO idempotency_keys (workspace_id, actor_id, key, capability, fingerprint, state, output, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, ?) ON CONFLICT DO NOTHING`);
  const renew = sql(`UPDATE idempotency_keys SET capability = ?, fingerprint = ?, state = 'pending', output = NULL, created_at = ?, expires_at = ?
    WHERE workspace_id = ? AND actor_id = ? AND key = ? AND expires_at <= ?`);
  const complete = sql("UPDATE idempotency_keys SET state = 'done', output = ? WHERE workspace_id = ? AND actor_id = ? AND key = ?");
  const release = sql("DELETE FROM idempotency_keys WHERE workspace_id = ? AND actor_id = ? AND key = ?");
  const sweep = sql("DELETE FROM idempotency_keys WHERE expires_at <= ?");
  return repositoryOf<IdempotencyRepository>(database, {
    putResult(row) {
      const values = sql("SELECT count(*) AS count, coalesce(sum(CAST(fingerprint AS integer)), 0) AS bytes FROM idempotency_keys WHERE workspace_id = ? AND capability = ? AND expires_at > ?")
        .get(row.workspace, temporaryResultKind, row.createdAt) as { count: number; bytes: number };
      const size = Buffer.byteLength(row.data);
      if (values.count >= resultQuota.count || values.bytes + size > resultQuota.bytes) return false;
      sql("INSERT INTO idempotency_keys (workspace_id, actor_id, key, capability, fingerprint, state, output, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'done', ?, ?, ?)")
        .run(row.workspace, row.actor, row.key, temporaryResultKind, String(size), row.data, row.createdAt, row.expiresAt);
      return true;
    },
    readResult(workspace, actor, key, now) {
      const row = sql("SELECT output FROM idempotency_keys WHERE workspace_id = ? AND actor_id = ? AND key = ? AND capability = ? AND expires_at > ?")
        .get(workspace, actor, key, temporaryResultKind, now) as { output: string } | undefined;
      return row?.output;
    },
    get(workspace, actor, key, now) {
      const there = get.get(workspace, actor, key) as IdempotencyRow | undefined;
      return there && Number(there.expires_at) > now ? idempotencyRow(there) : undefined;
    },
    active: (workspace, actor, key, now) => Boolean(active.get(workspace, actor, key, now)),
    claim: (entry) => {
      if (put.run(entry.workspace, entry.actor, entry.key, entry.capability, entry.fingerprint, entry.createdAt, entry.expiresAt).changes) return undefined;
      // An expired key is taken again.
      if (renew.run(entry.capability, entry.fingerprint, entry.createdAt, entry.expiresAt, entry.workspace, entry.actor, entry.key, entry.createdAt).changes) return undefined;
      const there = get.get(entry.workspace, entry.actor, entry.key) as IdempotencyRow | undefined;
      return there && idempotencyRow(there);
    },
    complete: (workspace, actor, key, output) => void complete.run(json(output) ?? "null", workspace, actor, key),
    release: (workspace, actor, key) => void release.run(workspace, actor, key),
    sweep: (now) => void sweep.run(now),
  }, { joins: true });
}

export function sqliteRequests(database: SqliteDatabase): RequestRepository {
  const sql = (text: string) => database.prepare(text);
  const add = sql(`INSERT INTO requests (${requestColumns}, review_input) VALUES (${requestColumns.split(",").map(() => "?").join(", ")}, ?) ON CONFLICT DO NOTHING`);
  const get = sql(`SELECT ${requestColumns} FROM requests WHERE id = ?`);
  const preview = sql("SELECT review_input FROM requests WHERE id = ?");
  const waiting = sql(`SELECT ${requestColumns} FROM requests WHERE workspace_id = ? AND key = ? AND state = 'waiting'`);
  const latest = sql(`SELECT ${requestColumns} FROM requests WHERE workspace_id = ? AND key = ? ORDER BY created_at DESC, id DESC LIMIT 1`);
  const end = sql("UPDATE requests SET state = ?, decided_at = ?, decided_by = ?, reason = ?, deciders = '' WHERE id = ? AND state = 'waiting'");
  const recordApproval = sql("UPDATE requests SET approvals_json = ? WHERE id = ? AND state = 'waiting' AND approvals_json = ?");
  const advance = sql("UPDATE requests SET stage = ?, expires_at = ?, deciders = ? WHERE id = ? AND state = 'waiting' AND stage = ?");
  const use = sql("UPDATE requests SET used_at = ? WHERE id = ? AND state = 'approved' AND used_at IS NULL");
  const expired = sql(`SELECT ${requestColumns} FROM requests WHERE state = 'waiting' AND expires_at <= ? ORDER BY expires_at, id LIMIT ?`);
  const decidedSince = sql(`SELECT ${requestColumns} FROM requests WHERE task_id IS NOT NULL AND decided_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?`);
  const one = (row: unknown) => row ? requestRow(row as RequestRow) : undefined;
  return repositoryOf<RequestRepository>(database, {
    add: (request: RequestRecord, reviewInput) => add.run(...requestValues(request), json(reviewInput)).changes ? one(get.get(request.id))! : one(waiting.get(request.workspace, request.key))!,
    get: (id) => one(get.get(id)),
    reviewInput(id) {
      const row = preview.get(id) as { review_input: string | null } | undefined;
      return row?.review_input ? JSON.parse(row.review_input) : undefined;
    },
    latest: (workspace, key) => one(latest.get(workspace, key)),
    list: ({ workspace, ids, asker, deciders, decidedBy, states, before, limit }) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (ids) {
        if (!ids.length) return [];
        where.push(`id IN (${ids.map(() => "?").join(", ")})`); values.push(...ids);
      }
      if (asker) { where.push("asker_id = ?"); values.push(asker); }
      if (decidedBy) { where.push("state IN ('approved', 'declined') AND json_extract(decided_by, '$.id') = ?"); values.push(decidedBy); }
      if (before) { where.push("(created_at, id) < (?, ?)"); values.push(before.createdAt, before.id); }
      if (deciders) {
        if (!deciders.length) return [];
        where.push(`state = 'waiting' AND (${deciders.map(() => "instr(deciders, ?) > 0").join(" OR ")})`);
        values.push(...deciders.map(deciderNeedle));
      }
      if (states?.length) { where.push(`state IN (${states.map(() => "?").join(", ")})`); values.push(...states); }
      return (sql(`SELECT ${requestColumns} FROM requests WHERE ${where.join(" AND ")} ORDER BY ${decidedBy ? "decided_at" : "created_at"} DESC, id DESC LIMIT ?`).all(...values, limit) as RequestRow[]).map(requestRow);
    },
    end: (id, change) => end.run(change.state, change.at, json(change.by), change.reason ?? null, id).changes ? one(get.get(id)) : undefined,
    recordApproval: (id, vote) => {
      const row = get.get(id) as RequestRow | undefined;
      if (!row || row.state !== "waiting") return undefined;
      const existing = row.approvals_json ? JSON.parse(row.approvals_json) as RequestApprovalVote[] : [];
      if (existing.some((entry) => entry.id === vote.id)) return undefined;
      const next = JSON.stringify([...existing, vote]);
      return recordApproval.run(next, id, row.approvals_json).changes ? one(get.get(id)) : undefined;
    },
    advance: (id, from, expiresAt) => {
      const request = one(get.get(id));
      if (!request || from + 1 >= request.route.length) return false;
      return advance.run(from + 1, expiresAt, decidersText(request.route[from + 1]), id, from).changes > 0;
    },
    use: (id, at) => use.run(at, id).changes > 0,
    expired: (now, limit) => (expired.all(now, limit) as RequestRow[]).map(requestRow),
    decidedSince: (since, limit) => (decidedSince.all(since, limit) as RequestRow[]).map(requestRow),
    purge: (before) => void sql("DELETE FROM requests WHERE decided_at IS NOT NULL AND decided_at < ?").run(before),
  }, { joins: true });
}
