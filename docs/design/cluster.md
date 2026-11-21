# Several machines: roles, joining, consistency and scale

Status: design, accepted as the target on 2026-11-21 ([decision 0017](../decisions/0017-several-machines.md)). Nothing of it is built: today the workspace is one process on one machine. Answers ARC-01, DI-04, DOC-06, NFR-03, NFR-04, NFR-06 and NFR-08 of the [requirements](../requirements.md), and the deployment side of [decision 0016](../decisions/0016-heavy-work-optional-and-queued.md).

The workspace runs on one machine or on many, from the same code and the same npm packages. On many, each machine runs one or more roles, a load balancer sits in front, and the machines share a PostgreSQL, an S3-compatible object store and a Redis. A new machine joins with a token. The design follows what the Univer Server SDK does for collaboration on several nodes, and applies the same rules to the rest of the workspace.

## 1. Tiers

| Tier | Machines | Stores | For |
| --- | --- | --- | --- |
| One machine | One process | SQLite or PostgreSQL, the data directory | A team, a trial, development. What exists today |
| One machine with services | The workspace and the optional services of decision 0016 beside it | The same | A team that wants calls, recordings or local speech |
| Cluster | Several machines, each with one or more roles, behind a load balancer | PostgreSQL with a standby, S3-compatible storage, Redis | One company, with no single point of failure. The first target |
| Cells | Several clusters, each serving a set of organizations, with a global directory in front | One cluster's stores per cell | Many organizations, several regions. Designed here, built later |

SQLite and the data directory serve one machine only. A cluster needs PostgreSQL, the object store and Redis, and refuses to start a second machine without them.

## 2. Roles

One server package, `@open-workspace/server`, runs any of the workspace's roles; a machine runs the roles it was given, one process each. The optional services of decision 0016 are roles too, each from its own package.

| Role | Does | Keeps state | Scales by | Behind the load balancer |
| --- | --- | --- | --- | --- |
| `api` | The page, the HTTP API, MCP, sign-in, the gateway of call signaling, the live channel | None: sessions are in the database | Adding machines | Yes, any machine |
| `collab` | Univer collaboration: sessions, rooms, presence, submissions | None that is authoritative: revisions are in the database | Adding machines | Yes; requests of one document best to one machine |
| `worker` | The queues of W14: conversion, covers, delivery of events, calls to speech and model services, recording's finishing | Claims on tasks, with leases | The length of the queues | No |
| `media` (optional) | Media of calls, mediasoup | Live rooms, which a lost machine loses | Rooms | No: clients reach the machine their call is placed on |
| `recorder` (optional) | Recording tracks of calls | Recordings in progress, written in segments | Recordings | No |
| `speech` (optional) | Local speech recognition | None | Requests | Its own, inside the cluster |
| `chat` (optional) | The Matrix homeserver of Chat | Its own store | One per organization | Yes, by organization |

At first `api` and `collab` run together, as today; they are separated when a deployment needs it, with no change to anything else. Each role's process has its own dependency injection container (DI-04).

## 3. What the machines share

| Store | Holds | Required in a cluster | Note |
| --- | --- | --- | --- |
| PostgreSQL 15 or later | Everything authoritative: the workspace's tables, the Univer SDK's collaboration and file tables, the tasks, the nodes | Yes | A primary with a standby and automatic failover: a managed database (RDS, Cloud SQL, PolarDB for PostgreSQL and the like) or Patroni |
| S3-compatible object store | The bytes of files, the Univer SDK's files and sheet blocks, recordings | Yes | MinIO for one's own machines; the SDK's `collaboration-file-blob-s3` and `collaboration-database-postgres-s3` |
| Redis 6.2 or later, 7 for Redis Cluster | Nothing authoritative: the bus between machines, the Univer SDK's pub/sub and session tickets, presence, cache invalidation, the fan-out of the live channel | Yes ([decision 0017](../decisions/0017-several-machines.md)) | A managed Redis or one of one's own; losing it never loses a committed change |
| A load balancer with TLS | The way in | Yes | nginx, Caddy, HAProxy or a cloud's; examples come with N7 |
| TURN | Media through networks that block it | With calls | As the requirements on calls say |

