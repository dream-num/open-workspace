# 0021 Tasks, events and the audit log in the workspace database, run by a worker beside the API

Date: 2026-11-21. Status: accepted. [0123](0123-activity-retention.md) supersedes the fixed event retention period in point 7.

## Context

Work packages W14 (tasks and queues) and W7 (events, the outbox, audit and one automation) were taken on together, as the owner of the project asked for the complete kernel on 2026-11-21. [Decision 0016](0016-heavy-work-optional-and-queued.md) asks for durable tasks with states a person sees, queues with limits, retries and fair shares; the requirements ask for an outbox written with the change (EVT-01, AT-21), delivery at least once with consumers that deduplicate (EVT-02), loop control by causation (EVT-06, AT-34), an automation from the registry (AT-33) and an audit record of what was done. The light tier must need nothing beyond the database (NFR-06), and several machines must be able to share the work later ([decision 0017](0017-several-machines.md)).

The alternatives were a queue service (Redis-compatible, NATS, RabbitMQ) from the start, a library that brings its own tables (pg-boss, graphile-worker; PostgreSQL only), or the workspace's own tables in both databases.

## Decision

1. **The workspace's own tables, in both databases.** Tasks, the outbox, the audit log and idempotency keys are tables of the workspace database (migration 8), reached through repositories in `platform/server-core` like any other, so SQLite serves the light tier and PostgreSQL the larger ones with the same contract tests. A queue service can stand behind the same repository later, when the database stops being enough.
2. **The platform's stores join the transaction they are called in**, whichever repository began it. A module that publishes an event, or enqueues a task, inside its own `atomically` keeps both with its change or neither: that is the outbox.
3. **Several processes share the queues by leases.** A process takes a task until a time and renews the lease while it works; a task whose lease ran out is taken again, so a restart loses nothing. Interactive work goes before batch work, an organization runs no more than its share of a queue, a queue refuses new work past its length and an organization past its quota, failed attempts are tried again after a growing pause with jitter, a service that asks to be left alone (`Retry-After`) is left alone, and a queue whose service keeps failing rests for a while. A task runs as the one who asked for it, and only while they still belong to the organization.
4. **The worker is a role of the server process**, `WORKSPACE_WORKER`: `embedded`, the default, beside the API; `off`, the API alone; `only`, the worker alone, which listens for no requests. There is no second entry to keep in step with the first: the same modules start in both, with the same task kinds and subscribers.
5. **Delivering an event is a task**, one for each event and subscriber, keyed by both, so retries with backoff, the failed state, trying again from Admin and the queue's limits are those of every task. A subscriber may say before the delivery is made whether it wants an event.
6. **Idempotency keys.** A command called with a key (`Idempotency-Key` over HTTP; a flow's run uses its flow, event and step) runs once; the same key with the same input answers the first answer again for a day, with another input it is refused.
7. **The audit log records every command and every refusal** that went through the capability pipeline, with who, through what, as part of which request, chain and task, and how it ended, never what a file holds. An organization's administrators read theirs in Admin. It is kept; finished tasks are forgotten after a week and events handed on after a month.
8. **Loops.** An event carries the chain of work it belongs to. A flow runs once in a chain and at most 30 times a minute; a run that is stopped is kept with the reason.

## Consequences

- `platform/server-core` gains `tasks/`, `events/`, `audit.ts`, `idempotency.ts` and `worker.ts`, and the tokens `TASKS`, `EVENTS`, `AUDIT_LOG` and `CAPABILITIES`; the database layer gains migrations 8 and 9 and their repositories in both databases.
- `apps/worker` holds no code: its README says how a deployment runs the worker apart.
- The files and the organization publish their events; `modules/automation` runs its first flows. The page's own routes are not on the pipeline yet, so the audit log records what programs and flows do and what the page does through capabilities; W5 moves the routes.
- Conversion, covers and recordings move onto the queues with their own packages (W8 for import and export, done in [decision 0022](0022-editors-on-collaboration.md); T5, R5 to R7).
