# 0110 Route live connections separately and share Chat admission

Date: 2026-12-13. Status: proposed for [RT1](https://github.com/dream-num/open-workspace/issues/1359). This changes the cluster admission assumption in [0101](0101-chat-live-delivery.md). It serves discussion, including CHAT-015, CHAT-120 to CHAT-122, AUTH-08, AUTH-09 and CL-06.

## Context

API processes already accept the workspace WebSocket. A deployment may want to add connections without placing more request handlers in the HTTP pool. Per-process sender limits also let a client consume a fresh allowance when routed to another API. Single-machine installations need to keep working without a separate service.

## Decision

Keep the default API path and add an optional trusted `live` role for the existing protocol across modules. Gateways prefer that pool for new live connections and keep APIs as backups. Session and authorization code stays in the same server package. The roster and heartbeat response each read the active machines once. A publisher suppresses its own echo by process identity.

Use the existing shared Redis bus for a rolling sender limit before a Chat write. One key per workspace and sender makes admission atomic within one Redis Cluster slot. Retain the local limit for a standalone installation. A subscriber recovering from a bus gap can ask the owning module to rebuild a bounded candidate list. A failed lookup leaves every local reader eligible for the normal checks. A candidate list never grants access.

## Shard by connection

Each gateway assigns a new live upgrade to a healthy endpoint with the fewest local reservations, rotating equal loads. Count the handshake before opening the upstream socket and release it on failure or disconnect. Keep the address totals across roster refreshes. This is an estimate local to that gateway. Existing sockets stay where they are. API fallback, collaboration routing and ordinary HTTP requests retain their own policies.

On each live node, intersect complete recipient hints with the local devices. A person can have devices on multiple nodes, including during reconnects. Retain the full audience path for unbounded rooms. The optional native benchmark performs this intersection in one Node-API call. The host still checks subscriptions, sessions and access for each delivery. Measure active devices, decisions and tail latency separately. Equal connection counts can still hide a skewed audience or a saturated API tier.

## Coordinate API writes at the gateway

On a network with asymmetric database latency, the operator can set `WORKSPACE_CHAT_WRITER_NODE` to a cluster node ID. Prefer that node's ready APIs in the first selection, preserving hash order within each group. With no explicit count this selects one writer. An absent node leaves the ordinary hash order intact. A node ID cannot introduce an upstream address. Placement follows the roster and does not discover a moved database primary.

Rotation remains the default. With `WORKSPACE_CHAT_WRITERS` set, use the gateway's existing consistent hash ring twice. First, order the healthy roster by a fixed key and select the preferred number of APIs. Then hash the conversation identifier on that subset. A gateway receiving a different permutation of the same roster chooses the same owner. Keep the rest of the roster for failover. Reuse the existing bounded replay buffer for message sends and read and unread marks. Other requests, including malformed or streamed input, retain their previous path. The hint can affect placement only. Each API authenticates, authorizes and validates the original request.

This coordinates HTTP arrivals without forwarding credentials or uncommitted posts between APIs. Different roster views, gateways outside OWS, programmatic calls and retries can still enter different processes. The database's [ordered writers](0109-chat-scoped-writers.md) remain authoritative. No single API holds a lease or owns the cursor. Limiting the writer pool can help fill local batches but may concentrate work on the API handling a popular room.

## Route small audiences on Redis

A shared-bus process can opt into recipient channels after every machine has upgraded. A channel hashes the workspace and actor together. Redis acknowledges the subscription before the transport accepts an upgrade. Concurrent devices share one reservation per process and actor. A failed upgrade or the last disconnect drops it. An identity change requires reconnecting. The hub selects only the channel's local devices and retains the complete audience for recovery.

For the three configured Chat events, send private read and notification changes by subject and messages with complete hints for one or two recipients to those channels. Also send one observer copy. A listener with no type filter, including a journal, receives that copy even on a machine with no sockets. Modules that declare only unrelated interests skip it. An upgraded receiver with the option off also understands this copy. A publisher with the option off uses the common channel. Keep that channel for larger or uncertain audiences and for gap notices. All paths retain outbox recovery, current authorization and slow-reader isolation. Redis Cluster orders a channel locally. Replay uses the committed database order.

## Alternatives and consequences

A second broker would also need replay, recovery, deployment and access checks. The outbox remains the durable record. Directing every event solely to machines advertising a socket would omit non-socket listeners and risk missing a reader during subscription changes. The observer path and subscription acknowledgement preserve those listeners. Per-recipient routing increases subscription state and publish commands. Check actual receiver counts, handshake cost and end-to-end throughput before enabling it.

During a shared bus outage admission fails with a retryable error. Clock differences affect the rolling window and a Redis restart without persistence can clear it. Admission is separate from the database commit, so a failed write can use one allowance. The optional live process still loads workspace modules, consumes memory and shares database capacity. Use [measurements](../../tests/perf/chat-live.md) to size each pool. Keep the default allocation until an isolated comparison justifies a change.
