# HTTP adapter

Capabilities as routes, described by OpenAPI.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, X3, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, STD-02, AGF-002, AGF-007, AGT-09 |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline) |
| Depends on | `platform/server-core` |
| Today | When Identity provides task credentials, capability POSTs carry the verified task into admission (AGP-071). `protocols/http/src/http.ts`: every capability served over HTTP at `/workspace-api/capabilities/<id>`, the catalog at `/workspace-api/capabilities`, both in the OpenAPI 3.0.3 document at `GET /workspace-api/openapi.json`. The document includes response schemas, errors, command retry headers and examples of following a page. The page's routes are still written in each module. |

## Owns

- Turning a capability definition into a route
- The OpenAPI document

## Offers to others

- The HTTP API

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Routes come from capability definitions | done |
| W5 | The page's routes go through the pipeline, keeping their addresses | planned |
| X3 | Describe capabilities for the [generated client](../../packages/client/README.md), with responses, errors, examples and pagination | in progress. CI packs the client and document and passes AGT-09 on SQLite and PostgreSQL; public release is pending. |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An adapter carries no business rule
- High-frequency editing does not go through here
