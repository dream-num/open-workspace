# API process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become an entry

1. Move the server's entry into `apps/api/src/main.ts`

Proves: The 21 end-to-end tests.

## W3: Composition by manifests

Needs: W3 of `platform/server-core`.

1. Start-up checks; the smallest host, chosen with `WORKSPACE_MODULES=none`, in place of a second entry

Proves: AT-25.

## N5: Roles as processes

Needs: N2 and W14; server-core's N5.

1. The roles of a process and what each refuses (`roles.ts`); its routes in the roster and the control listener's owner (`cluster.ts`); the clean stop (`server.ts`)
2. The gateway's process (`gateway.ts`, `main.ts`) and `openworkspace lb nginx|haproxy` (`cluster-cli.ts`)

Proves: CL-12, and CL-01's and CL-09's routing, in `src/roles.test.ts` (PostgreSQL with an object store; the roles' refusals on both databases); CL-10 in `src/worker-roles.test.ts` on both databases.

## N7: Operations

Needs: N2 to N6; server-core's settings `WORKSPACE_LOG`, `WORKSPACE_LOG_LEVEL`, `WORKSPACE_METRICS`, `WORKSPACE_METRICS_TOKEN`, `RunningModule.measures` and `Cluster.arrive`; the database's `setNodeRelease` and `pool()`.

1. The log (`logs.ts`): lines as text or JSON, the request id kept for every line written while a request is handled, a line per request and per capability call, Fastify's own through it, the console through it with JSON, secrets masked
2. Metrics (`metrics.ts`): counters, gauges and histograms in Prometheus' text format, the workspace's families, the listener with its token; wired in `server.ts`
3. Upgrades one machine at a time (`upgrade.ts`, `cluster-cli.ts`): the turn, the wait until a machine is back, `openworkspace upgrade` and `upgrade check` (apps/server's entry calls `upgradeMember`)
4. The operations guide (`docs/guides/operations.md`, sections 6 to 10)
5. The collaboration rooms' metrics (rooms open, editors per room, changes per second by outcome, the persistence lag) and the gateway's on a listener of its own (`metrics.ts`, `gateway.ts`)
6. The upgrade's turn as a lease of the cluster's (`holdUpgradeTurn`): one machine at a time, another waits and takes it over once it lapses

Proves: CL-05 and CL-09 in `src/upgrade.test.ts` (PostgreSQL with an object store); the drill of a cluster's backup in `src/drill.test.ts` (NFR-04, AT-24); metrics and logs on both databases in `src/observability.test.ts`; the rooms', changes' and gateway's metrics in `src/metrics.test.ts`, the changes of a document counted as the server keeps them in `src/collaboration.test.ts`; the upgrade's lease in `src/upgrade.test.ts`, and the lease's statement on both databases in the cluster's repository contract.

## AP8.2 Chat platform installations

- [x] The composed server tests installation capabilities over HTTP and MCP and signed Slack callbacks over HTTP with both database configurations.

## AP9 Feishu's connector

- [x] Run AGP-AT-09 for Feishu in the [composed server](src/chat-platform-feishu.test.ts) with both database configurations, against a stand-in for Feishu's API: the address check, refused deliveries, an unlinked speaker's invitation, one mention handed over from four sendings, a state, its update and an answer under one issued bearer.

## AP8.3 Chat platform sending

- [x] Exercise bot identification, transport refusals, rate limits, credential rotation, and administrator notifications in the [composed server](src/chat-platform-sending.test.ts) with both database configurations.

## AP8.3 Speaker links

- [x] Exercise one-time confirmation, two accounts in one conversation, revocation, cross-organization isolation and secret-free outputs through the composed server for both database configurations (AGP-060 and the account resolution part of AGP-AT-03).

## AP1: Grants bound to acts and resources

- [x] Exercise the grant-item scenarios in `src/grant-items.test.ts` on both databases and both transports.

## RT1 Live routing

Run the same Live API tests with both transports, then the [separate load driver](../../tests/perf/chat-builtin.mts) on SQLite, PostgreSQL and two API processes attached to PostgreSQL and Redis. Compare per-device completeness, resets, latency, process CPU and memory, and PostgreSQL calls. Keep the native listener outside the installation until it meets [the release criteria](../../docs/decisions/0119-native-live-transport.md).

Compare one API, two writers with one Live host, and two writers with separate Live audiences. Record the delivered and refused totals, upstream forwards and the per-node connection distribution. Check that pressure on one capability does not displace a healthy writer.

Exercise bounded admission, an aborted waiter, expiry, double release, FIFO wake-up and recovery. Compare steady and burst traffic on one API and two machines with the same aggregate pool. Treat refusals and incomplete deliveries as failed acceptance checks.

Check gateway routing against malformed input, roster permutations, backup APIs and ordinary reads. Exercise subscription acknowledgement and final authorization on a split API and live deployment.

Run the API, live and worker roles apart against the same database and bus. Check health probes, cross-process Chat delivery, HTTP refusal on the live process and draining.

Pass the trusted optional artifact path from server configuration into the hub. Test the same WebSocket endpoint in the [built-in Chat probe](../../tests/perf/chat-builtin.mts) with either routing mode. Check repeated frames, a changed payload with the same key, independent sockets and backpressure.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP2.1 Agent admission

- [x] Exercise single-use replies from inline and queued delivery through their descendant sends over HTTP and MCP on both databases.
- [x] Exercise the six refusal resolutions, exact and kind-wide items, folder moves, service accounts and task reach through HTTP and MCP on both databases.

## BP1 single-machine LAN HTTPS

- [x] Advertise the enrolled HTTPS origin and bind a gateway to its private IPv4 address, with the account backend on loopback.
- [x] Renew the enrolled certificate before expiry and load a validated replacement without interrupting signed-in users.
