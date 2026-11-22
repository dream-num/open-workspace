# HTTP adapter

Capabilities as routes, described by OpenAPI.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, X3 (the published description, with every capability's refusals and examples), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, STD-02, AGF-002, AGF-007, AGF-019 |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline) |
| Depends on | `platform/server-core` |
| Today | `protocols/http/src/http.ts`: every capability served over HTTP at `/workspace-api/capabilities/<id>`, the catalog at `/workspace-api/capabilities`; a refusal sent with its status, `detail`, `hint`, `retryable` and `Retry-After` when it says how long to wait. `src/describe.ts` completes the description at `GET /workspace-api/openapi.json`: each capability's operation named by its id, with `x-open-workspace` (kind, effect, idempotency, how it runs, scopes), the `Idempotency-Key` of a command, its output, every refusal it can answer with by status with an example, and examples of its input and output, made from its schema when it declares none (X3). `scripts/describe.mjs` writes it with the events for each release, and the TypeScript client is generated from it ([protocols/http-client](../http-client/README.md)). The page's routes are still written in each module. |

## Owns

- Turning a capability definition into a route
- The OpenAPI document, and the release's copy of it

## Offers to others

- The HTTP API

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Routes come from capability definitions | done |
| X3 | The description programs are written from: operations by capability, refusals and examples, published with each release ([decision 0047](../../docs/decisions/0047-description-and-client-published-per-release.md)) | done |
| W5 | The page's routes go through the pipeline, keeping their addresses | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An adapter carries no business rule
- High-frequency editing does not go through here
