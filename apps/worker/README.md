# Worker process

Long work off the API: delivery of events, import and export, covers, model calls.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, W14, N5, X1, T5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-05, EVT-01, AGF-004, AGF-005 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | The worker is a role of the server's one entry, `apps/api` ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)): `WORKSPACE_WORKER=embedded`, the default, runs it beside the API; a deployment that wants it apart starts more processes with `WORKSPACE_WORKER=only` (no HTTP) and the API's with `off`. They share the queues by leases in the database. It delivers events, to the workspace's own subscribers on the queue `events` and to outside subscriptions and callbacks on `events.outside` as signed webhooks (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)), and runs flows and capabilities that answer with a task. It runs the conversions of the `exchange` queue and every call of the document tools on the `documents` queue, which the request waits for (T5, [decision 0047](../../docs/decisions/0047-document-tools-wait-their-turn.md)), and model calls on their connections' queues. Covers are drawn by the optional service `services/covers`, outside the workspace's processes. |

## Owns

- Queues, limits, timeouts, cancelling

## Offers to others

- Tasks with a visible state

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | Delivers events from the outbox | done, in `platform/server-core/src/worker.ts` |
| W14 | Runs the tasks of every queue | done |
| X1 | Delivers events to outside subscriptions and callbacks, signed, on the queue `events.outside` | done, in `platform/server-core/src/subscriptions/` |
| T5 | Import and export, and the document tools, as tasks of the `exchange` and `documents` queues; covers in the optional service `services/covers` | done |
| Later | Site builds | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A long task checks permission again when it resumes
