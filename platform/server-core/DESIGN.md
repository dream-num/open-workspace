# Server core: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/server-core`. Built so far: `module.ts` (the module contract, tokens, the manifest), `host.ts` (the start-up checks, the order, the services a module sees, closing), `capabilities.ts` (the registry and the pipeline, with idempotency keys and the audit record), `config.ts` and `config/` (definitions, loader, service, secrets), `identity.ts`, `memberships.ts`, `documents.ts`, `tasks/` (the queues, the worker's passes, a person's task capabilities), `events/` (publishing, the outbox, delivery as tasks, listeners after commit, and the live channel's hub in `events/live.ts`), `websocket.ts` (the server's side of RFC 6455), `subscriptions/` (outside subscriptions and callbacks: the service, the webhooks, the repository and its contract), `bus/` (the bus between machines and its cache notices, N3), `audit.ts`, `idempotency.ts`, `worker.ts`. To come: the registry of resource types, admin contributions in the manifest.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Built in W3 (module.ts):
interface ModuleManifest {
  id: string; version: string; platform: number;       // the PLATFORM_API it was built for
  requires?: Token<unknown>[]; optional?: Token<unknown>[]; provides?: Token<unknown>[];
}
interface ServerModule { manifest: ModuleManifest; start(context: ServerContext, services: Services): RunningModule | Promise<RunningModule> }
function token<T>(key: string, description: string): Token<T>;
interface Services { get<T>(token: Token<T>): T; find<T>(token: Token<T>): T | undefined; provide<T>(token: Token<T>, service: T): void }

// To come: what the manifest adds with W6, W7 and D1.
//   events: EventDefinition[]; resourceTypes: ResourceTypeDefinition[];
//   config: ConfigDefinition[]; admin: AdminContribution[]; migrations: string;   // the module's name in platform/database

