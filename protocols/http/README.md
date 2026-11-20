# HTTP adapter

Capabilities as routes, described by OpenAPI.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, STD-02 |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline) |
| Depends on | `platform/server-core` |
| Today | Routes are written in each module with Fastify schemas; `GET /workspace-api/openapi.json` describes them. |

## Owns

- Turning a capability definition into a route
- The OpenAPI document

## Offers to others

- The HTTP API

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Routes come from capability definitions; the existing routes are converted without changing what they answer | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An adapter carries no business rule
- High-frequency editing does not go through here