## 4. Consistency

The rules every role follows, taken from how the Univer Server SDK keeps collaboration correct on several nodes:

1. **The database is the only truth.** A change is a transaction in PostgreSQL. What a machine holds in memory is a copy that may be dropped at any time.
2. **Conditional writes.** A change names the revision it was made from and is refused when the resource has moved on; a submission carries an idempotency key, so a retry, a second delivery or a second machine never applies it twice.
3. **Events after commit.** An event is written to the outbox in the same transaction as the change and delivered at least once; consumers remove duplicates (EVT-01, EVT-02).
4. **One owner, with a lease and an epoch.** What may have only one owner at a time, the media of a call, a claimed task, the running of migrations, the homeserver of an organization, is held by a lease in the database with an increasing epoch. Every operation carries the epoch, and one from an older epoch is refused, so a machine that was cut off and comes back cannot act on what has moved on.
5. **Caches carry versions.** A cached setting, permission or catalog page names the version it was read at. Redis tells the other machines when something changes; a message that is lost only delays an update until the version is checked again, it never makes one wrong.
6. **The database's clock.** Leases, expiries and ordering use the database's time, not each machine's.
7. **Messages on the bus are hints.** Broadcasts may be lost or repeated. A client that missed something asks for what changed since its last revision, as the Univer SDK's clients do.

## 5. Collaboration on several machines

The Univer Server SDK supports it directly; the README of `@univerjs-pro/collaboration-endpoint` 1.5.2, under "Multiple nodes", says how:

- Every `collab` machine gives its `UniverCollabEndpoint` the same pub/sub and a shared session-ticket store, `RedisPubSubAdapter` and `RedisSessionTicketStore` from `@univerjs-pro/collaboration-cluster-redis`. A request may then reach any machine, and machines may be added or removed at any time.
- The order of changes is the revisions in PostgreSQL; submissions are idempotent by `sid` and `reqId`. A broadcast that does not arrive is recovered by the client from the missing changesets.
- The load balancer sends the requests of one document to one machine by consistent hashing on the unit id in the path, which the SDK recommends for speed, and correctness does not need.
- A submission made by a background task on a `worker` machine commits correctly; the clients see it through the missing changesets, and through the bus once the worker publishes it.
- Several machines need a Univer license for several nodes: with a single-node license, the endpoint refuses the pub/sub. The owner provides one for development and CI.

## 6. Calls, queues and events on several machines

- **Calls.** The control plane in `api` places each call on a `media` machine by its load, through the room binding with its lease and epoch ([requirements on calls](../requirements-rtc-meet.md), RTC-019, RTC-032). Clients reach that machine at its announced address, never through the load balancer. A lost media machine means a new epoch and media negotiated again.
- **Queues.** Tasks live in PostgreSQL; a worker claims one with `FOR UPDATE SKIP LOCKED` and a lease it renews while it works. A worker that dies lets its lease lapse and another takes the task again; the task's idempotency keeps its artifact from being made twice (W14).
- **Events and the live channel.** The outbox is delivered by workers; the live channel's connections are on `api` machines, and a change reaches the right ones through Redis.

## 7. Installing and joining

Everything installs with npm; nothing but the shared stores needs another installer.

```text
# The first machine
npm install -g @open-workspace/server
open-workspace init --url https://work.example.com \
  --database postgres://… --objects s3://… --redis redis://…
#   makes the cluster: its id and certificate authority, the secret key, the first administrator,
#   the schema; prints the address of Admin › Cluster

# A token for a new machine, in Admin › Cluster or here
open-workspace token create --roles worker --expires 1h
#   owj_<cluster id>.<secret>.<fingerprint of the cluster's certificate authority>, shown once

# The new machine
npm install -g @open-workspace/server       # or the optional service's own package
open-workspace join https://work.example.com --token owj_…
open-workspace service install               # a systemd unit, started at boot
```

