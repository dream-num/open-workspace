# HTTP adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/protocol-http`: `src/http.ts` turns definitions into Fastify routes, serves the catalog and maps the error set to statuses. The OpenAPI 3.0.3 document is built by `@fastify/swagger` from the routes' schemas. `src/openapi.ts` adds documentation at generation time so the pipeline and HTTP response encoding stay the same.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
function registerRoutes(app: FastifyInstance, registry: CapabilityRegistry, pipeline: Pipeline): void;
// POST /workspace-api/capabilities/<id> for every capability: a query takes its input in the body too, because inputs can be nested.
```

## How it works

- The pipeline validates capability inputs. The catalog route accepts an optional `availability` query with 1 to 50 comma-separated capability IDs. The registry looks up only those IDs before checking visibility and availability. The response contains only `id` and `availability` for visible entries.
- The full catalog includes schemas and uses gzip when the caller accepts it. Both forms are specific to the caller and carry `Cache-Control: no-store`.
- Inline capabilities describe their declared output as JSON. The page-render capability sends the PNG as bytes. Task capabilities return a task to follow, with the callback subscription if one was requested.
- Documented error statuses use the same mapping as the routes. Workspace refusals carry `code` and `message`. Fastify also reports malformed requests, oversized bodies and unsupported media types before calling the capability.
- The operation ID is the capability ID. The operation keeps the capability's catalog description and carries its required scopes in `x-workspace-scopes`. Send `{}` for a capability with no arguments. Commands document `Idempotency-Key` for safe retries.
- Modules declare examples next to their schemas. For a schema without an example, the adapter publishes a schema-checked example labeled `Illustrative JSON shape` when it can construct one. Use IDs, settings and content from the caller's workspace when making a request.
- Pagination examples show how to carry forward each operation's cursor. Event replay's cursor can advance even when no event in that page is visible. For bare lists, the next request takes a value from the last item, using the cursor field the operation defines.
- Uploads and downloads of bytes stay routes of their own with the same pipeline in front.

The CLI can narrow the catalog with `ids` or a dotted `prefix`. The CLI agent adapter posts an empty object to `/workspace-api/capabilities` for the compact interface or sends `tool` and `arguments` there. The server authenticates each request and checks the target's CLI and HTTP channels. Native calls still use the operation's own POST route and return whole answers.

## Open

- Whether old route addresses are kept for good or for one release
