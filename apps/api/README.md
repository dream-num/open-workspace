# API process

The process that serves the HTTP API and the MCP endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W3, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-01, MOD-06 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | `apps/api/src/main.ts`, which also does what the other processes will do. |

## Owns

- Which modules are loaded; start-up and shutdown

## Offers to others

- The server

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes an entry point | planned |
| W3 | Composition by manifests; the smallest host starts without Office and Drive (AT-25) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The only place that names every server module
- Stateless
