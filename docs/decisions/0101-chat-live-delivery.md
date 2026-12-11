# 0101 Keep Chat delivery on the workspace live channel

Date: 2026-12-11. Status: accepted for [RT1](https://github.com/dream-num/open-workspace/issues/1359).

## Context

[0006](0006-chat-and-meet-built-here.md) asks for a Rust engine where delivery costs CPU. A wait on a PostgreSQL transaction does not consume that CPU. CHAT-120 to CHAT-122 need separate measurements of write contention, access checks and delivery. A single installation must keep working offline with the same setup.

## Evaluation

- [Sockudo](https://github.com/sockudo/sockudo) v5.3.0 is an actively maintained, publicly released MIT server. Its Pusher endpoint takes an app key and authenticates channels. Its adapter deals in Pusher messages. A channel grant cannot replace a fresh resource and audience check for each CloudEvent, including a replay. Adapting it would require another connection protocol, a bridge for replay and a second server distribution across the desktop platforms. The useful ideas are a reverse subscription index and sharing one prepared payload.
- The lower level [sockudo-ws](https://crates.io/crates/sockudo-ws) handles sockets. It would displace the existing upgrade, TLS and connection lifecycle to solve a smaller routing problem. Neither candidate supplies a portable in-process routing index with the workspace's type patterns. No code is copied.
- Node already has WebAssembly. A small Rust library with no third-party crates can build once for all supported CPUs and operating systems. It can select candidate connections without seeing identities, claims or event bodies. Copying its result costs time in dense rooms. Keep it opt-in and benchmark both sparse and dense subscriptions.

## Decision

1. Preserve [0068](0068-chat-locks-per-organization-taken-at-start.md). Queue local contenders before taking a pool slot. Reduce work inside the lock. A sequence allocated before commit can become visible after a later cursor has been consumed. Independent room locks alone cannot preserve the provider and indexing cursors.
2. Use the same access decision for live and replay. Share only the reads for one resource in one ready group of one event. A blocked replay must reauthorize when it drains. Keep the WebSocket subprotocol `open-workspace.live.v1`, ordering, reset and slow-reader rules.
3. Let the optional Rust index route by organization and subscription. TypeScript owns final filtering, access and socket writes. Package a portable Wasm artifact separately. Without it the in-process TypeScript path works with the original install.
4. Update only the external cluster recommendation of [0019](0019-licenses.md). Its packaging and licensing rules stand. Recommend an operator-provided Redis for multiple machines, via the existing `WORKSPACE_BUS` and Redis client. One server or Redis Cluster works. Keep compatible Valkey deployments working. A single process uses the memory bus. No broker is bundled. The outbox remains the recovery source because Pub/Sub has no replay.

## Consequences

There is no migration, new wire format or broker in the write path. A hot organization can still queue. A faster subscription lookup alone says nothing about send throughput. The [Chat plan](../../modules/chat/PLAN.md#rt1-live-delivery) separates the measurements and the remaining release gate.
