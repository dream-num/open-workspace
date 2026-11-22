# 0048 The description and the TypeScript client are published with each release, not committed

Date: 2026-11-22. Status: proposed, by X3.

## Context

Programs are written from the OpenAPI description of the HTTP API, and a TypeScript client generated from it is to be
published (AGF-007, [decision 0028](0028-every-app-for-programs-and-agents.md)); each release publishes its
description and event definitions as artifacts ([design/clients.md](../design/clients.md)). The description is made
from the capabilities the server's modules register when they start, and several packages add capabilities at once.
What was open:

- whether the description is a file in the repository, written by a script and checked for staleness by `pnpm check`,
  or made by the server and attached to each release;
- whether the generated client is committed, or generated when the package is built;
- how the client is generated: with a generator from the ecosystem (openapi-typescript, the OpenAPI Generator) or one
  of the workspace's own.

## Decision

1. **Served and attached, not committed.** Every server serves its own description at `/workspace-api/openapi.json`,
   for the modules it has; `scripts/describe.mjs` writes the description of a server with every module, and the event
   definitions, and the release workflow attaches both to the release. A committed file would go stale with every
   capability any package adds, and a staleness check would fail the main line each time two packages meet.
2. **Generated when the package is built.** `protocols/http-client/build.ts` generates the typed module from the
   release's description and compiles it with the client; the workflow packs it and attaches the tarball. A program
   that talks to a server with other modules generates its own module with `open-workspace-client`.
3. **A generator of the workspace's own**, a few hundred lines: it knows the description's `x-open-workspace` (which
   capability is a command, which runs as a task), so the client sends a command with a key and follows tasks without
   reading anything else; it adds no dependency to the repository or to the published package.

## Consequences

- The description and the client are as complete as the server's catalog: what `pnpm check` holds of a capability
  (schemas, description, effect) is what they carry.
- Nothing is published to a registry by the workflow: publishing the package is the owner's step, with its license
  and scope named first (protocols/http-client/DESIGN.md, Open).
- A server's own description and the release's differ only by the modules each has.
