# Worker process

Long work off the API: delivery of events, import and export, covers, model calls.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, W14, N5, X1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-05, EVT-01, AGF-004, AGF-005 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | The worker is a role of the server's one entry, `apps/api` ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)): `WORKSPACE_WORKER=embedded`, the default, runs it beside the API; a deployment that wants it apart starts more processes with `WORKSPACE_WORKER=only` (no HTTP) and the API's with `off`. They share the queues by leases in the database. It delivers events, to the workspace's own subscribers on the queue `events` and to outside subscriptions and callbacks on `events.outside` as signed webhooks (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)), and runs flows and capabilities that answer with a task; conversion, covers and model calls still run inside the request that asked for them. |

## Owns

- Queues, limits, timeouts, cancelling

## Offers to others

- Tasks with a visible state

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | Delivers events from the outbox | done, in `platform/server-core/src/worker.ts` |
| W14 | Runs the tasks of every queue | done |
| X1 | Delivers events to outside subscriptions and callbacks, signed, on the queue `events.outside` | in progress on `wp/x1-subscriptions`, in `platform/server-core/src/subscriptions/` |
| Later | Import and export, covers, model calls, site builds | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A long task checks permission again when it resumes
