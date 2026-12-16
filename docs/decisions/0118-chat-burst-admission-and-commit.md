# 0118 Bound capability bursts and prepare Live delivery during the write

Date 2026-12-15. Proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359), discuss stage. Covers W7, W14, CHAT-031, AUTH-02 and AUTH-03. Extends [0109](0109-chat-scoped-writers.md), [0110](0110-live-pool-and-chat-admission.md) and [0114](0114-authorization-revisions.md).

## Context

A post can immediately produce reads, read marks, delivery work and an index update. At high concurrency, a checkout waiting on an exclusive lock also removes a connection from unrelated operations. A queue can absorb a short burst. Sustained demand above the completion rate requires explicit refusal and a caller willing to back off.

## Decision

Place a bounded FIFO in each PostgreSQL API before capability execution. Tie active and waiting windows to the configured local pool. Split the deployment budget across the processes. Keep the stricter work queue quotas and leases in shared storage. Preserve health and control access. Refuse excess work with HTTP 503, a retry delay and an explicit admission result. A caller with an ambiguous result must preserve its original idempotency key. An installation using SQLite needs no new service.

Let the gateway learn each API's route window from capability responses. Keep a bounded waiting budget across the roster and leave room for another route when one writer is saturated. Expire waiting work after the advertised retry delay. A pre-execution refusal must reach the caller without a second attempt or a change of owner. Keep failover for a missing endpoint. Each API still enforces its own limit when several gateways or direct clients share it.

Once every API advertises a window, assign capability requests without affinity to the least occupied API. Count the route and total windows separately. Respect existing affinity for writes, even if another process is idle.

Assign new Live upgrades to the least connected eligible process, counting pending handshakes and rotating ties independently of HTTP. Prefer dedicated Live endpoints and use the same accounting for API fallback. Existing sockets stay on their host. The distribution applies within one gateway and the per-device checks below apply on every host.

Admit one local writer at a time for an unpartitioned store taking an exclusive lock. Keep the cross-machine lock. For ordinary Chat posts, gather the resource set across messages, including repeated rooms. Preserve the organization cursor shared by all sync clients. Allocate one contiguous range with all conditional notifications and outbox rows in the final write. Keep read marks and timestamps equivalent to processing the posts in order. See the [database design](../../platform/database/DESIGN.md#writer-admission-rt1).

During that write the hub can select local sockets and the publisher can encode the relay payload. A changed device generation invalidates the selection. Release events in order per workspace after the commit result or a fresh check of uncertain event ids. Recheck credentials and visibility for each delivery. The optional native selector has no authority to deliver. A stale permission proof or a broker gap cannot grant access.

## Alternatives and checks

Preallocating ranges outside the transaction would let a sync cursor pass an uncommitted message. Publishing before commit would expose rolled-back work. A shared per-request semaphore would add a coordination round trip to every write. The local budget can leave capacity unused on an idle peer. Check the imbalance and vary the pool split before changing it.

Use the [enterprise workday](../../tests/perf/enterprise-workday.md) to compare scheduled, issued, rejected, confirmed and delivered work. Separate client-side limits from overload refusal. Require foreground latency, final authorization, search visibility, bounded backlog and recovery together before claiming capacity.
