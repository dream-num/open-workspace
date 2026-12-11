# Worker process

Long work off the API: delivery of events, import and export, covers, model calls.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, W14, T5, N5, X1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-05, EVT-01, AGF-004, AGF-005 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | Where the worker runs, Drive's hourly pass over unused parts of files runs too (OD2, [design](DESIGN.md#unused-parts-of-files-od2)); the owner dropped that removal on 2026-12-11, and the pass removes nothing, since no file's content declares its parts. The worker is a role of the server's one entry, `apps/api` ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)): `WORKSPACE_WORKER=embedded`, the default, runs it beside the API; a deployment that wants it apart starts more processes with `WORKSPACE_WORKER=only` (no HTTP) and the API's with `off`. They share the queues by leases in the database. It delivers events, to the workspace's own subscribers on the queue `events` and to outside subscriptions and callbacks on `events.outside` as signed webhooks (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)), and runs flows and capabilities that answer with a task; Office import and export run on `exchange`. Tools that open a headless Univer run on `office-headless`, with one attempt at a time per worker, a two-minute timeout per attempt and up to three attempts. Existing document calls return their usual result. `office.tool.submit` immediately returns the task ID. The caller can see queue position, attempts and waiting reasons with `workspace.task.get`, stop a waiting task with `workspace.task.cancel` and retrieve its document result with `office.tool.result` while their original app grant and file access still apply. A standalone worker stays alive between jobs and reclaims an expired lease. The optional cover service renders file covers on demand and through the `covers` task queue (`office.cover.render`, driven by the durable `office.covers` outbox subscription with cross-node debouncing via `idempotencyKey` and `runAfter`); workers also run an hourly stale-revision cover sweep. The same service draws an image file's small picture again after a program changed the file, on the queue `pictures` (`media.image.thumbnail`), and answers `media.image.create` and `media.image.export`, which run as capabilities' tasks ([decision 0100](../../docs/decisions/0100-pictures-drawn-by-the-covers-service.md)). N5: `openworkspace start --roles worker` (`WORKSPACE_ROLES=worker`) runs it alone, on any machine that joined for `worker`; asked to stop, it takes nothing new, lets its tasks finish within `WORKSPACE_DRAIN_SECONDS` and gives back the leases of the rest at once, so another worker starts them without waiting for the lease to run out; one killed has its tasks taken once its leases lapse, and each is done once (CL-10). Its hourly clean-up also expires chat deliveries according to each organization's retention setting. BR6: a process that runs the worker also keeps the connections platforms deliver over (BRG-061, `KEPT_CONNECTIONS`): one process holds each by a lease, a clean stop closes them and gives the leases back before the tasks drain, and another process takes them over at once, or once the lease lapses after one was killed (BAT-11). |

## Owns

- Queues, limits, timeouts, cancelling

## Offers to others

- Tasks with a visible state

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BR6 | Keep the connections platforms deliver over, one holder each, taken over when it stops (BRG-061) | done: BAT-11 on PostgreSQL in `apps/api/src/chat-platform-discord.test.ts` |
| AP8.2 | Expire chat platform deliveries | implemented |
| OD2, step 1 | Remove the parts of files that no content has used for the organization's period of grace, once an hour where the worker runs | dropped by the owner on 2026-12-11 after it was built: parts are removed only with their file. The pass in `modules/drive/server/unused-parts.ts` reached main afterwards and removes nothing, since no editor declares its parts; whether it stays is the owner's to settle |
| W7 | Delivers events from the outbox | done, in `platform/server-core/src/worker.ts` |
| W14 | Runs the tasks of every queue | done |
| X1 | Delivers events to outside subscriptions and callbacks, signed, on the queue `events.outside` | done, in `platform/server-core/src/subscriptions/` |
| T5 | Office conversions and headless document tasks with lease recovery | done on SQLite and PostgreSQL ([acceptance](../../modules/office/T5-acceptance.md)) |
| N5 | A process of its own from the one package, by role; a clean stop that gives back what it holds | in progress on `wp/n5-roles-as-processes` |
| Later | Model calls and site builds | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A long task checks permission again when it resumes
