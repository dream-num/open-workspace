# 0113 Share authorization inputs across workspace modules

Date 2026-12-13. Proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359), discuss stage. Covers AUTH-02, AUTH-03, AUTH-06, AUTH-09 and CHAT-031. Extends the reader path in [0112](0112-chat-reader-rules-and-write-batches.md). The digest check is superseded by [0114](0114-authorization-revisions.md).

## Context

A file listing, a Sites read and a Chat delivery can each need grants and resource settings. A parent grant can affect every child on one page. Two people who see the same resource can have different memberships, policy limits or agent delegations. A subject losing membership need not change any grant row. An API can also miss a Redis notice.

## Decision

Keep the module resolver, the authorization service and the database adapter separate. A module supplies current placements and its own visibility rules. The authorization service asks for the resources and their ancestors together. An optional repository operation reads their grants and settings. The service still evaluates the action for each caller with current subjects, policy, boundaries, restrictions and agent limits. Creator defaults and their removals keep their existing checks. A live delivery keeps its final check.

| Input | Where reuse ends | What establishes freshness |
| --- | --- | --- |
| Signed-in person's active memberships | The current identity lookup | The next lookup reads current identity and membership inputs |
| Independent configuration points and scope lists | The start of one primary statement | Each subsequent read forms a new batch. Membership-dependent snapshots keep their transaction |
| Grants and resource settings | Bounded decoded rows per PostgreSQL adapter, keyed by workspace, type and resource | The primary validates the ordered rows in every statement. A changed digest replaces the entry. A removal yields an empty set |
| Final permission and content visibility | The individual check | The authorization service and the owning module run their rules on every use |

The adapter closes a batch before starting SQL. Only concurrent requests for compatible inputs share work. Return each request's own rows, with independent mutable objects. Preserve the transaction connection for reads of uncommitted changes. Never admit a transaction result into the shared map. Large pages take the existing set queries. SQLite and other adapters can keep the original repository operations.

## Alternatives

A shared Redis allow list would require atomic invalidation for every membership, parent, policy and delegation change. A time limit still leaves a window after revocation. A process-wide cache of whole responses would also have to cover each module's history and redaction rules. Both would create new correctness obligations. Existing bus notices remain useful for data that can tolerate a delay.

## Consequences

Standalone installs need no additional service. API and Live processes each validate against the primary. The Redis bus continues to route events. It carries no authority over access. A validation failure fails the lookup, even when a previous copy exists. A primary read is still required on a hit, and computing the digest costs CPU. A larger number of processes can reduce overlap within each batch.

Exercise membership changes, parent inheritance, different workspaces and types, independent pools, transaction rollback and configuration isolation in the [authorization](../../modules/authorization/server/service.test.ts) and [database](../../platform/database/src/postgres/cluster-database.test.ts) suites. Compare database calls, throughput and latency with the [enterprise workload](../../tests/perf/enterprise-load.md). Measure Chat delivery separately.