interface Pipeline {
  run(capability: string, input: unknown, context: ExecutionContext): Promise<unknown>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `module_state` (module, workspace, enabled, configured)
- `config_values` (scope, scope id, key, value, version, changed by, changed at)
- `secrets` (reference, sealed value, version)
- `tasks` (id, workspace, kind, queue, priority, state, input, output, error, attempts, the lease, the idempotency key, actor and scopes, request and correlation, times): built, migration 8
- `outbox` (sequence, id, workspace, type, the envelope, created, handed on): built
- `audit_log` (sequence, id, workspace, at, actor, channel, capability, outcome, request, correlation, task): built. Acted for, application and resource come with delegation (W9) and the page's routes on the pipeline (W5)
- `idempotency_keys` (workspace, actor, key, capability, fingerprint, state, answer, expires): built
- `subscriptions` (id, workspace, kind, address, kinds of event, resource, description, state and why it is paused, owner and the key it is found by, the secret and the previous one sealed, failures, times) and `subscription_deliveries` (sequence, id, subscription, workspace, event, type, attempt, at, outcome, status, error, duration, when it is tried again, whether a test): built, migration 15 (X1)

## How it works

- Start: read manifests, refuse duplicate ids, missing requirements, wrong versions and cycles, then start modules in order of their requirements. Built: the host reports every problem in one message and closes what started when a later module fails.
- A call: build the context, check that the module is installed, enabled, configured and ready, validate the input, resolve the resources, ask authorization, apply idempotency, run the handler, and write the audit record. The handler publishes its events in its own transaction, which the outbox joins.
- A person's own Workspace Agent acts under the standing delegation of [decision 0042](../../docs/decisions/0042-agent-permissions.md). The registry checks its policy and the person's current access. An ask-first rule keeps the act waiting for the person's answer. Act and resource grant items apply to outside agents and apps. The owner settled this for AGP-011 on 2026-11-26 ([issue #459](https://github.com/dream-num/open-workspace/issues/459)).
- A service account runs under its own resource ACLs. A hidden resource keeps Authorization's `not_found` response. An ask-first policy names the deciding rule and level, and missing service scopes direct the caller to an administrator.
- A capability that declares `execution: "task"` enqueues a task and answers with its `TaskHandle`; the worker runs it as the one who asked, asking again before each attempt whether they still belong to the organization.
- Reading an individual workspace task through a delegated call selects `read` on `workspace.task`. The queue resolves the task for its original actor and app grant and checks the original work before returning its result. A single-use receipt can satisfy the original act on retry or delivery. Reading the task itself requires a current task grant. A caller outside the original principal and grant receives `not_found`. Once ownership is verified, loss of access to an underlying resource withholds the result with `forbidden` and `ask_resource_owner`.
- The worker (W7, W14): every pass hands published events to their subscribers as delivery tasks and takes what the queues allow, by priority, age and each organization's share, under a lease it renews. A failed attempt is tried again after a growing pause, a refusal that no attempt can change fails at once, a service that asks to wait is waited for, and a queue whose service keeps failing rests ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)).
- The live channel (K2, [decision 0037](../../docs/decisions/0037-live-channel.md)): `Events.listen` tells listeners of each event once its transaction has committed, which a transaction of the outbox's own learns by waiting its turn. The hub (`events/live.ts`) takes connections from whatever serves the channel (`apps/api`), sends each event to those that subscribed to its type in its organization and whose principal may read its subject, asked of the authorization service for every event and once per principal; an event about no resource to owners and administrators only; nothing of a module turned off. A connection that resubscribes after an event is sent what it missed from the outbox, oldest first and once, or `reset`. Who each connection is gets asked again on a timer; falling behind past a buffer limit is a `reset` and a close.
- Outside subscriptions (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)): the bus hands every event to `workspace.subscriptions`, which makes a task on `events.outside` for each active subscription that takes it, keyed by both. The task asks for the owner as they are now (the grant through `Identity.delegation`, or the administrator's role) and their read access to the resource the subscription is narrowed to and to what the event is about; then it POSTs the envelope signed by Standard Webhooks, with the subscription's secret and, for a day after a rotation, the previous one. A failed attempt is tried again on a schedule of about a day and a half, or after `Retry-After`; the last failure, or 410 Gone, pauses the subscription and publishes `workspace.subscription.paused`. A host name is resolved again for every attempt and the connection goes only to an address that may be reached: public, or private where the deployment allows it. A callback is a subscription of the kind `callback` made before the task it waits for; the task publishes its end in the transaction that ends it.
- Configuration (W6): definitions are declared in manifests; a value is resolved through the layers of the architecture's section 12 and answered with its source and lock (`config/service.ts`).

## Grant containment

For each selected act on a stored kind, admission checks the person's access and then the app's current grant items. A kind-wide item covers the resources the person may use. An exact item covers a target verified by the capability or named by its AP1 `acts.target` declaration. Each declared act keeps its target when queued, including an optional target that had no value. With no verified ID, including a collection or search, admission requires a kind-wide item. An item on a different ID can cover the target only through its current placement in a container.

| Stored kind in the composed server | What a grant on a container covers |
| --- | --- |
| `drive.file` | Files and folders currently beneath the granted folder or shared drive. Moving a file changes its coverage on the next call. |
| `calendar.calendar`, `calendar.event`, `chat.conversation`, `copilot.agent`, `copilot.session`, `mail.mailbox`, `meet.meeting`, `organization.organization`, `recording.recording`, `rtc.call`, `sites.site`, `todos.list`, `workspace.task` | These resolvers check access and return no parents. Each kind supports exact or kind-wide grants. |
| Remaining 113 of the 127 stored kinds | The owning module checks access. Exact and kind-wide grants work without a placement resolver. A module introducing containers must supply their IDs in the target's resolved parents for a container grant to cover its contents. |

The transient `office.input` kind participates in policy decisions and needs no stored grant item.

Identity authenticates task tokens through `TASK_BEARER`. Admission reads the live mention through `MENTION_TASK_RECORD` using the workspace and task ID in the authenticated delegation. It checks the author, connector and active state, then checks each target and resource action against the recorded reach. Recorded acts and item IDs limit the current grant. Audit entries include the task ID for successful reads and refusals. `TASK_CREDENTIALS` is AP6's issuance and consent port. A durable child of a connector credential would need its own live credential check.

For single-use items the queue keeps the root task ID in the private actor record of each descendant. A worker can identify itself with the `parent` enqueue option. The queue also recognizes a child enqueued from the executing worker's context. A retry presents the original operation. A descendant may present the same root receipt for the acts spent on its admitted targets. Each attempt checks the policy, access, item ceiling, expiry and revocation. Another delivery needs independent authority.

## Requests and confirmations (AP3)

One service keeps everything that is asked of someone ([`src/requests`](src/requests/service.ts); AGP-030 to AGP-034; decision 0069, items 4 to 6). A request has a kind (`grant`, `confirmation`, `access`, `exception`), a state (`waiting`, `approved`, `declined`, `lapsed`, `cancelled`), a key, and a route.

- **The key** makes two askings one: while a request with a key waits in an organization, asking again answers that request. A confirmation's key is who asks, the app's grant and the act's fingerprint; a request for access's is who asks, the resource and the action.
- **The route** is stages of deciders, kept as keys: `person:<id>`, `managers:<type>:<id>` and `administrators`. Who holds a key is asked when someone lists or decides, never kept, so a manager added today decides a request made yesterday. A stage whose managers are nobody is left out when the request is made, and the administrators are every route's last stage. Any one decider of the stage in turn decides; whoever asked and whoever may decide now see the request, and nobody else does.
- **Its life** is the organization's `workspace.requestLifeDays`, 7 unless set (AGP-032), kept with the request. The worker's hourly clean-up (`sweep`) hands a request whose stage ran out to the next stage with a new life, and lapses it after the last.
- **Deciding** is the signed-in person's alone: a context with a delegation, an agent or a service account is refused, and `workspace.request.decide` is served over HTTP only, with the reason for each channel it leaves out (AGP-033, AGP-035). Approving twice answers the request as it stands.
- **What approving does** is the request's kind's: a confirmation and an exception are read by the pipeline; a request for access calls the `AccessProvider` the resource's module registered, as the decider, and a refusal there leaves the request waiting.

**In the pipeline.** `checkCaller` no longer refuses an outside app's or a service account's "ask first" at once: it hands the ruling on, and once the input, the targets, the person's access and the grant items hold, `admitted` asks the service for the confirmation of this act. The fingerprint is the SHA-256 of `actCanonical` (core): the capability, the checked input with its keys in order, and the resolved targets. Not approved, the call is refused with `approve_yourself` (a person's app) or `ask_admin` (a service account, an exception) and `detail.request`. A caller's own idempotency key names an operation, so it is part of the request's key: the same act under another key is asked about on its own. Approved, the call goes on with `idempotencyKey` set to `confirmation:<request id>`, so that the existing receipts make approving twice, a retry and a resumed task one run; `used` marks the request once its act ran or its task was queued. A repeat after that is answered from the receipt or the task while a key keeps its answer (24 hours); after that the same call asks again. A check, a preview and a task's recheck never make a request.

