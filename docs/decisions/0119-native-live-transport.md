# 0119 Qualify the transport separately from Live authorization

Status: proposed, 2026-12-15. RT1, N5, K2, discuss. CHAT-120 to CHAT-122, AUTH-08, AUTH-09 and CL-06.

## Context

The [subscription index](0101-chat-live-delivery.md) finds devices. A proxy benchmark misses socket
ownership, fresh read decisions and recovery. Maintaining another implementation of the authorization
service in a transport would make changes to file sharing and session revocation unsafe.

## Decision under test

Keep one Live hub and one client contract. Compare its usual Node socket to a loopback Rust
transport injected by a TypeScript test host. The transport can see only the recipients approved by
the hub for each body. A stalled pipe must stop work before a read decision. Recheck after a wait.
Expire an approval before starting a socket write. Drop a slow connection and resume through the
ordinary cursor or reset path. The outbox remains the recovery source. Redis is only for shared buses.

Mail and the gateway can share HTTP connection handling without sharing a process, credentials or
shutdown deadlines. Use the existing Tokio, Axum and Hyper stack. Keep the experimental WebSocket
codec out of the Mail build and the default distribution. A separate production Rust service, a new
permission cache and a second wire protocol would all expand the release surface.

## Qualification plan

1. Check the shared connection driver and Mail shutdown. Check both Live adapters for origin,
   identity, suspension, revocation during replay, queue limits, cancellation and reconnect.
2. Compare a local SQLite installation, a PostgreSQL installation with an in-memory bus and
   separate API processes on PostgreSQL and Redis. Use the same sender schedule and active receivers.
   Track missed sends, rejected sends, receipts per device, duplicates, resets, CPU and memory.
3. Start with 1,000 accounts and two 500-member rooms at 100 messages/s. Separately check history
   paging, notifications, read convergence and revocation. A fast incomplete delivery fails.
4. Only qualify the 100,000-account mixed workload after the release checks. Check search visibility,
   disconnects, backlog recovery and a 30-minute steady run before making a capacity claim.

## Consequences

Until the comparison establishes an advantage without a correctness regression, the supported path
is the existing Node transport. No schema, protocol, production setting or installation changes.
