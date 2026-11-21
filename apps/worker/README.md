# Worker process

Long work off the API: delivery of events, import and export, covers, model calls.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, W14, N5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-05, EVT-01 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | Nothing. Long work runs inside the request that asked for it. |

## Owns

- Queues, limits, timeouts, cancelling

## Offers to others

- Tasks with a visible state

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | Delivers events from the outbox | planned |
| Later | Import and export, covers, model calls, site builds | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A long task checks permission again when it resumes
