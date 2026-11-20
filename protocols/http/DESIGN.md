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
- Uploads and downloads of bytes stay routes of their own with the same pipeline in front.

## Open

- Whether old route addresses are kept for good or for one release
