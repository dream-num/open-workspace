# API process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

The Live endpoint authenticates the request and reserves the user's bus subscription before the handshake. Both the normal endpoint and the [transport experiment](../../docs/decisions/0119-native-live-transport.md) bind the peer to this same hub. An abort releases the reservation even when the remote peer leaves during authentication. Only the test host starts the native child. It passes the request headers on a private pipe and receives no permission database or credentials for a service. A unique local socket ID and expiry accompany each approved event. No event is retried on another socket.

The experimental Live adapter uses a bounded 256 KiB command stream so one large room can finish writing without repeatedly interrupting other readers at the host pipe's smaller threshold. Commands waiting behind an OS write are combined in order. The hub reserves 250 ms for transit within the original approval deadline. Exhausting capacity still forces another access check. The socket starts its pong window when the ping has been written.

`apps/api`: `server.ts` lists the installed modules, opens the database, binds the repositories and, without accounts, who is asking, has the host start the modules by their manifests, registers their capabilities and serves the routes, the catalog and MCP. `main.ts` reads the environment, calls `compose`, listens, prints the notes and closes on a signal. A setting, a manifest or a capability that is wrong stops it with one line.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
export const installed: ServerModule[] = [exchange, covers, files, office];   // the only place that names them; accounts join by WORKSPACE_AUTH
export function compose(config: Config, available?: ServerModule[]): Promise<{ app; notes(): Promise<string[]>; close(): Promise<void> }>;
```

## How it works

- Roles (N5): one entry, `main.ts`, runs the roles `WORKSPACE_ROLES` names. Every process of `api`, `collab` and `worker` composes the same modules in its own container (DI-04); `roles.ts` refuses with 421 the requests and upgrades the process's roles are not sent, collaboration's (`/universer-api/`) without `collab`, the rest without `api`. A worker alone does not listen. `gateway` alone starts no module: `gateway.ts` keeps the machine's row through a control listener and runs server-core's gateway.
- A clean stop (N5): not ready, listed as draining in the roster, live connections closed so their clients reconnect elsewhere, requests in hand finished, the worker drained, then out of the roster, all within `WORKSPACE_DRAIN_SECONDS`.

- The log (N7, `logs.ts`): one logger per process, made from `WORKSPACE_LOG` and `WORKSPACE_LOG_LEVEL` in `main.ts` and handed to `compose`; every line has the machine and the roles. `observeRequests` wraps the HTTP server's `request` and `upgrade` events, before `roles.ts` and the Univer Server SDK see them: it settles the request id (a proxy's `x-request-id` when it is safe, else a new one, written back into the header so Fastify's `genReqId` agrees), keeps it in an `AsyncLocalStorage` so that any line written while the request is handled carries it, and tells when the answer is sent, by the route's pattern Fastify matched (an `onRequest` hook leaves it on the raw request) or `/universer-api/*`. Fastify is given the same log (`loggerInstance`) with its own request lines turned off and the request and reply never written. With JSON, `console` writes lines of the log too. Secrets are masked in every string; errors carry type, code, message and stack, never a driver's `detail`.
- Metrics (N7, `metrics.ts`): a registry of the platform's own, in Prometheus' text format 0.0.4, with a bound on the series of each metric. What happens is counted as it happens (requests, capability calls through the registry's `onExecuted`, WebSocket connections, tasks ended through the queue's `onEnded`); what is a state is read when scraped (the queues' counts from the database, the PostgreSQL pool, the bus, readiness, modules' `measures`). The listener is its own HTTP server at `WORKSPACE_METRICS`, so a worker alone has one and the way in never reaches it. Module measures go with the machine's heartbeat as its load too. The collaboration rooms are counted where the server sees each WebSocket upgraded: an editor's names its unit (`?unitID=`, N4), so a room is a unit with at least one open, without reading the SDK's protocol; the changes are counted and timed by wrapping the SDK's database adapter's `commitChangeset` before the store is bound (`collaborationChanges`), which sees the programs' changes as well as the editors'. The gateway (`gateway.ts`) has the same listener, fed by the gateway's `onAnswered` and `stats()` (server-core's `cluster/gateway.ts`).
- Upgrades (N7, `upgrade.ts`): the roster says whose turn it is (every other machine heard from, none leaving or stopping, each of api or collab serving) and when a machine is back (its row's release, a heartbeat since the restart, every process ready). Each member writes its release as it starts (`Cluster.arrive`), which refuses a third release beside two and lets the cluster's release follow the last machine that holds the stores. The turn itself is a lease in the cluster's database (`cluster_leases`, `holdUpgradeTurn`), taken once the others are found serving, renewed every 2 s, lapsing 15 s after the last renewal (Kubernetes' leader-election defaults), and let go once the machine is back; a machine whose upgrade starts while another holds it waits, 10 minutes at most (a Deployment's progress deadline), and looks at the others again once it has the turn. `--force` waits for neither.

- Stateless: any number of instances behind a balancer once PostgreSQL holds the data. The live channel's connections are the one thing an instance holds; a client that reconnects to another resumes from the outbox, and events committed on another instance reach its connections once N3 brings the bus.
- The live channel (`live.ts`, K2): the server's `upgrade` event for `/workspace-api/live`, beside collaboration's; who is calling as for every route; the connection handed to server-core's hub; a ping every 30 seconds and who each connection is asked again every 2; closed first when the server stops.

## Chat platform installations (AP8.2)

The composition binds the database's chat platform repository and a registry for connector modules. The accounts module owns the public receiver. Capability calls still pass through the organization's normal authorization and audit pipeline.

For AP8.3 the API binds the public HTTPS transport for identity. Composed tests can supply a stand-in. Identity's companion module registers the revocation worker and its catalog when the optional Notifications service is available. Every API or worker process registers the same task kinds.

The speaker-link integration tests inject the clock and a recorder for private requests. Signed Slack events, confirmation, and HTTP and MCP link management run through the composed server against its database.

The embedded SQLite worker shares the API's event loop and writer. The API counts active HTTP requests, excluding health checks and socket upgrades. Completion and disconnect both release the count. A one-second grace period covers worker startup and subsequent page imports. The worker uses this signal to bound catch-up work as described in the [server core](../../platform/server-core/DESIGN.md).

## Live routing (RT1)

With `WORKSPACE_LIVE_DEDICATED=1` on the gateway and API processes, upgrades require the `live` pool. API processes skip the socket hub and reject misdirected Live requests with 421. An empty pool cannot fall back to the API. Deploy Live first and use the same shared database and event bus across roles. Leaving the switch off preserves the single-process path.

Respond to capability POSTs on PostgreSQL with a per-route concurrency hint in `x-workspace-window`. Advertise twice the configured pool size, reduced to one turn per connection when a full pool is waiting. An explicit `x-workspace-admission: refused` identifies an overload response before execution. The built-in gateway consumes both headers and never interprets this refusal as a machine failure. The caller receives the existing 503 with `admitted: false` and a retry delay. Other upstream failures retain the ordinary failover path.

PostgreSQL APIs share one FIFO across capability POST requests within each process. Allow four active requests per pool slot while healthy to overlap non-SQL work. Halve the active window when as many checkouts are waiting as there are pool slots. Allow at most eight waiting requests per slot for the overlapping sends, message reads and read marks. A waiting request owns no connection. Expire it at ten seconds and release disconnected callers. Overflow and expiry return HTTP 503 with `Retry-After` and `admitted: false` before running a capability. Other errors give no such assurance. Health, upgrades and control routes bypass the FIFO.

Count running and waiting calls separately for each registered capability route. Each route may run two calls per pool slot and queue six. This leaves at least two of the eight waiting slots per connection available to other routes during a single-route burst. Start the oldest eligible request, skipping a full route so that reads and marks can proceed. Preserve FIFO order within a route. Query strings cannot create another allowance.

The deployment divides the database connection budget among APIs. The sum bounds admission across those processes without a central service. A busy process cannot borrow permits from a quiet peer. Other protocols and background jobs retain their own limits. SQLite has no checkout queue and bypasses this admission policy.

The API composition names the Chat events eligible for directed delivery. A WebSocket upgrade waits for its workspace and actor reservation on the shared bus when enabled. The built-in gateway extracts a conversation key only from buffered JSON writes. Its [routing policy](../../docs/decisions/0110-live-pool-and-chat-admission.md) leaves final decisions to the API and database.

A dedicated `live` process uses the regular server composition and checks the same sessions and permissions as an API process. It exposes the shared WebSocket path and health probes. A process-local publisher id keeps the bus from suppressing commits made by a sibling on the same joined machine.

The API hands its configured local artifact path to the hub. The hub can pass an opaque per-broadcast key to reuse identical unmasked WebSocket frames. The socket still checks writability at send time. The key expires with the delivery queues. Authentication, origin checks, ping, session rechecks and socket backpressure stay on the existing endpoint. [Installation](../../docs/guides/installation.md#optional-live-routing) covers selection and rollback.

## Open

- Whether the cluster's release should follow only the machines that hold the stores, as built (N7): a gateway or an optional service keeps the release it joined with in its row, and does not hold the cluster back. Proposal: yes, since they are reached through the control listener only; their own compatibility is that listener's.
- Whether the gateway process should serve metrics too. Proposal: yes, its requests by upstream and its retries, once N8's autoscaling asks for them.
- Whether `openworkspace upgrade` should hold a lease in the database while it upgrades a machine, so that two operators who start it on two machines in the same second cannot both pass the turn. Proposal: not until it is seen; the turn is checked against the roster, and a machine that would be the third release refuses to start.

The embedding host can provide a private Live authority pair through compose. On a dedicated listener the primary checks the requesting certificate serial. The client pins the primary node on a private mutual TLS channel. Ordinary page sessions are resolved at the primary. An opaque, short-lived handle names a previously identified principal, never an allowed action. Current resource reads run there in audience order. Unsupported identities and policies use the local verifier. No public API accepts these batches. A deployment without a link keeps its local path.

A shard shares one private request across at most 32 reader pages and 1,024 readers. Each page keeps its own policy decision and fallback. Audience requests and foreground session checks have separate connection limits so waiting for policy cannot starve identity renewal.

A dedicated PostgreSQL Live hub with multiple pages checks for due renewals every 125 ms. It selects the oldest identities checked at least two seconds ago, admits one background window per tick and bounds outstanding background work to two windows. A failed renewal yields to other credentials for one second. Explicit rechecks still visit all credentials. Revocation also closes newer devices sharing that credential. A stalled renewal never extends the five-second identity deadline.

The private Live client separates audiences with fewer than 128 readers from larger pages. Two of its eight audience connections serve small pages and six serve large pages. The hub can overlap up to six dense page decisions on this path. When its lane is busy, the shard keeps the partial audience batch open for later rooms until a socket frees up, the batch fills or the first page expires. This wait counts against the three-second request deadline. The separate identity agents, five-second expiry, local fallback and negative decisions are unchanged. No private request or response field changes.