A person's own agent is not asked here: Copilot shows its proposals and presents the answer with `confirmedAgentCall`. For an app or a service account that proof counts only when the task's admitted reach carried it, which happens when the confirmed call was queued. `askedInPerson` is the one other way: a module that verified that the person asked for exactly this call themselves, as a signed mention does.

**Access.** Where authorization refuses an agent's call for want of an action, the pipeline asks the service for a request to whoever may grant it, for the first use whose resource type has an `AccessProvider`, and refuses with `ask_resource_owner` and the request. Where the person has no role at all the answer stays `not_found`, and nobody is asked.

**Tasks.** A step refused with a waiting request does not fail its task: the queue puts it to `waiting`, with the refusal as its error and "A decision on request <id>." as what it waits for. A decision wakes every task that waits for the request (`Tasks.wake`). Before a task that waited is run, the queue asks where its request stands: still waiting, it waits on without running; approved, it runs; ended otherwise, it fails with that reason.

## The bus between machines (N3)

- One interface, `Bus` (`bus/bus.ts`): `publish` and `subscribe` on named channels, presence with an expiry, `state`, `ready` (a retryable `unavailable`, 503, with `retryAfter` 5 seconds, while the bus is down), and `onResume`, told since when it was down. Messages are hints: publishing while down answers `false` and throws nothing. `shared` says whether messages leave the process.
- The bus of one machine is `createMemoryBus`. `createBusNetwork` connects several in one process and is stopped and started by the tests, as Valkey would be.
- The bus on the Redis protocol (`bus/redis.ts`, `createRedisBus`) answers the same interface, through the `redis` client (node-redis 6.4.0), loaded with `import()` only when `WORKSPACE_BUS` names a server. At start it asks the first address that answers whether it is a cluster (`INFO cluster`); a server that does not answer within 10 seconds stops the server from starting, with a message that never carries the password. It speaks RESP2, which every server of the protocol and every proxy understands.
  - Channels are PUBLISH and SUBSCRIBE on a standalone server, sharded (SPUBLISH, SSUBSCRIBE) on a cluster, so each lives on one shard. One subscription per channel on the server hands each message to every handler of the machine.
  - Presence is a sorted set scored by expiry with a hash of values beside it, `workspace.presence:{group}:expires` and `:values`, under one hash tag so that one transaction changes both. `put` sets both keys to expire after their longest entry (PEXPIRE NX, then GT); `list` drops what expired and reads the rest in one transaction. A value whose member expired stays in the hash until the key expires, since dropping it apart could drop the value of someone who came back meanwhile.
  - Standalone, it keeps two connections: one for commands, which refuses at once while it reconnects rather than queue, and one for subscriptions, which waits and subscribes again before it says it is ready. On a cluster, the client keeps its own per node. The bus is down while any of them is not ready (looked at when a connection says it changed, and every second); a command that is refused or takes over 5 seconds counts as the bus down. The client reconnects without giving up, its pause growing to two seconds; when every connection is ready again, `onResume` is told since when it was down.
  - A `namespace` option, put in front of every channel and key, lets tests share one server; it is not a setting.
