# TypeScript client

The HTTP API from TypeScript, generated from the server's OpenAPI description: every capability typed, a command sent
again with its idempotency key, and refusals an agent can act on.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | X3, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AGF-007, AGF-019, CAP-05 ([every app for programs and agents](../../docs/requirements-agent-friendly.md)) |
| Read first | [decision 0047](../../docs/decisions/0047-description-and-client-published-per-release.md), [the HTTP adapter](../http/README.md) |
| Depends on | Nothing at run time: it is published alone. The description it is generated from is [protocols/http](../http/README.md)'s |
| Today | `@open-workspace/client`: `src/client.ts` (the client: `call`, `wait`, a key per command kept across its attempts, retries after no answer or a refusal marked retryable with backoff or `Retry-After`, `WorkspaceApiError` with `code`, `detail`, `hint`, `retryable`, `retryAfter`, `status` and the key), `src/generate.ts` (a typed module from a description: an input and output type per capability, the map by id, the table of commands and tasks, the capabilities as nested functions), `src/bin.ts` (`open-workspace-client <description> --out <file>`), `build.ts` (the package for the registry, typed for the release's description). Not published yet: the release workflow packs it and attaches it to the release. |

## Owns

- The client of the HTTP API, and how it sends a command again
- The generator of typed clients from an OpenAPI description

## Offers to others

- `@open-workspace/client`: `createWorkspaceClient`, typed for the release; `@open-workspace/client/runtime` and `@open-workspace/client/generate` for a client of another server

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| X3 | The client, the generator, the package built per release and attached to it; AGT-09 against the server (`apps/api/src/client.test.ts`) | done |
| Later | Published on the public registry with each release, once the owner names the package's license and scope | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No dependency, not even on the workspace's own packages: what is published must install alone
- Nothing a server answers is guessed: a type the description cannot say is `unknown`
- A command is never sent twice without its key