**What joining does.**

1. The new machine connects to the cluster's join endpoint over HTTPS and checks the certificate authority against the fingerprint in the token, so a machine in the middle cannot pose as the cluster.
2. It makes its own key pair and presents the token with a certificate request. The cluster checks the token: unused, not expired, for these roles. A token is used once by default, lives an hour by default, and names the roles it allows.
3. The cluster signs the machine's certificate, records the machine in its table of nodes, and returns the configuration its roles need and nothing more (below). From then on the machines speak to each other over TLS with both sides' certificates, and the token is spent.
4. The machine checks that it runs the cluster's version and has the features the cluster uses, starts its roles, and reports a heartbeat. Admin › Cluster lists every machine: roles, version, address, heartbeat, load.
5. Removing a machine, from Admin or with `open-workspace node remove`, revokes its certificate; the others refuse it at once. `open-workspace leave` drains its roles first.

**Least privilege per role.**

| Role | Receives |
| --- | --- |
| `api`, `collab`, `worker` | The database's address and credentials, the object store's, Redis's, the secret key, the Univer license of the deployment |
| `media` | The cluster's address for its control RPC, its own certificate, the TURN secret. No database, no object store, no secret key |
| `recorder` | Its control RPC, and write access to recordings in the object store only |
| `speech` | Nothing of the cluster's: it only answers requests from the cluster's machines |
| `chat` | Its organization's homeserver settings and its own store |

The configuration a machine receives is kept in a file only its user can read. Secrets are rotated from Admin, and the machines receive the new ones through the same channel. Every join, removal and rotation is audited.

**One version, one set of features.** The cluster keeps its version and its features in the database. `workspace.features.json` serves one machine; in a cluster the features are the cluster's, chosen in Admin, and a machine that does not match is refused with the reason.

## 8. Load balancing and scale

| Role | Load balancing | Signals to add a machine |
| --- | --- | --- |
| `api` | Round robin; health from `/workspace-api/health/ready`, which turns false while a machine drains | Latency, CPU |
| `collab` | Consistent hashing on the unit id; WebSocket upgrades kept on the machine they reached | Rooms, submissions per second, CPU |
| `worker` | None: workers pull | Length and waiting time of the queues |
| `media` | None: the control plane places calls | Consumers per worker, CPU, egress |
| `recorder`, `speech` | None: the queues and the control plane hand out work | Their queues |

A machine stops gracefully: readiness turns false, the load balancer stops sending, work in hand finishes or its lease is released, and the process exits. Kubernetes' autoscaling can use the same signals once the chart exists (N8).

## 9. Upgrades without downtime

- Machines are upgraded one at a time; for a while version N and N+1 run side by side, and the protocols between them, the database included, are compatible across one version.
- A schema change is made in two releases: first add what is new while the old still works, later remove the old once no N-1 machine is left. The migrations run once, on one machine, under the lock that exists today.
- `open-workspace upgrade` upgrades a machine: drain, install the new version, run its checks, start, rejoin.

## 10. The database for a company

- **High availability.** A primary with a synchronous or asynchronous standby and automatic failover, managed or by Patroni. During a failover writes wait and resume; the leases' epochs keep a machine that kept writing to the old primary from doing harm.
- **Read replicas** take only reads that may be a little late: search, reports, listings a person did not just change. A person always reads their own writes from the primary.
- **Locks.** Today every write transaction on PostgreSQL takes one advisory lock ([decision 0010](../decisions/0010-postgresql-in-practice.md)): still correct with several machines, but one at a time. Package N6 replaces it with locks per resource, keeping the transaction rules' tests.
- **Connections.** Each machine keeps a bounded pool and holds no state on a connection between transactions, so a pooler such as PgBouncer can sit in front.
- **Backups.** Point-in-time recovery of PostgreSQL and versioning of the object store, restored together and rehearsed (NFR-04). Redis needs no backup.
- **No distributed database.** Beyond one primary, the workspace grows by cells, not by a distributed SQL engine: the Univer SDK's tables are not divided by organization, and every cell stays an ordinary PostgreSQL.