- Events (`events/bus.ts`): on a shared bus every committed event is relayed on `workspace.events` with the machine's id, from every machine, whether or not it listens; the others' listeners hear it. `missed` passes on `onResume`. The live hub then reads each organization it serves from the outbox from 10 seconds before the bus went down and delivers it as if live: what was sent already is not sent twice, and more than `maxReplay` is a `reset`.
- Notices (`bus/notices.ts`): `notify(topic, key)` tells this machine at once and the others on `workspace.notices`; a bus back after being down tells every topic `undefined`, everything. `createCache` keeps copies for a time and drops them on a notice; a read under way when a notice comes is answered and not kept, and while notices cannot arrive nothing is kept. The configuration service tells `workspace.settings` for every changed key, with its organization, at once and again once its transaction committed (a transaction of its own that waits its turn, as the events' listeners do).
- The server keeps which services each organization turned off for 5 seconds (the live channel's own bound for cutting someone off), dropped by the notice of `workspace.servicesOff`.

## Roles as processes (N5)

- Settings (`config.ts`): `WORKSPACE_ROLES` names what one process runs, `api`, `collab` and `worker` in any mix, or `gateway` alone; without it, the roles the machine joined for that hold the stores, or all three on a machine of its own, less what `WORKSPACE_WORKER` leaves out. `WORKSPACE_WORKER` follows from the roles, and is refused only where it says their opposite. `WORKSPACE_DRAIN_SECONDS`, 30 by default (the grace Kubernetes gives a pod it stops), bounds a clean stop.
- The roster's routes (`cluster/service.ts`, `repository.ts`, migration 214): each process that runs `api` or `collab` writes, with its heartbeat, where it answers (the machine's host and the process's port) and whether it is `ready` or `draining`; `endpoints(role)` answers the ready ones heard from within thirty seconds on machines active and reachable, and `routes()` both roles. The control listener's roster carries them for a machine without the database (`/cluster/roster`). A machine's processes each beat; the one that runs the first of the machine's roles that hold the stores runs the control listener.
- Draining (`tasks/queue.ts`, `worker.ts`): `drain(graceMs)` takes nothing new, waits for what is in hand, then gives back the leases of what still runs (`releaseHeld` with the process's own lease owner) and stops it as if its lease were lost, so another worker takes it at once instead of after 30 seconds. A task's idempotency keeps it from being done twice (W14).
- The gateway (`cluster/gateway.ts`): reads the routes every 2 seconds and keeps the last ones while the roster cannot be read; `/universer-api/` goes to `collab` processes by consistent hashing (160 points per process, MD5, as ketama) on the unit id found as `/unit/<id>`, `/object/<id>` or `unitID` in the query, the rest round robin among `api`; a WebSocket is joined byte for byte where it was upgraded; a process that refuses the connection or answers 503 is passed over for 5 seconds, and a request whose body is kept (up to 1 MiB) is sent to the next. It answers its own `/workspace-api/health/live` and `ready`. TLS from two PEM files (`WORKSPACE_GATEWAY_TLS_CERT`, `WORKSPACE_GATEWAY_TLS_KEY`).
- Printed configurations (`cluster/balancers.ts`): nginx with `hash $workspace_unit consistent` and `proxy_next_upstream`; HAProxy 2.6 or later with readiness checks and `balance hash` on the unit. They route as the gateway does.

## Operations (EN3)

- The journal (`operations/journal.ts`) listens to committed events (`Events.listen`) and to the audit log's records, through a store the server wraps; an event `isRevocation` names becomes an entry, and the audit record of the same request another, whichever comes first. One writer appends, numbering from the target's last entry (read back from a directory or a bucket, or from `journal.syslog.json` beside the data for syslog). A write that fails is reported and tried again with the next entry, so the numbers stay without a gap.
- A restored server (`operations/restore.ts`) reads the last restore at start. Held, `heldIdentity` lets only principals with the `admin` scope through, the registry's `gate` refuses every command but the release, and the server does not start its worker until the release; other processes look again every 15 seconds.

## Chat platform installations (AP8.2)

The API binds one `CHAT_PLATFORMS` registry per server. Each installed connector registers its id, support flags, connector factory and a reader for the signed destination. Identity selects a connector at request time using that registry.

The API binds `OUTSIDE_TRANSPORT` to the webhook sender's guarded HTTPS connection for identity. It makes one request to a public address, limits each body to 64 KiB, and returns the status, response body and optional `retryAfterMs`. A redirect returns its status to the caller.

## Open

- Requests (AP3). A stage that nobody answered hands the request on with a new life, so a request with two stages can wait twice its life before it lapses. The alternative, one life shared by all stages, would lapse a request before the administrators ever saw it; the requirements say "within the request's life" and do not say which.
- Requests (AP3). A declined confirmation does not hold for later askings of the same act: the same call asks again, with a new request. A hold for some time would spare a person a looping agent's askings, and would keep a mistaken decline from being put right.
- Requests (AP3). A request of the kind `grant` is in the contract and the service, and nothing makes one yet: a call an app holds no item for is refused with `approve_yourself` and no request, and the person grants on the consent page. Making it a request needs the grant store to add an item on approval, which is identity's.
- Requests (AP3). No rule of the agent's policy says that it may be excepted or names an administrator (`AgentDecision.exception`), so no request for an exception is made outside the tests. The rule's side is Copilot's policy.
- Requests (AP3). A task's recheck that meets a rule which asks only since the task was queued fails the task with `approve_yourself` and no request: the input is not at hand there to fingerprint.
- Requests (AP3). A confirmation shows what the input names by the usual properties (`to`, `cc`, `bcc`, `recipients`, `attachments`, `guests`, `attendees`, `audience`, `expectedVersion`, `version`). An attachment whose version the input does not give is bound by its id alone: a capability that should bind the version must take it as input.
- Requests (AP3). The organization's administrators are found by `organization.member.list`, run as the workspace with an administrator's standing, since no port lists them. A port of the organization module would say it better.

- Service accounts have no delegation items or historical ACL snapshot. Their workers can repeat the resource and action pairs admitted at enqueue. Broader work would need a way to evaluate the account's ACLs as of enqueue time.
- A restricted item requires a selected act that reaches people and verified recipients named by the input. For event creation Calendar invites the supplied attendee IDs. A named audience must include each attendee, and an organization audience requires active non-guest membership for all of them. A room ID alone supplies no verified recipient list. Further recipient bindings belong to AP3.

- A cluster refuses a machine of a role that shares the stores unless they are PostgreSQL and an object store (N2); the design says it also needs the bus. Refusing a token for `api`, `collab` or `worker` while `WORKSPACE_BUS` is `memory` would add the bus to the cluster's view of its stores (`@open-workspace/core/cluster`, by addition) and to N2's tests, which join an `api` machine without one. Until then machines on the bus in memory share the database correctly and hear each other only through the outbox, and cached settings follow within 5 seconds (N3, to be settled with N5).
- The CI check job runs the bus's tests on Valkey 8 standalone. A Valkey in cluster mode needs a command a service container cannot be given (`--cluster-enabled yes`) and a step that assigns its slots; the tests run on one whenever `WORKSPACE_TEST_REDIS_CLUSTER_URL` names a node of it, and were run on Redis 7.0.15 in cluster mode by hand (N3).
- Presence uses each machine's clock for expiry, not the server's (rule 6 of the design's section 5 asks for the database's): presence is a hint, machines are kept in time by NTP, and the server's clock would need a script, which the stand-in does not run.
- Nothing caches permissions today: the authorization service asks its repository for every check. The topic `workspace.permissions` is there for the first copy that is kept (N3).
- Notices told after a commit rely on a transaction of the configuration's own waiting for the one the change was made in, as the events' listeners rely on one of the outbox's own. With a lock per store (N6) both still hold on PostgreSQL: a statement of the configuration inside another store's transaction takes the configuration's lock shared, which a transaction of its own waits for, and the outbox locks each event it publishes until its transaction ends, which a reader of that event waits for ([database design](../database/DESIGN.md#how-it-works)). An empty transaction of the configuration's own waits only for transactions that wrote settings, which is what it needs.
- Presence has no user yet: chat's and the calls' presence are N4's and later packages'. A removed machine still learns of its removal from its heartbeat, within ten seconds, and answers 503 until then only once it knows; the gateway leaves it out at its next reload and sends a 503 on to another process. Hearing `workspace.cluster.node.removed` on the bus would stop it at once, and waits for the bus on the Redis protocol (N3).
- A process that runs `api` or `collab` apart starts every module, and only refuses the requests its roles are not sent (421). Each process has its own container (DI-04); a `collab` process that loads only Office and what it needs would be lighter, and is left until a deployment's measurements ask (design, "Open").
- Two roles of one machine in two processes keep one row in the roster: the machine is reachable while any of them beats. Which roles are running is told by the routes, not by the machine's row; the worker's processes do not appear there, since they take work rather than being sent it.
- The gateway learns of a process that crashed from refused connections, at once, and from the roster after thirty seconds. Its own pair of machines behind a virtual address or DNS, and its TLS certificate's renewal, are the operator's (N7).

- The cluster (N2). A machine joins at the workspace's own address (`/workspace-api/cluster/join`), not at the control listener: behind a load balancer only that address is reached. The token's secret is never sent (an HMAC of the request proves it), and the answer is signed by the authority and sealed to a key of the machine's, so a machine in the middle can neither pose as the cluster nor read the configuration, over HTTPS or not. The design says the machine checks the authority over HTTPS; this checks it on the answer instead. To be confirmed by the owner
- The cluster's version and features follow the machine that runs alone, so that one machine upgraded carries its cluster; with other machines running, a machine of another version is refused until N7's one-at-a-time upgrade says how versions N and N+1 run side by side
- A machine without the stores (media, recorder, speech) learns which callers to take with each heartbeat, so one removed is refused by it within ten seconds; the machines with the stores refuse it at once. Telling them at once is the bus's (N3)
- Removing a machine does not change the database's or the object store's credentials it was given: rotating them is an operator's step until secrets are rotated from Admin (N7)
- The journal's listener is best effort, as `Events.listen` is: an entry for an event committed just before the process ends is lost. Reading the outbox for revocations not yet journaled would close it (EN3).
- Several machines write one journal from one sequence only when one of them writes it: the numbering is the writer's. With several API machines (N3) the journal needs a writer of its own or a sequence in the database (EN3).
- A restore applies revocations again but not grants given after them: a share taken back and given again after the backup stays taken back until someone gives it again. Journaling grants as well would restore them exactly; decision 0045 asks for revocations only (EN3).
- While held, a person who is not one of the deployment's administrators sees the sign-in page and signing in lets them nowhere; the page does not yet say that the workspace is being restored (EN3).

- One question per principal and event goes to the authorization service; for a resource like a file, each resolves its placement again. A port that answers for one resource which of many principals may read it belongs to `modules/authorization` (decision 0037)

- Settled in W3: a small container of our own, not `redi` ([decision 0008](../../docs/decisions/0008-own-module-container.md))
- How a module that is installed but turned off for an organization keeps its capabilities in the catalog as `not_enabled` (W6)
- The cursor over the outbox follows its sequence. With PostgreSQL a transaction that commits after a later one may take a lower number; since N6 the outbox's `following` reads only below the number of every publisher still under way, so a cursor never steps past an event that may still commit ([database design](../database/DESIGN.md#how-it-works))
- A subscription narrowed to a folder takes what is about the folder and what names it in its data, such as the files made directly in it; what is made in a folder inside it does not name it. Narrowing to everything below a folder needs the authorization service to answer where a resource sits, which it does not offer other modules yet
