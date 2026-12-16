# Server core: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W2: Registry and pipeline

Needs: W1, and the models of `platform/core`.

1. The capability registry: ids, schemas, versions, channels, checked at registration
2. The pipeline with context, validation and handler first; availability, authorization, idempotency and audit join as their parts arrive, each behind an interface that allows everything until then
3. Convert the files and office tools to capability definitions, behavior unchanged. The page's routes are converted in W5, when authorization needs each to name its resources
4. Tool names follow the namespace rule. The old names are not kept: nothing had been released with them

Proves: Every converted route and tool keeps its end-to-end test; AT-27 and AT-37 as new tests.

Can run beside: D1.

## W3: Manifests and injection

Needs: W2.

1. Tokens and the container; `apps/api/src/server.ts` binds by token instead of by hand
2. Manifests with the start-up checks; modules start in order of what they require
3. A host with identity, the registry and audit only, proving that Office and Drive are not needed

Proves: AT-25, AT-31, AT-32.

Can run beside: W4 can start on its contracts.

## W6: Configuration

Needs: W3.

1. Definitions and the registry; the loader that reads the environment once and reports unknown `WORKSPACE_` variables. Done: `config/loader.ts`, `config/platform.ts`, the manifest's `configuration`
2. The store with scopes, constraints that only narrow, versions and expected-version writes. Done: `config/service.ts`, with the store in both databases
3. The secret store behind `ISecretStore`, a sealed file for the light tier. Done as `SecretStore`, sealed in the database ([decision 0012](../../docs/decisions/0012-settings-and-secrets.md))

Proves: AT-41 to AT-46, AT-48, AT-49.

Can run beside: W7.

## W7: Events

Needs: W2.

Already there: the manifest's `events`, checked at start by `manifest.ts` and listed by `workspace.module.list`, and the `EventDefinition` and `EventEnvelope` contracts in `platform/core/src/event.ts`. The steps build on them and may change them while no module publishes.

1. The outbox written in the handler's transaction; the envelope built from the definition and the `ExecutionContext`
2. Delivery in the worker with retries, backoff, a failed state and replay
3. Correlation and causation ids; suppression of loops
4. Verify that concurrent dispatchers claim a committed page once, roll back at quota and preserve every event fact. Group only reads of the same current state in one workspace. Keep SQLite and subscribers with multiple effects on normal delivery.
5. Bound the number of pages per worker turn and share the foreground database reserve across the event and index queues. Exercise both a slow outbox and saturated pools. Compare the [enterprise workday](../../tests/perf/enterprise-workday.md) with and without search, including missed starts and backlog.

Proves: AT-21, AT-34.

Can run beside: W6.

## X1: Outside subscriptions

Needs: W7, W14, K1. Decision [0038](../../docs/decisions/0038-outside-subscriptions.md).

1. The contracts in `platform/core/src/subscription.ts` and the task events: done
2. The outbox read forward from a cursor (`following`), on memory and both databases: done
3. A task's end as an event in its transaction; a task asked for under an id given: done
4. `callback` in the input of every capability that runs as a task, taken out by the pipeline: done
5. `subscriptions/`: the capabilities, the queue `events.outside`, signing, where addresses may go, access before each attempt, retries, pausing, the log, the test delivery, the cursor, callbacks: done
6. Migration 15 and the stores on both databases: done

Proves: AGT-03, AGT-04 and AGT-06's callback, in `subscriptions/service.test.ts`, `apps/api/src/subscriptions.test.ts` (HTTP and MCP) and `tests/subscriptions.spec.ts`.

