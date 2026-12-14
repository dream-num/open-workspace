# 0112 Validate cached Chat reader rules on the primary and batch writes at their owner

Date: 2026-12-13. Proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359), discuss stage. Covers AUTH-09, CHAT-015, CHAT-031, CHAT-120, CHAT-174 and CAT-27. Extends [0111](0111-chat-read-batches.md) and supersedes the batching windows and duplicate mark policy in [0109](0109-chat-scoped-writers.md).

## Context

Sending, reading and updating the sidebar all compete for primary connections. With more API processes each process sees fewer requests that it can combine. Caching a successful check until a timer expires or a Redis invalidation arrives can disclose a message after revocation. Acknowledging a buffered send before commit can lose a message on restart.

## Decision

For a single live resource without extra parent or creator lookups, let the PostgreSQL adapter retain a bounded copy of decoded grant and setting rows. Validate their ordered contents in one primary statement on every lookup. A changed or missing row forces a new answer. Bypass retained data inside transactions. Every delivery still evaluates current identity, membership, policy and applicable subjects. Do not retain an allow decision. Ordinary page and history filters still apply.

Use the existing gateway's conversation owners for sends and marks. With identical rosters the gateways can send requests to the same process. That process alone groups the payloads. A second owner during failover uses the same database ordering and retry keys. Do not send uncommitted work through Redis. Keep the provider window open while waiting on the stream lock. Close the ordinary post group at writer admission, before computing the full business lock set. Native atomic calls close before the worker takes its locks. Publish only after a confirmed commit.

When grouped read marks are enabled, collect independent readers for up to a five millisecond timer or sixteen slots. For the same person, room, thread and compatible sharing inputs retain the highest requested position. Other threads and changes in the supplied policy, membership or visibility floor start a separate batch. Resolve the current personal preference and revision under the reader lock. The winning advancing mark alone produces a private event. All callers await the transaction and share its failure. Rewinds use the ordinary path. The sender never waits for a recipient to mark anything.

## Consequences

There is no new service, durable queue, schema or installer dependency. The cache saves repeated transfer and decoding when rules are unchanged. Revalidation still costs a query and hashing nonempty results. Grouping cannot remove the shared commit counters. The [company probe](../../tests/perf/chat-live.md#reader-rules-and-writer-placement) records missed offers, individual and aggregate resource costs and delivery after drain. Keep the native transport and combined projection experiments outside normal startup.
