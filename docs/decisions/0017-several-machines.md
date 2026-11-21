# 0017 Several machines: roles, Redis, joining by token

Date: 2026-11-21. Status: accepted. Adds to [0004](0004-postgresql.md) and [0010](0010-postgresql-in-practice.md) for deployments on several machines, and to [0016](0016-heavy-work-optional-and-queued.md) for where its optional services run. The design is [design/cluster.md](../design/cluster.md). By [0019](0019-licenses.md), the Redis of item 2 is a server of the Redis protocol, Valkey by default, and the object store for one's own machines is SeaweedFS.

## Context

The owner of the project asked for deployment on several machines: calls, meetings, chat and the rest on machines of their own, a database that holds a company's use, consistency, scaling out, load balancing, and installation that stays simple, with npm, and machines that join each other with a token. The Univer Server SDK was named as the reference.

The requirements ask for it in parts: module boundaries and process boundaries are separate and parts scale on their own (ARC-01), each process has its own container (DI-04), collaboration is routed by document with leases and fencing (DOC-06, P1), upgrades are smooth (NFR-08). Today the workspace is one process on one machine. The Univer Server SDK runs collaboration on several nodes with PostgreSQL, an S3-compatible store and Redis for its pub/sub and session tickets, and keeps it correct through revisions and idempotent submissions in the database; a single-node license refuses the pub/sub.

The owner answered four questions on 2026-11-21.

## Decision

1. **One package, several roles.** `@open-workspace/server` runs the roles `api`, `collab` and `worker`; the optional services of decision 0016 run `media`, `recorder`, `speech` and `chat` from their own packages. A machine runs the roles it was given. `api` and `collab` stay together until a deployment needs them apart.
2. **A cluster needs PostgreSQL, an S3-compatible object store and Redis.** PostgreSQL with a standby and automatic failover holds everything authoritative; the object store holds bytes; Redis carries what is not authoritative between machines: the Univer SDK's pub/sub and session tickets, presence, cache invalidation, the live channel's fan-out. Redis is required in every cluster, as the Univer SDK's own cluster package uses it (the owner's choice over PostgreSQL alone); one machine needs none of it, and SQLite and the data directory stay for one machine only.
3. **Consistency by the database.** The database is the only truth; changes are conditional on revisions and idempotent; events leave through the outbox; whatever has one owner at a time holds a lease with an epoch; caches carry versions; leases use the database's clock; messages between machines are hints a client can recover without.
4. **Machines join by token.** `open-workspace init` makes a cluster with its certificate authority and secret key; a token, made in Admin › Cluster or on the command line, names the roles it allows, lives an hour and is used once by default, and carries the fingerprint of the cluster's certificate authority. `open-workspace join` checks that fingerprint, gets a certificate of its own, and receives the configuration its roles need and nothing more: a media machine gets no database credentials. Machines then talk over TLS with certificates on both sides; removing a machine revokes its certificate.
5. **npm and systemd first.** Every machine installs with npm and runs under systemd (`open-workspace service install`); the container image stays; a Kubernetes chart comes later.
6. **One company's cluster first.** A cluster of a few to some tens of machines, with no single point of failure, is built first. Cells, several clusters behind a global directory by organization, are designed and built later; no distributed SQL database is used.
7. **A Univer license for several nodes** for development and CI, which the owner provides, so that collaboration is tested on more than one node.

## Consequences

- Packages N1 to N9 join the roadmap: shared storage (W11's storage part brought forward), the cluster's basics and joining, the bus on Redis, collaboration on several nodes, the roles as processes, the database for a cluster, operations, Kubernetes, and cells.
- The one advisory lock that every write transaction on PostgreSQL takes ([decision 0010](0010-postgresql-in-practice.md)) stays correct on several machines but serializes them; N6 replaces it with locks per resource.
- Features and the version become the cluster's, kept in the database; `workspace.features.json` serves one machine.
- The live channel (K2) is built on the bus, and the queues (W14) on PostgreSQL, so that both work on several machines from their first day.
- The preparation gains Redis, an object store, PostgreSQL with a standby, a load balancer, the license for several nodes and the npm scope to publish under.