Leaves to: X5 (Admin's developer page, on these capabilities), X6 (outside connections for flows).

## X4: Reasons in the catalog

Needs: W2, W7, and the definition's `leftOut` in `platform/core`.

1. The catalog gives a capability's `leftOut` for the channels it does not serve the caller on, and none for those it does
2. The task capabilities pass `scripts/capabilities.mjs`

Proves: AGT-01 (`apps/api/src/catalog.test.ts`).

## N2: The cluster and joining

Needs: W6, W14, N1; N0 for the published package. Design: [docs/design/cluster.md](../../docs/design/cluster.md), [decision 0017](../../docs/decisions/0017-several-machines.md).

1. The contract in `platform/core/src/cluster.ts`: roles, the token's form, the join request and answer, the reasons for refusing, the views, the `workspace.cluster.*` capabilities and events: done
2. The authority and certificates (`cluster/x509.ts`), joining's cryptography (`cluster/join.ts`): done
3. The store (`cluster/repository.ts`, migration 202 on both databases) and the service (`cluster/service.ts`): done
4. Removing a machine gives back its tasks (`TaskRepository.releaseHeld`, leases under the machine's id): done
5. The control listener, the agent and calls between machines over TLS with certificates on both sides (`cluster/control.ts`): done
6. The node file and `config.ts` reading it beneath the environment: done
7. A task whose worker dies taken by another worker once its lease lapses, exactly once: done (the task repository's contract, `tasks/testing.ts`)
8. The roster's changes told on the bus (`noticeTopics.roster`, `Cluster.watch` and `changes`): a member hears its own removal at once and stops; the control listener answers `/cluster/changes` when the roster changed, which an agent follows to refuse a removed caller at once and a gateway to read its routes again (`watchRoster`, `GatewayOptions.watch`); `openworkspace lb --watch` follows it on the bus: done
9. `workspace.cluster.enable` and `openworkspace cluster enable` (`apps/api/src/enable.ts`): a one-machine installation moved to PostgreSQL, an object store and the bus, and made the roster's first: done

Proves: CL-02, CL-03, CL-08 in `cluster/service.test.ts` and `apps/api/src/cluster.test.ts`; CL-03's call and CL-04 over TLS in `cluster/control.test.ts`, with the bus too; CL-04 and the roster side of CL-12 in `apps/api/src/cluster.test.ts` on PostgreSQL, the removed machine stopping at once on a shared bus; CL-04's tasks taken by another worker in `tasks/testing.ts` on memory, SQLite and PostgreSQL; the gateway reading the roster as it is told in `cluster/gateway.test.ts` and `apps/api/src/roles.test.ts`; CL-13's share (one machine becomes the first, a second joins) in `apps/api/src/enable.test.ts`.

Leaves to: N4 (editing one document across machines, which waits on a Univer license for several nodes), N7 (rotation of secrets).

## N3: The bus between machines

Needs: N2, K2. Design: [docs/design/cluster.md](../../docs/design/cluster.md), sections 4, 5 and 14.

1. The interface `Bus` and `BUS`, the bus of one machine, a network of buses in memory for the tests (`bus/bus.ts`): done
2. Committed events relayed to every machine; the live hub caught up from the outbox when the bus is back (`events/bus.ts`, `events/live.ts`): done
3. Notices and caches (`bus/notices.ts`); the configuration service tells changed settings; the server's copy of the services turned off: done
4. The bus on the Redis protocol through the `redis` client (`bus/redis.ts`), `WORKSPACE_BUS`, tests on Valkey standalone and in cluster mode, Valkey in CI: done

Proves: CL-06 in `events/fanout.test.ts` and `apps/api/src/bus.test.ts` (two servers on PostgreSQL, on the bus in memory and on the bus `WORKSPACE_BUS` names at the RESP stand-in, which the test stops and starts); the bus and notices in `bus/bus.test.ts` and `config/notices.test.ts`; the bus on the Redis protocol in `bus/redis.test.ts`, on the RESP stand-in (`tests/support/resp-server.mjs`) always, on a real Valkey through a TCP gate with `WORKSPACE_TEST_REDIS_URL` (CI's Valkey 8 service), and in cluster mode with `WORKSPACE_TEST_REDIS_CLUSTER_URL`.

Leaves to: N4 (collaboration asks `BUS.ready()` before a new session, and the SDK's own pub/sub), N5 (the worker woken and a removal heard through the bus), N6 (learning of a commit without the one lock).

## N5: Roles as processes

Needs: N2, W14. Design: [docs/design/cluster.md](../../docs/design/cluster.md), sections 3, 9 and 10.

1. `WORKSPACE_ROLES`, `WORKSPACE_DRAIN_SECONDS` and the gateway's TLS in `config.ts`: done
2. Where each process answers in the roster (migration 214), written with its heartbeat, draining, withdrawn, and given by the control listener: done
3. `drain` for the queues and the worker: done
4. The gateway (`cluster/gateway.ts`) and the printed configurations (`cluster/balancers.ts`): done

Proves: CL-12 and CL-01's routing in `cluster/gateway.test.ts` and `apps/api/src/roles.test.ts`; CL-10's hand-back in `tasks/queue.test.ts` and `apps/api/src/worker-roles.test.ts`.

Leaves to: N4 (collaboration's pub/sub, so that a unit may move between `collab` processes with its sessions), N7 (metrics as signals to scale, upgrades one machine at a time, the gateway's own pair and certificates).

## BR6: Kept connections

- [x] `keptConnections` with leases of the cluster's, rounds, backoff, a clean stop that gives every lease back; its tests with two and three holders, a stop and a lapse (`src/kept-connections.test.ts`).
- [x] `keep` on the chat platform registry, with the session a connector holds; `OUTSIDE_SOCKET`.
- [x] MA1: a source's own lease and round, a process's own lease at the shortest any source names, and every lapsed lease taken over whatever the share; the contract's cases on memory, SQLite and PostgreSQL (`src/kept-connections.testing.ts`).

## W16 group limits

A narrowing definition opts in through `scopes: ["organization", "group", "user"]`. For a member, the service resolves current group membership through the directory, combines all group limits, then applies any group lock before the personal layer. A number takes its minimum, a boolean can be turned off, lists intersect and a narrowing enum follows its declared strictest-first order. A frozen settings snapshot also freezes the membership used to resolve it. When a module adds this scope to an existing setting, the same person inherits their previous global value, version and history. New writes and resets branch into the active organization and inherit its ceilings. WA1 can add further Copilot rules using the same definition shape.

## AP8.2 Chat platform installations

- [x] The API binds the registry before modules start. Slack registers through its package entry and the installation tests discover it through the capability catalog.

## AP1: Grants bound to acts and resources

- [x] Step 1. Expose grant item coverage through `AUTHORIZATION` (AGP-022).
- [x] Step 2. Support identity's consent lookup through the existing capability registry with the person's execution context (AGP-023).
- [x] Step 3. Reject a missing or empty act list, unknown acts or resource kinds, and conditions on fields absent from the input schema at registration (AGP-024, AGP-025).

## OD1: File parts on the documents port

Needs: the contracts of `platform/core` (`file-parts.ts`).

1. `Documents.parts`, `.part` and `.putPart` in `src/documents.ts`, optional as the port's newer methods are; `part` answers the key of the bytes, which stays inside the server. Done

Proves: with `modules/drive`, OD1-AT-02 and OD1-AT-04 in `apps/api/src/file-parts.test.ts`, where a module that requires `DOCUMENTS` reads and adds parts.

Leaves for OD2: Office and the image editor as the port's first users.

## OD2, step 4: What freeing a file's space asks of a module

Needs: OD1's port methods and step 3's `PARTS_IN_USE`. It takes out what the dropped first step had added, which no module used ([on #1287](https://github.com/dream-num/open-workspace/issues/1287#issuecomment-7602535788)).

1. `PartsInUseReader` gets the names of the parts that are judged, and answers each that stands anywhere in the content, and of those whose bytes came lately, and answers in `named` which of them the content has named since; `PartNamesReader` reads the content Drive has saved and the drafts it keeps; `Documents.freedPart`. Done

Proves: with `modules/drive` and `modules/office`, OD2-AT-20 to OD2-AT-26 in `apps/api/src/file-space.test.ts`.

## OD3: Upload folders and sending through the documents port

Needs: the contracts of `platform/core` (`file-sending.ts`).

1. `documents.ts`: `uploadFolder(caller, place)` and `sent(caller, files, place)`, both optional for implementations made before. Done

Proves: Drive's answer to both in `apps/api/src/file-sending.test.ts`, on SQLite and PostgreSQL.

## RT1 Live delivery

Hold the shared authorization lookup while a room exceeds the individual queue limit with unrelated devices connected. Verify ordered recovery including a private update, a denied reader and an isolated buffered socket. Repeat on a second host with one delayed primary query.

Refuse an expired frame before writing. Require another identity and resource check, verify revocation during that wait and preserve order for a permitted retry. Close on an ambiguous write without a second attempt.

Check admission window changes, cancellation, total pending bytes, owner withdrawal and service recovery. A route refusal must preserve the hash ring. Exercise reconnects with dedicated and API-hosted Live shards. Check that a shared worker with one remaining slot still honors expired leases and organization shares.

Block a projected commit and let another workspace progress. Join a device and revoke another before the commit. Verify the final audience, omission of rolled-back events, recovery on a lost reply and resumption of dispatch after database pressure falls.

Exercise a full downstream queue past the parent's retry limit, release capacity and replay the same key. Verify one execution with the shared contracts in `src/tasks/testing.ts`. Keep cancellation, non-retryable failures and ordinary bounded retries covered.

Verify that a cursor yields at most one private page and later envelopes still arrive. Test subscription selection across workspaces, dispatch boundaries and a revocation before delivery.

Compare gateway owners from two roster orders and fail over with the same bytes. Test the first event after broker acknowledgement, last-device removal, failed reservation, duplicate identities across workspaces, general observers and wide fallback.

Open simultaneous upgrades, release a subset and refresh the roster in another order. Check reservations, fallback and ordinary HTTP routing. Check that a joined outbox publication retains each caller and refuses a mixed workspace. Compare two live shards with mixed API processes.

Exercise worker wakes on empty queues and concurrent enqueues. Keep lease recovery, organization fairness, disabled subscribers and shutdown behavior covered alongside the live delivery tests.

Exercise the dedicated live role through join, heartbeat, upgrade, refused connection, withdrawal and API fallback. Verify generated balancer configurations and routing metrics. Check shared rate admission at the rolling boundary across independent clients.

Disconnect a publisher while its peers stay online. Check replay of events created during the gap, private subject selection, overlapping candidates, duplicate suppression and a second interval on the same sockets.

Verify bulk publication across the batch boundary and a late validation failure. Check mixed message and notification order, exclude routing hints from storage and verify local filtering when the candidate list exceeds a node's connection count. Confirm rollback, event order and visibility through the real PostgreSQL outbox. Exercise a caught SQL error with a rollback command tag, a shared commit outcome for batched events, reverse completion and fallback reads for uncertain outcomes.

Run the live tests with the built Rust router and the default scan. Check per-event batching, failed decisions, replay, queue isolation and Redis Cluster reconnection against the [Chat plan](../../modules/chat/PLAN.md#rt1-live-delivery).

Check that two machines relay a small audience separately from the durable event. Exercise duplicate ids, a candidate whose access changed, multi-device ordering and old publishers without hints.

Check private inbox delivery to multiple devices, a different workspace, a refreshed identity and a denied subject. Verify that other subscribers require no read checks.

Exercise slow-reader eviction separately from shared backlog. Confirm that a retained socket receives a reset after its active delivery and that the next event needs a new decision. Measure sustained input, unique receipts, reloads, disconnections, CPU and simultaneous RSS on separate HTTP and live processes. Include a low-rate recovery probe after saturation.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP2.1 One decision for every way in

The registry asks the policy provider for delegated and service calls. For a delegated person, every selected act on a stored resource needs a grant item. A service account uses its own resource permissions. Tasks retain their grant ceiling and selected conditions and recheck them before execution and delivery. Identity registers the grant service and keeps single-use receipts for retries.

- [x] Match exact targets, container coverage and kind-wide items for calls without an identifiable target.
- [x] Check the AP6 credential's recorded targets, actions and item IDs on delegated calls and audit its task.
- [x] Use AP1's `acts.target` for resource IDs in declared inputs and retain per-act bindings through queue retries.
- [x] Share a root receipt with descendant sends and refuse reuse by a second delivery.
- [x] Keep hidden resources at 404 and direct service accounts to their administrator or the deciding policy.
- [x] Write the audit record of a call made through an app, with a task's credential or as a service account before its result is given; answer `unavailable` and nothing else where it cannot be written; do not run a queued change a second time for the want of its record (AGP-043, AGP-070, issue 454).
- [x] Cover the task credential's reach where it was not: a call that names no resource, an ended or waiting task, another author, connector, organization or task, queued work, the audit of a refusal.
- [x] Keep the page's routes for a person's session: `allow` refuses an app's token and a service account, and a route that programs need declares the capability it stands for, which the pipeline's admission decides and records (`ProgramRoute`, `admitRoute`; AGP-070).

## BP1 local IPv4 issuer

- [x] Keep a constrained issuing key and replace the server certificate and key atomically when renewing. The TLS tests check unrelated DNS, IPv4 and IPv6 identities.
