# Worker process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

The worker is not a package of its own: it is `platform/server-core/src/worker.ts`, started by `apps/api` when the process's roles name `worker`, alone with `--roles worker` (N5) or the older `WORKSPACE_WORKER=only` ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). It hands the outbox to subscribers as tasks and runs the tasks of every queue, with the limits each queue declares.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Built (platform/server-core/src/worker.ts): reads tasks and events from the database, so no queue service is needed in the light tier.
startWorker({ tasks, events, idempotency, purge, intervalMs });
```

## How it works

- A task has a timeout, can be cancelled, and checks permission again when it resumes.
- Delivering to an outside address is a task of the queue `events.outside` (X1): its own queue, so that a receiver that is slow or away holds up none of the workspace's own subscribers. Its attempts are spread over about a day and a half, or follow `Retry-After`; the queue has no circuit breaker, since one receiver that is away says nothing about the others.

- A clean stop (N5): `Worker.drain` stops handing on events and taking tasks, waits for those in hand up to `WORKSPACE_DRAIN_SECONDS`, then gives back the leases of the rest (`releaseHeld` with its own lease owner) and stops them as if their leases were lost.

## Chat platform installations (AP8.2)

The existing hourly purge asks identity which organizations have stored deliveries and applies each organization's current retention period to its received timestamps.

## Unused parts of files (OD2)

Dropped by the owner on 2026-12-11 ([on #1287](https://github.com/dream-num/open-workspace/issues/1287#issuecomment-7602535788)): parts are removed only with their file. The pass below reached main afterwards; it judges only a file whose content declared its parts, and no editor declares, so it removes nothing. Whether it stays is the owner's to settle.

A process that runs the worker (`WORKSPACE_WORKER` not `off`) also runs Drive's hourly pass over the parts of files that no content uses any more ([Drive's design](../../modules/drive/DESIGN.md#unused-parts-od2)): in each organization, the parts marked longer ago than its `files.unusedPartDays` are removed, file by file, each in a transaction of its own that asks the rule again. It is a timer in the module, as the other periodic work of modules is, not a task of a queue: it runs as the workspace itself, for nobody, and its pace is the setting's, read at each pass. Several workers may pass at once; what one removed the other finds gone.

## Kept connections (BR6)

A process that runs the worker starts `KEPT_CONNECTIONS` with it ([server-core](../../platform/server-core/DESIGN.md#connections-the-workers-keep-br6)): one connection per active installation of a platform that delivers over a connection the receiver opens, Discord's Gateway first, held by the one process that holds its lease. A clean stop, or the machine starting to drain, closes them first, so that the session stays resumable and the lease is given back, then drains the tasks. A process killed stops renewing; another takes the connection over once the lease lapses, 30 seconds at most, and resumes from the last delivery taken.

## Open

- When the database as a queue stops being enough

## Office work (T5)

- Killing a standalone worker after it takes an export leaves the same task available to a replacement after its lease expires. The resulting workbook can be downloaded normally.
- Stopping a worker after a document change is committed and before the workspace marks its task complete gives the replacement the original answer. A lost SDK acknowledgement reuses the original mutation batch and session id. The document advances one revision.
- The caller sees the headless task and its outcome in Admin reporting. Its private checkpoint stays in the database across retries, upgrades and database moves. Only the current lease holder may save it.
