# 0114 Validate authorization inputs with revisions written in the same transaction

Date 2026-12-13. Proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359), discuss stage. Covers AUTH-02, AUTH-03, AUTH-06, AUTH-09, ADP-001, ADP-003 and CHAT-031. Supersedes the digest and lifetime projection experiments in [0113](0113-shared-authorization-inputs.md) and [0109](0109-chat-scoped-writers.md).

## Context

Reading every grant and setting, sorting them and hashing the result costs primary CPU even when access has been unchanged for hours. A large online audience can also resend thousands of user ids to prove the same roles on consecutive events. Different API and Live processes can miss a Redis notice. A user can be suspended without any room grant changing.

## Decision

Migration 852 installs a PostgreSQL revision table and triggers alongside the existing data. It backfills revision slots for populated inputs. The triggers generate fresh UUIDs in the writer's transaction. They cover inserts, updates, moves, deletes and truncation, including writes from earlier API releases. Bulk inserts and deletes update each affected slot once per statement. Rollback restores both the rows and their revisions.

| Input | Revision scope | Reader behavior |
| --- | --- | --- |
| Grants and resource settings | Workspace and one of 256 slots derived from resource id | Compare revisions for the requested ids and their ancestors. Fetch the ordered rows only for misses |
| Active organization roles | Workspace | For a large batch with every person present in memory, send the workspace id to the primary and compare the revision |
| Active conversation roles | Workspace and one of 256 slots derived from conversation id | Validate independently from the organization roles. Changing a mute preference alone leaves this revision unchanged |

Slots bound the number of markers as resources come and go. Only the invalidation scope uses a hash. The decoded records use exact workspace, type, resource and user keys. A collision can cause an additional refresh. Changing either key invalidates both old and new slots. A missing role proof requires the ordinary role data. An empty rule set without a marker can be reused only while a primary read still shows no marker.

Cache a bounded number of inputs within each adapter. On a miss read the revision and its data in the same statement. Return only the requested people, with independent mutable results. Joined transactions never publish to the cache. Every live delivery retains the existing identity deadline, current membership intersection, visibility rules and final authorization. A failed primary read cannot fall back to an earlier success.

For web sessions, read the deployment administrator flag and the sign-out timestamp for one named workspace together with the session. The organization service still selects an active membership. A different selection requires a new sign-out lookup. Installation admission and program credentials retain their existing paths. Group and department reads may share one pending query, with the person retained throughout recursive membership traversal.

## Consequences

SQLite keeps its local reads and no retained authorization inputs. Redis continues to carry events. There is no new service, client contract or package. PostgreSQL pays for the additional writes on access changes. Concurrent edits to a common slot can contend. Large membership imports and upgrades need a timing check on production-sized data. Do not disable the triggers while any reader retains cached inputs.

A short-lived allow cache would leave a revocation window. Event-only invalidation would depend on continuous connectivity. The previous digest avoids write overhead, but still reads the source rows on every hit. Compare driver calls, CPU, memory, admitted sends and delivery latency in the [company workload](../../tests/perf/chat-live.md). A reduction in calls alone does not establish increased capacity.
