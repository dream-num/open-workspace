# Several machines: roles, joining, consistency and scale

Status: the [deployment profiles](#1-tiers) use the same modules. The [implementation and acceptance plan](../roadmap.md#deployment-qualification) separates current paths from the work to qualify them. See [decision 0017](../decisions/0017-several-machines.md). Answers ARC-01, DI-04, DOC-06, NFR-03, NFR-04, NFR-06 and NFR-08 of the [requirements](../requirements.md), and the deployment side of [decision 0016](../decisions/0016-heavy-work-optional-and-queued.md).

The workspace runs on one machine or on many, from the same code and the same npm packages. On many, each machine runs one or more roles, a load balancer sits in front, and the machines share a PostgreSQL, an S3-compatible object store and a bus that speaks the Redis protocol, operator-provided Redis for new deployments ([decision 0101](../decisions/0101-chat-live-delivery.md)). A new machine joins with a token. The design follows what the Univer Server SDK does for collaboration on several nodes, and applies the same rules to the rest of the workspace.

## 1. Tiers

| Tier | Machines | Stores | For |
| --- | --- | --- | --- |
| Personal | One OWS process, embedded tasks | SQLite, local files by default, in-memory bus | A household, NAS or trial |
| Team | One OWS process, embedded tasks | PostgreSQL 15+, local files or S3, in-memory bus | A company starting with Office or planning to add machines |
| Cluster | One ingress, multiple role processes | Shared PostgreSQL, S3-compatible objects and a shared Redis bus | Separate resource budgets or rolling maintenance. Qualify failover separately |

These are deployment choices, not feature editions. Every profile can add optional services such as media or an external inference endpoint. A service without store access does not by itself require moving data. A second store-holding member does. A Redis endpoint is sufficient. Redis Cluster is optional. Cells remain a future design.

**Ownership and recovery.** Route ordinary requests to available APIs, collaborative changes by document, buffered Chat writes by conversation and media by call. A worker claims durable work by lease. Bound queues independently of request processing. Commit business changes with their outbox, acknowledge after commit and fence stale owners. A shared notification can narrow the work but cannot grant access. Validate permission revisions on the primary and recheck delivery. Reserve capacity for interactive writes and media renewal before increasing conversion, indexing or inference parallelism.

**Migration.** Stop all writers, verify an encrypted backup and prove a restore before cutover. Use one inventory of managed object areas for both copy paths, including inactive apps. Verify existing objects on retry. Keep SDK file keys under the Univer prefix. The external revocation journal and independent mail store have their own recovery procedures. A populated native Office store requires the SDK transfer hooks. Without them refuse before copying or changing the target. Move SQLite only into an empty PostgreSQL database. Even an earlier copy with the same installation ID can be stale. Keep that copy for recovery and retry into a fresh target. An installation already on PostgreSQL keeps its database and existing block format. After new writes restore bytes and records from the same point and replay revocations.

**Current limits.** Keep one presenting API with the collaboration entry that checks temporary access until handoff and revocation are qualified. Multiple collaboration nodes require SDK entitlement. A peer that sees a slide has no authority to grant file access. One media pair puts all browser subscriptions on one edge. Voice handoff may buffer audio in the database. A queued request with a local model callback must still execute where the callback exists. Do not infer isolation or capacity from a role name alone.

A joining member keeps the shared Redis addresses and S3 location in its node file. Credentials may rotate. Changing the location on just one member is refused at startup. A failed first installation releases its new roster entry so the operator can retry the same name.

For embedded workers, event delivery and indexing each adapt new leases to the spare connections in the local API pool. A queue keeps one slot for progress under pressure. This is a local scheduling hint, not a reservation across processes. Budget dedicated workers and all API pools together on the primary.

## 2. One machine, one command

Today a machine runs the workspace from a copy of the repository: `pnpm install`, `pnpm build`, then `pnpm serve` with `WORKSPACE_WEB_ROOT`, or the container image built from the repository ([installation](../guides/installation.md)). Package N0 makes it one command, with Node 24 as the only thing to have installed:

```text
npx @open-workspace/server
#   or: npm install -g @open-workspace/server && openworkspace start
```

- It starts every core role in one process on port 3010, with SQLite and a data directory of its own, makes the secret key, and prints the address and a link, usable once, that makes the first administrator (ENV-05). The published package carries the built page, so nothing is built on the machine.
- `openworkspace service install` starts it at boot: systemd on Linux, launchd on macOS.
- `openworkspace add media` (or `recorder`, `speech`, `chat`) installs that optional service's package and runs it beside the workspace, joined to it by the same mechanism as a second machine, with a token the command makes and spends itself.
- `openworkspace upgrade` installs the newer version and restarts; `openworkspace license set` adds a deployment's Univer license, without which the free tier's limits apply.
- The container image is published too, for machines without Node: `docker run -p 3010:3010 -v workspace:/data <image>`, and `docker compose --profile media up` with the optional services.
- When one machine is no longer enough, `openworkspace cluster enable --database postgres://… --bus redis://… --objects s3://…` moves SQLite to PostgreSQL (the move exists: `pnpm db:move`) and the bytes to the object store, and makes this machine the cluster's first; tokens bring the next ones. It runs with the server stopped, and `--check` only checks the stores; the capability `workspace.cluster.enable` asks the running server instead, which checks at once and moves as it next starts, before it opens anything. The settings of the stores go into the node file, beneath the environment, which must not set other stores itself. Both commands refuse a populated native store with the SDK in the default installation. The [private SDK transfer qualification](../../apps/server/PLAN.md) covers opening existing files on the second machine after conversion.

## 3. Roles

One server package, `@open-workspace/server`, runs any of the workspace's roles; a machine runs the roles it was given, one process each. The optional services of decision 0016 are roles too, each from its own package.

| Role | Does | Keeps state | Scales by | Behind the load balancer |
| --- | --- | --- | --- | --- |
| `api` | The page, the HTTP API, MCP, sign-in, the gateway of call signaling, the live channel | None: sessions are in the database | Adding machines | Yes, any machine |
| `live` (optional) | WebSocket upgrades on `/workspace-api/live` for every module | Local connections and bounded delivery queues | Concurrent connections and fan-out | Yes, with API fallback |
| `collab` | Univer collaboration: sessions, rooms, presence, submissions | None that is authoritative: revisions are in the database | Adding machines | Yes; requests of one document best to one machine |
| `worker` | The queues of W14: conversion, covers, delivery of events, calls to speech and model services, recording's finishing | Claims on tasks, with leases | The length of the queues | No |
| `media` (optional) | Media of calls, mediasoup | Live rooms, which a lost machine loses | Rooms | No: clients reach the machine their call is placed on |
| `recorder` (optional) | Recording tracks of calls | Recordings in progress, written in segments | Recordings | No |
| `speech` (optional) | Local speech recognition | None | Requests | Its own, inside the cluster |
| `chat` (optional) | The Matrix homeserver of Chat | Its own store | One per organization | Yes, by organization |
| `gateway` | The way in: TLS, and every request sent to a machine that runs its role, from the roster (section 9) | None | Two or more, behind a virtual address or DNS | It is the load balancer, unless the company brings its own |

At first `api` and `collab` run together, as today; they are separated when a deployment needs it, with no change to anything else. Each role's process has its own dependency injection container (DI-04).

A dedicated `live` process runs the same module policies and session checks as the API. It accepts health checks and the exact live path. The `chat` role continues to mean the optional Matrix service. The API retains live support for rolling upgrades and fallback. A new route changes only new connections. Existing sockets stay on their process until they reconnect. The shared event channel also feeds non-socket listeners. Recipient hints narrow work locally and every delivery still checks current access. Each publishing process suppresses only its own echo, including when several processes share a machine identity.

Chat charges a sender's rolling allowance to the workspace and person across API processes on the shared Redis bus. The normal one-machine installation keeps its in-process limit. A shared bus failure refuses a new admission. Restore the bus before retrying. A Redis restart without persistence may reset this transient allowance. Keep machine clocks synchronized.

## 4. What the machines share

| Store | Holds | Required in a cluster | Note |
| --- | --- | --- | --- |
| PostgreSQL 15 or later | Everything authoritative: the workspace's tables, the Univer SDK's collaboration and file tables, the tasks, the nodes | Yes | A primary with a standby and automatic failover: a managed database (RDS, Cloud SQL, PolarDB for PostgreSQL and the like) or Patroni |
| S3-compatible object store | The bytes of files, the Univer SDK's files and sheet blocks, recordings | Yes | A cloud store, or SeaweedFS (Apache-2.0) on one's own machines, Ceph's object gateway for large ones ([decision 0019](../decisions/0019-licenses.md)); the SDK's `collaboration-file-blob-s3` and `collaboration-database-postgres-s3` |
| The bus uses operator-provided Redis (tested with 7.2) or compatible Valkey 7.2 or later. Cluster mode needs sharded Pub/Sub | Nothing authoritative: the bus between machines, the Univer SDK's pub/sub and session tickets, presence, cache invalidation, the fan-out of the live channel | Yes ([decision 0017](../decisions/0017-several-machines.md)) | Valkey of one's own or a managed one ([decision 0019](../decisions/0019-licenses.md)); Redis itself works over the protocol and is never shipped. Its cluster mode for large deployments. Losing it never loses a committed change |
| A load balancer with TLS | The way in | Yes | nginx, Caddy, HAProxy or a cloud's; examples come with N7 |
| TURN | Media through networks that block it | With calls | As the requirements on calls say |

## 5. Consistency

The rules every role follows, taken from how the Univer Server SDK keeps collaboration correct on several nodes:

1. **The database is the only truth.** A change is a transaction in PostgreSQL. What a machine holds in memory is a copy that may be dropped at any time.
2. **Conditional writes.** A change names the revision it was made from and is refused when the resource has moved on; a submission carries an idempotency key, so a retry, a second delivery or a second machine never applies it twice.
3. **Events after commit.** An event is written to the outbox in the same transaction as the change and delivered at least once; consumers remove duplicates (EVT-01, EVT-02).
4. **One owner, with a lease and an epoch.** What may have only one owner at a time, the media of a call, a claimed task, the running of migrations, the homeserver of an organization, is held by a lease in the database with an increasing epoch. Every operation carries the epoch, and one from an older epoch is refused, so a machine that was cut off and comes back cannot act on what has moved on.
5. **Caches carry versions.** A cached setting, permission or catalog page names the version it was read at. The bus tells the other machines when something changes; a message that is lost only delays an update until the version is checked again, it never makes one wrong.
6. **The database's clock.** Leases, expiries and ordering use the database's time, not each machine's.
7. **Messages on the bus are hints.** Broadcasts may be lost or repeated. A client that missed something asks for what changed since its last revision, as the Univer SDK's clients do.

For authorization, each API or Live process validates retained grants, settings and active roles against [transactional revisions](../decisions/0114-authorization-revisions.md) on the primary on every lookup. A bus notice alone cannot justify access. Configuration and identity lookups can share a pending statement. After it starts, a later request must issue a fresh read. The final decision remains local to the caller and action. See [0113](../decisions/0113-shared-authorization-inputs.md).

## 6. Collaboration on several machines

The Univer Server SDK supports it directly; the README of `@univerjs-pro/collaboration-endpoint` 1.5.2, under "Multiple nodes", says how:

- Every `collab` machine gives its `UniverCollabEndpoint` the same pub/sub and a shared session-ticket store, `RedisPubSubAdapter` and `RedisSessionTicketStore` from `@univerjs-pro/collaboration-cluster-redis`. A request may then reach any machine, and machines may be added or removed at any time.
- The order of changes is the revisions in PostgreSQL; submissions are idempotent by `sid` and `reqId`. A broadcast that does not arrive is recovered by the client from the missing changesets.
- The load balancer sends the requests of one document to one machine by consistent hashing on the unit id in the path, which the SDK recommends for speed, and correctness does not need.
- A submission made by a background task on a `worker` machine commits correctly; the clients see it through the missing changesets, and through the bus once the worker publishes it.
- Several machines need a Univer license for several nodes: with a single-node license, the endpoint refuses the pub/sub. The owner provides one for development and CI.

## 7. Calls, queues and events on several machines

- **Calls.** The control plane in `api` places each call on a `media` machine by its load, through the room binding with its lease and epoch ([requirements on calls](../requirements-rtc-meet.md), RTC-019, RTC-032). Clients reach that machine at its announced address, never through the load balancer. A lost media machine means a new epoch and media negotiated again.
- **Queues.** Tasks live in PostgreSQL; a worker claims one with `FOR UPDATE SKIP LOCKED` and a lease it renews while it works. A worker that dies lets its lease lapse and another takes the task again; the task's idempotency keeps its artifact from being made twice (W14).
- **Events and the live channel.** The outbox is delivered by workers; the live channel's connections are on `api` machines, and a change reaches the right ones through the bus.

## 8. Installing and joining

Everything installs with npm; nothing but the shared stores needs another installer.

```text
# The first machine
npm install -g @open-workspace/server
openworkspace init --url https://work.example.com \
  --database postgres://… --objects s3://… --bus redis://…
#   makes the cluster: its id and certificate authority, the secret key, the first administrator,
#   the schema; prints the address of Admin › Cluster

# A token for a new machine, in Admin › Cluster or here
openworkspace token create --roles worker --expires 1h
#   owj_<cluster id>.<secret>.<fingerprint of the cluster's certificate authority>, shown once

# The new machine
npm install -g @open-workspace/server       # or the optional service's own package
openworkspace join https://work.example.com --token owj_…
openworkspace service install               # a systemd unit, started at boot
```

**What joining does.**

1. The new machine connects to the cluster's join endpoint over HTTPS and checks the certificate authority against the fingerprint in the token, so a machine in the middle cannot pose as the cluster.
2. It makes its own key pair and presents the token with a certificate request. The cluster checks the token: unused, not expired, for these roles. A token is used once by default, lives an hour by default, and names the roles it allows.
3. The cluster signs the machine's certificate, records the machine in its table of nodes, and returns the configuration its roles need and nothing more (below). From then on the machines speak to each other over TLS with both sides' certificates, and the token is spent.
4. The machine checks that it runs the cluster's version and has the features the cluster uses, starts its roles, and reports a heartbeat. Admin › Cluster lists every machine: roles, version, address, heartbeat, load.
5. Removing a machine, from Admin or with `openworkspace node remove`, revokes its certificate; the others refuse it at once. `openworkspace leave` drains its roles first.

**Least privilege per role.**

| Role | Receives |
| --- | --- |
| `api`, `collab`, `worker`, `live` | The database's address and credentials, the object store's, the bus's, the secret key, the Univer license of the deployment |
| `media` | The cluster's address for its control RPC, its own certificate, the TURN secret. No database, no object store, no secret key |
| `recorder` | Its control RPC, and write access to recordings in the object store only |
| `speech` | Nothing of the cluster's: it only answers requests from the cluster's machines |
| `chat` | Its organization's homeserver settings and its own store |

The configuration a machine receives is kept in a file only its user can read. Secrets are rotated from Admin, and the machines receive the new ones through the same channel. Every join, removal and rotation is audited.

**One version, one set of features.** The cluster keeps its version and its features in the database. `workspace.features.json` serves one machine; in a cluster the features are the cluster's, chosen in Admin, and a machine that does not match is refused with the reason.

## 9. How the machines find each other

Choosing a role is all a machine is told; everything else it finds through the cluster.

**The roster.** The cluster keeps a table of its nodes in PostgreSQL: each machine's id, roles, internal address, version, certificate, load and last heartbeat. A machine writes its row when it starts and a heartbeat every ten seconds; a machine silent for thirty is shown as unreachable and is given no new work. A machine that has no database credentials, `media`, `recorder`, `speech`, keeps its row through its control connection (below). Admin › Cluster is a view of the roster.

**Three kinds of link.**

1. **Shared stores.** `api`, `collab`, `worker` and `live` connect to the same PostgreSQL, bus and object store, given to them at joining. That alone links them: a file saved through one `api` is read through another; a task an `api` writes is claimed by a `worker`, which the bus wakes; a change a `worker` makes reaches the right `api`'s live channel through the bus.
2. **Control connections.** The optional services do not touch the stores. Each opens a connection to the cluster's address with its certificate, says which roles it runs, and keeps it open; the cluster records it in the roster. When an `api` needs one, a media machine for a call or a recorder, it picks one from the roster by load and calls it at its internal address, over TLS with certificates on both sides.
3. **The way in.** The `gateway` role reads the roster and sends requests to the machines that can answer: the page and the API round robin among `api` machines, live upgrades to their own pool when available with API backups, collaboration by consistent hashing on the unit id among `collab` machines, WebSocket upgrades kept where they land. It reloads the roster every few seconds and when the bus says it changed, and stops sending to a machine that drains or goes silent, so adding a machine needs no configuration. Two gateways behind a virtual address or a DNS name leave no single point of failure. A company that has its own load balancer runs `openworkspace lb nginx` (or `haproxy`, `caddy`) to print a configuration from the roster, again when machines change, or in a mode that keeps it current.

**One call, from end to end.** A person opens a meeting: the gateway sends the request to an `api`; the `api` reads the roster, places the call on the `media` machine with the most room, tells it to make the room over the control connection, and gives the browser that machine's address; the browser sends its media straight there. The meeting is recorded: the `api` asks a `recorder` from the roster; when the recording is ready, a task is written to PostgreSQL; a `worker` claims it and calls the speech service; the transcript is written back, and the bus tells the person's `api` to show it.

## 10. Load balancing and scale

| Role | Load balancing | Signals to add a machine |
| --- | --- | --- |
| `api` | Round robin; health from `/workspace-api/health/ready`, which turns false while a machine drains | Latency, CPU |
| `collab` | Consistent hashing on the unit id; WebSocket upgrades kept on the machine they reached | Rooms, submissions per second, CPU |
| `worker` | None: workers pull | Length and waiting time of the queues |
| `media` | None: the control plane places calls | Consumers per worker, CPU, egress |
| `recorder`, `speech` | None: the queues and the control plane hand out work | Their queues |

A machine stops gracefully: readiness turns false, the load balancer stops sending, work in hand finishes or its lease is released, and the process exits. Kubernetes' autoscaling can use the same signals once the chart exists (N8).

## 11. Upgrades without downtime

- Machines are upgraded one at a time; for a while version N and N+1 run side by side, and the protocols between them, the database included, are compatible across one version.
- A schema change is made in two releases: first add what is new while the old still works, later remove the old once no N-1 machine is left. The migrations run once, on one machine, under the lock that exists today.
- `openworkspace upgrade` upgrades a machine: drain, install the new version, run its checks, start, rejoin.

## 12. The database for a company

- **High availability.** A primary with a synchronous or asynchronous standby and automatic failover, managed or by Patroni. During a failover writes wait and resume; the leases' epochs keep a machine that kept writing to the old primary from doing harm.
- **Read replicas** take only reads that may be a little late: search, reports, listings a person did not just change. A person always reads their own writes from the primary.
- **Locks.** Today every write transaction on PostgreSQL takes one advisory lock ([decision 0010](../decisions/0010-postgresql-in-practice.md)): still correct with several machines, but one at a time. Package N6 replaces it with locks per resource, keeping the transaction rules' tests.
- **Connections.** Each machine keeps a bounded pool and holds no state on a connection between transactions, so a pooler such as PgBouncer can sit in front.
- **Backups.** Point-in-time recovery of PostgreSQL and versioning of the object store, restored together and rehearsed (NFR-04). The bus needs no backup.
- **No distributed database.** Beyond one primary, the workspace grows by cells, not by a distributed SQL engine: the Univer SDK's tables are not divided by organization, and every cell stays an ordinary PostgreSQL.

## 13. Cells, later

A cell is a whole cluster serving a set of organizations. A small global directory knows which cell holds each organization and sends its requests and its links there; moving an organization between cells is the region move of G9. A cell is also where a region's data stays (GLB-055 to GLB-058). It is built when one cluster is not enough, or when a deployment serves several regions.

## 14. When something fails

| Fails | What happens | Recovers by |
| --- | --- | --- |
| An `api` machine | The load balancer stops sending to it; its WebSockets reconnect elsewhere | Nothing more |
| A `collab` machine | Its sessions reconnect to another; nothing committed is lost | Clients fetch missing changesets |
| A `worker` | Its leases lapse; other workers take its tasks | Idempotent tasks |
| A `media` machine | Its calls are interrupted and shown as reconnecting | A new epoch and new media elsewhere |
| The bus | New collaboration sessions are refused with a retryable 503, as the SDK does; broadcasts and cache notices stop; nothing committed is lost | The bus back; clients catch up by revision |
| The PostgreSQL primary | Writes wait during the failover | The standby takes over |
| The object store | Uploads, downloads and conversions fail with `unavailable`; editing goes on | The store back; queued work resumes |

## 15. What ties today's code to one machine

N1 lets Drive and Office use an S3-compatible store for file bytes. A fresh PostgreSQL collaboration database can also keep sheet blocks there. The [installation guide](../guides/installation.md#choosing-file-storage) covers the choice and upgrades. A cluster also needs the changes below.

| Today | Package that changes it |
| --- | --- |
| Collaboration without pub/sub, on a single-node license | N4: the SDK's pub/sub and session tickets on the bus (`modules/office/server/cluster.ts`), taken by the SDK with a license for several nodes; with the development license, for one node, sessions share tickets and the gateway keeps each document on one process. Waits on the owner's license |
| One advisory lock for every write transaction on PostgreSQL | N6 |
| The secret key kept in the data directory when not set | N2: the cluster's key, given at joining |
| Conversion and covers in the API process | T5 and W14 |
| Features chosen per machine in `workspace.features.json` | N2: the cluster's features in the database |
| Caches of settings that only their own process clears | N3: done. Notices on the bus drop every machine's copy; the bus is the Redis-compatible service `WORKSPACE_BUS` names |
| The live channel told of events committed in its own process only; others reach a client when it reconnects, from the outbox | N3: done. Committed events are relayed on the bus, and the live channel catches up from the outbox when the bus comes back (CL-06) |
| One process for every role | N5 |

## 16. Packages and acceptance

The packages are N1 to N9 in the [roadmap](../roadmap.md#several-machines). A package passes the scenarios below that name it.

| Id | Scenario | What must be observed | Package |
| --- | --- | --- | --- |
| CL-01 | Three machines joined by tokens: `api` and `collab` on two, `worker` on the third; three people edit one sheet; one `api` machine is stopped | Editing goes on; nothing confirmed is lost; the stopped machine leaves Admin's list as unreachable | N2, N4, N5 |
| CL-02 | A token used twice, after it expired, for a role it does not name, or presented to a cluster whose fingerprint differs | Each refused with the reason, and audited | N2 |
| CL-03 | A `media` machine joins | It receives no database, object store or secret key; a call through it works | N2 |
| CL-04 | A machine is removed while it runs | The others refuse it at once; its tasks are taken by others | N2, N5 |
| CL-05 | Every machine is upgraded one at a time while people edit and tasks run | No request fails that a retry does not fix; nothing is lost or done twice | N6, N7 |
| CL-06 | The bus is stopped and started again | New collaboration sessions get a retryable 503; nothing committed is lost; clients catch up after | N3, N4 |
| CL-07 | The PostgreSQL primary fails over | Writes wait and resume; no machine writes with an old epoch | N6 |
| CL-08 | A machine of another version, or with other features, tries to join | Refused with the reason | N2 |
| CL-09 | `api` machines go from two to four under load | Throughput rises; signed-in people stay signed in | N5, N7 |
| CL-10 | A worker is killed while it runs a conversion and a transcription | Both are done once by another worker | N5, W14 |
| CL-11 | On a machine with only Node 24, `npx @open-workspace/server`, then the printed link | The workspace opens in the browser; the link makes the first administrator once; `service install` brings it back after a restart | N0 |
| CL-12 | An `api` machine joins while people work, then another is removed | The gateway sends to the new one within ten seconds and stops sending to the removed one, with no configuration and no failed request a retry does not fix | N2, N5 |
| CL-13 | One machine with SQLite becomes a cluster's first with `cluster enable`, and a second joins | Every file, setting and account is there; editing works across both | N0, N1, N2 |

## Open

- Whether `api` and `collab` stay one role by default in a cluster, or are split from the start. Proposal: one, until a deployment's measurements ask.
- Which load balancers get printed configurations first. Proposal: nginx and HAProxy, which both hash consistently, then Caddy.
- Whether the gateway is the default way in of a cluster, or a company's own load balancer is. Proposal: the gateway, so that a cluster needs no configuration; the printed configurations for those who have their own.
- The npm scope to publish under: `@open-workspace` is free of packages today; the owner claims it, or names another.
