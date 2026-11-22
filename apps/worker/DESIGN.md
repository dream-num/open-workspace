# Worker process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

The worker is not a package of its own: it is `platform/server-core/src/worker.ts`, started by `apps/api` unless `WORKSPACE_WORKER=off`, and alone with `WORKSPACE_WORKER=only` ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). It hands the outbox to subscribers as tasks and runs the tasks of every queue, with the limits each queue declares.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Built (platform/server-core/src/worker.ts): reads tasks and events from the database, so no queue service is needed in the light tier.
startWorker({ tasks, events, idempotency, purge, intervalMs });
```

## How it works

- A task has a timeout, can be cancelled, and checks permission again when it resumes.
- Delivering to an outside address is a task of the queue `events.outside` (X1): its own queue, so that a receiver that is slow or away holds up none of the workspace's own subscribers. Its attempts are spread over about a day and a half, or follow `Retry-After`; the queue has no circuit breaker, since one receiver that is away says nothing about the others.

## Open

- When the database as a queue stops being enough
