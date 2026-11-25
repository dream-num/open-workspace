# API process

The process that serves the HTTP API and the MCP endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W3, K2, N2, N5, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-01, MOD-06 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| Today | `apps/api/src/modules.ts` lists the installed modules, written by `pnpm modules` from each module's package.json; `apps/api/src/server.ts` checks their manifests, binds what no module provides, and answers health and readiness; `apps/api/src/live.ts` serves the live channel at `/workspace-api/live` (K2); `apps/api/src/main.ts` starts it and listens. With `WORKSPACE_WEB_ROOT` it hands out the built page too, as the container image (`Dockerfile`) does. The one process also does what the other processes will do. N2: `apps/api/src/cluster.ts` serves the way in machines join by and hands the roles that share the stores their settings; on a machine whose node file makes it a member, the server keeps its row in the roster with a heartbeat, runs its control listener, takes task leases under its id, and stops serving once removed; `apps/api/src/cluster-cli.ts` is `open-workspace init`, `token create|list|revoke`, `join`, `leave`, `node remove` and `status`. N5: the same entry runs any mix of `api`, `collab` and `worker` in one process, or each apart (`open-workspace start --roles api,collab`, `WORKSPACE_ROLES`): a process that runs `api` or `collab` apart refuses with 421 what its role is not sent (`roles.ts`), writes where it answers into the roster with its heartbeat, and the one that runs the machine's first role runs the control listener; asked to stop, it turns not ready, is listed as draining, lets requests and tasks in hand finish within `WORKSPACE_DRAIN_SECONDS` and gives back the tasks left before it leaves the roster. `--roles gateway` on a machine that joined for it runs the gateway alone (`gateway.ts`), reading the routes through the control listeners; `open-workspace lb nginx|haproxy` prints a configuration from the roster, and with `--out FILE --watch [--reload COMMAND]` keeps it current. |

## Owns

- Which modules are installed (`installed`) and which a deployment loads (`WORKSPACE_MODULES`); start-up and shutdown

## Offers to others

- The server

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes an entry point | done |
| W3 | Composition by manifests; the smallest host starts without Office and Drive (AT-25) | done |
| N2 | The join route, the roster's heartbeat and control listener for a member, the cluster's commands; tested with several servers in one process on both databases (`src/cluster.test.ts`) | in progress on `wp/n2-cluster` |
| N5 | Roles as processes and the gateway: the roles of a process, what each refuses, its routes in the roster, the clean stop, the gateway's process, `lb nginx|haproxy`; tested with several servers on both databases (`src/roles.test.ts`) and several processes (`src/worker-roles.test.ts`) | in progress on `wp/n5-roles-as-processes` |
| K2 | The live channel's endpoint: the upgrade on the shared HTTP server, who is calling from the session or a bearer token, refusals after the upgrade, a page of another site refused, pings, rechecks, the test hook | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The only place that names every server module
- Stateless
