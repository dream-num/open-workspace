# API process

The process that serves the HTTP API and the MCP endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W3, K2, N2, N5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-01, MOD-06 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | `apps/api/src/modules.ts` lists the installed modules, written by `pnpm modules` from each module's package.json; `apps/api/src/server.ts` checks their manifests, binds what no module provides, and answers health and readiness; `apps/api/src/live.ts` serves the live channel at `/workspace-api/live` (K2); the server's version comes from the repository's package.json and goes into the OpenAPI description, completed by the HTTP adapter (X3), into MCP and into the skills it loads with the host's capabilities `workspace.skill.*`, `workspace.result.continue` and `workspace.eventtype.list` (X7, X5); `apps/api/src/main.ts` starts it and listens. With `WORKSPACE_WEB_ROOT` it hands out the built page too, as the container image (`Dockerfile`) does. The one process also does what the other processes will do. |

## Owns

- Which modules are installed (`installed`) and which a deployment loads (`WORKSPACE_MODULES`); start-up and shutdown

## Offers to others

- The server

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes an entry point | done |
| W3 | Composition by manifests; the smallest host starts without Office and Drive (AT-25) | done |
| K2 | The live channel's endpoint: the upgrade on the shared HTTP server, who is calling from the session or a bearer token, refusals after the upgrade, a page of another site refused, pings, rechecks, the test hook | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The only place that names every server module
- Stateless