## 11. Cells, later

A cell is a whole cluster serving a set of organizations. A small global directory knows which cell holds each organization and sends its requests and its links there; moving an organization between cells is the region move of G9. A cell is also where a region's data stays (GLB-055 to GLB-058). It is built when one cluster is not enough, or when a deployment serves several regions.

## 12. When something fails

| Fails | What happens | Recovers by |
| --- | --- | --- |
| An `api` machine | The load balancer stops sending to it; its WebSockets reconnect elsewhere | Nothing more |
| A `collab` machine | Its sessions reconnect to another; nothing committed is lost | Clients fetch missing changesets |
| A `worker` | Its leases lapse; other workers take its tasks | Idempotent tasks |
| A `media` machine | Its calls are interrupted and shown as reconnecting | A new epoch and new media elsewhere |
| Redis | New collaboration sessions are refused with a retryable 503, as the SDK does; broadcasts and cache notices stop; nothing committed is lost | Redis back; clients catch up by revision |
| The PostgreSQL primary | Writes wait during the failover | The standby takes over |
| The object store | Uploads, downloads and conversions fail with `unavailable`; editing goes on | The store back; queued work resumes |

## 13. What ties today's code to one machine

| Today | Package that changes it |
| --- | --- |
| The bytes of files in the data directory | N1: `BlobStorage` on an S3-compatible store, W11's storage part brought forward, and the SDK's S3 adapters |
| Collaboration without pub/sub, on a single-node license | N4, with the owner's license |
| One advisory lock for every write transaction on PostgreSQL | N6 |
| The secret key kept in the data directory when not set | N2: the cluster's key, given at joining |
| Conversion and covers in the API process | T5 and W14 |
| Features chosen per machine in `workspace.features.json` | N2: the cluster's features in the database |
| Caches of settings that only their own process clears | N3 |
| One process for every role | N5 |

## 14. Packages and acceptance

The packages are N1 to N9 in the [roadmap](../roadmap.md#several-machines). A package passes the scenarios below that name it.

| Id | Scenario | What must be observed | Package |
| --- | --- | --- | --- |
| CL-01 | Three machines joined by tokens: `api` and `collab` on two, `worker` on the third; three people edit one sheet; one `api` machine is stopped | Editing goes on; nothing confirmed is lost; the stopped machine leaves Admin's list as unreachable | N2, N4, N5 |
| CL-02 | A token used twice, after it expired, for a role it does not name, or presented to a cluster whose fingerprint differs | Each refused with the reason, and audited | N2 |
| CL-03 | A `media` machine joins | It receives no database, object store or secret key; a call through it works | N2 |
| CL-04 | A machine is removed while it runs | The others refuse it at once; its tasks are taken by others | N2, N5 |
| CL-05 | Every machine is upgraded one at a time while people edit and tasks run | No request fails that a retry does not fix; nothing is lost or done twice | N6, N7 |
| CL-06 | Redis is stopped and started again | New collaboration sessions get a retryable 503; nothing committed is lost; clients catch up after | N3, N4 |
| CL-07 | The PostgreSQL primary fails over | Writes wait and resume; no machine writes with an old epoch | N6 |
| CL-08 | A machine of another version, or with other features, tries to join | Refused with the reason | N2 |
| CL-09 | `api` machines go from two to four under load | Throughput rises; signed-in people stay signed in | N5, N7 |
| CL-10 | A worker is killed while it runs a conversion and a transcription | Both are done once by another worker | N5, W14 |

## Open

- Whether `api` and `collab` stay one role by default in a cluster, or are split from the start. Proposal: one, until a deployment's measurements ask.
- Which load balancers get example configurations first. Proposal: nginx and Caddy, and HAProxy for consistent hashing.
- The npm scope to publish under: `@open-workspace` is free of packages today; the owner claims it, or names another.
