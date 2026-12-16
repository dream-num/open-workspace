# API process

The process that serves the HTTP API and the MCP endpoint.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, W3, K2, N2, N5, N7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-01, MOD-06, NFR-04, NFR-06, NFR-08 |
| Read first | [Architecture, section 3](../../docs/architecture.md#3-system-overview) |
| Depends on | Server packages |
| RT1 qualification | Both [Live test transports](../../docs/decisions/0119-native-live-transport.md) bind to the same authorization and replay machinery. The test host alone starts the loopback gateway. |
| Today | RT1 allows a dedicated live endpoint with API fallback and passes the optional `WORKSPACE_LIVE_ROUTER` artifact to the live hub. The WebSocket contract stays unchanged. An installed single server can expose its accounts and collaboration listener over [private IPv4 HTTPS](../../docs/guides/installation.md#https-on-a-private-ipv4-address). Its listener renews its enrolled certificate and accepts manual rotations without restarting active sessions. The composition connects Identity's task bearer to HTTP and MCP and Automation's live mention record to admission when their modules provide those ports. The admission matrix runs through both protocols on SQLite and PostgreSQL. `apps/api/src/modules.ts` lists the installed modules, written by `pnpm modules` from each module's package.json; `apps/api/src/server.ts` checks their manifests, binds what no module provides, and answers health and readiness; `apps/api/src/live.ts` serves the live channel at `/workspace-api/live` (K2); `apps/api/src/main.ts` starts it and listens. With `WORKSPACE_WEB_ROOT` it hands out the built page too, as the container image (`Dockerfile`) does. The one process also does what the other processes will do. N2: `apps/api/src/cluster.ts` serves the way in machines join by and hands the roles that share the stores their settings; on a machine whose node file makes it a member, the server keeps its row in the roster with a heartbeat, runs its control listener, takes task leases under its id, and stops serving once removed; `apps/api/src/cluster-cli.ts` is `openworkspace init`, `token create|list|revoke`, `join`, `leave`, `node remove` and `status`; `apps/api/src/enable.ts` is `openworkspace cluster enable` and `workspace.cluster.enable`, which move a one-machine installation to PostgreSQL, an object store and the bus and make it the roster's first, at once with the server stopped or, asked of the running server, as `main.ts` next starts it. The cluster service is given the bus's notices, so that the roster's changes reach the removed machine, the agents and the gateway at once. N5: the same entry runs any mix of `api`, `collab` and `worker` in one process, or each apart (`openworkspace start --roles api,collab`, `WORKSPACE_ROLES`): a process that runs `api` or `collab` apart refuses with 421 what its role is not sent (`roles.ts`), writes where it answers into the roster with its heartbeat, and the one that runs the machine's first role runs the control listener; asked to stop, it turns not ready, is listed as draining, lets requests and tasks in hand finish within `WORKSPACE_DRAIN_SECONDS` and gives back the tasks left before it leaves the roster. `--roles gateway` on a machine that joined for it runs the gateway alone (`gateway.ts`), reading the routes through the control listeners; `openworkspace lb nginx|haproxy` prints a configuration from the roster, and with `--out FILE --watch [--reload COMMAND]` keeps it current. N7: every process writes its log through `logs.ts`, text or JSON lines (`WORKSPACE_LOG`, `WORKSPACE_LOG_LEVEL`) with the time, level, machine, roles and the request id of what it handles, one line per request by its route's pattern and per capability call, and nothing a person wrote, no token and no address asked for; Fastify writes through it, and with JSON so does the console. `metrics.ts` counts requests, capability calls, WebSocket connections and the tasks a process ends, reads the queues, the PostgreSQL pool, the bus and what modules count of themselves (`measures`) when Prometheus scrapes, and serves them in its text format at a listener of its own that `WORKSPACE_METRICS` turns on, with an optional bearer token. It also counts the collaboration rooms of the process (documents with an editor's WebSocket open, the editors in each) and times every change of a document the Univer Server SDK keeps (changes per second by outcome, the persistence lag), and a gateway process has a listener of its own with what it sent where, how it was answered, its retries, the processes it sends to and the age of its roster. A member says which release it runs as it starts (`Cluster.arrive`); `upgrade.ts` says whether it is a machine's turn to be upgraded and waits until it is back, which `openworkspace upgrade` (`upgradeMember`) and `openworkspace upgrade check` use; the turn is a lease of the cluster's (`holdUpgradeTurn`), held and renewed by one machine at a time, which another waits for and takes over once it lapses. The AP1 grant scenarios exercise real OAuth consent, HTTP and MCP on SQLite and PostgreSQL. The API binds the chat platform registry and identity's installation repository. Identity serves signed requests on the platform events route and resolves linked speakers through the installation repository. The API supplies the guarded sender transport and connects revocations to administrator notifications. |
| SR | A dedicated `search` process serves internal ranking requests on the cluster control listener and reports lag and routing metrics. [The PostgreSQL drill](src/cluster.test.ts) checks Drive pagination and access. |

## Owns

- Which modules are installed (`installed`) and which a deployment loads (`WORKSPACE_MODULES`); start-up and shutdown

## Offers to others

- The server

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| AP8.3 | Chat sender transport and administrator notification composition | implemented |
| AP8.3 | Signed speaker linking, account hand-over and organization isolation in [the composed server tests](src/chat-platform-links.test.ts) | implemented |
| AP8.2 | Chat installation composition and signed HTTP receipt | implemented |
| AP1, step 1 | Exercise the grant-item scenarios in `src/grant-items.test.ts` on both databases and both transports | implemented on `wp/ap1-grants` |
| W1 | Becomes an entry point | done |
| W3 | Composition by manifests; the smallest host starts without Office and Drive (AT-25) | done |
| N2 | The join route, the roster's heartbeat and control listener for a member, the cluster's commands; tested with several servers in one process on both databases (`src/cluster.test.ts`) | in progress on `wp/n2-cluster` |
| N5 | Roles as processes and the gateway: the roles of a process, what each refuses, its routes in the roster, the clean stop, the gateway's process, `lb nginx|haproxy`; tested with several servers on both databases (`src/roles.test.ts`) and several processes (`src/worker-roles.test.ts`) | in progress on `wp/n5-roles-as-processes` |
| N7 | Operations: logs with request ids, metrics for Prometheus, upgrading machines one at a time; tested on both databases (`src/observability.test.ts`), on PostgreSQL with an object store for CL-05 and CL-09 (`src/upgrade.test.ts`) and the drill of a cluster's backup (`src/drill.test.ts`); the collaboration rooms' and the gateway's metrics (`src/metrics.test.ts`, `src/collaboration.test.ts`) and the lease of the upgrade's turn (`src/upgrade.test.ts`) | in progress on `wp/n6-n7-locks-and-metrics`. Left: editing across collab machines during an upgrade (N4) |
| BP48 | Single-machine health (`/healthz`, `/readyz`), extended Prometheus metrics (database, storage/disk, outbox lag, TLS expiry, process/event-loop), `admin.monitoring.health.get`, alert rules (`deploy/monitoring/alerts.yml`), Grafana dashboard (`deploy/monitoring/grafana-dashboard.json`), and administrator guide (`docs/guides/administrator.md`), tested on SQLite and PostgreSQL (`src/monitoring-bp48.test.ts`) | done on `wp/bp48-admin-docs-monitoring` |
| K2 | The live channel's endpoint: the upgrade on the shared HTTP server, who is calling from the session or a bearer token, refusals after the upgrade, a page of another site refused, pings, rechecks, the test hook | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The only place that names every server module
- Stateless
