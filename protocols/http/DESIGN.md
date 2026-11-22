# HTTP adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/protocol-http`: `src/http.ts` turns definitions into Fastify routes, serves the catalog and maps the error set to statuses. The OpenAPI document is built by `@fastify/swagger` from the routes' schemas.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
function registerRoutes(app: FastifyInstance, registry: CapabilityRegistry, pipeline: Pipeline): void;
// POST /workspace-api/capabilities/<id> for every capability: a query takes its input in the body too, because inputs can be nested.
```

## How it works

- A route validates nothing itself: the pipeline does.
- A refusal is `errorBody()` of the core: `code`, `message`, and `detail`, `hint`, `retryable` and `retryAfter` as the pipeline or the module gave them, `retryable` always said. Its status is the code's (`statusOf`); one that says how long to wait sends `Retry-After` in whole seconds.
- The description (`describe.ts`, X3) starts from what @fastify/swagger makes of the routes and completes each capability's POST operation from its definition: `operationId` is the capability's id; `x-open-workspace` carries its version, kind, effect, idempotency, how it runs, its reach, channels, scopes and the reasons for channels left out; a command takes the `Idempotency-Key` header; `200` is its output, or the task for one that runs as a task; the refusals it can answer with are those every call can meet (400, 401, 403, 429, 500, 503), `404` when its input names something by id, `409` for a command, and those its definition lists in `errors`, each status with an example of each code; the request and the answer carry the definition's `examples`, or an input made from the schema (its examples, defaults, constants, the first of its values, the required fields, a value its pattern takes). `components.schemas.Error` is the core's `errorSchema`. The routes' own schemas stay documentation only: nothing is validated or serialized by them.
- Each release attaches the description of a server with every module, written by `scripts/describe.mjs`, and the TypeScript client generated from it ([decision 0047](../../docs/decisions/0047-description-and-client-published-per-release.md)).
- Uploads and downloads of bytes stay routes of their own with the same pipeline in front.

## Open

- Whether old route addresses are kept for good or for one release
- An answer that is a picture is described as JSON until its capability's output says its media type (`contentMediaType`), as `office.page.render` does not yet
