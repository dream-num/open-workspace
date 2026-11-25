# 0037 The live channel: a WebSocket server of the platform's own, events confirmed after commit by a transaction's turn, resumed from the outbox

Date: 2026-11-22. Status: accepted with K2, for the owner to confirm on its pull request; item 2 superseded by [decision 0067](0067-postgresql-locks-per-store.md), under which the outbox's readers wait behind what is still being published.

## Context

Work package K2 gives every client one WebSocket that carries the organization's events as they are committed, each to who may read it, resumed from the last event after a reconnect (EVT-01, EVT-02, AUTH-08, AUTH-09, ARC-04; [design/clients.md](../design/clients.md), section 2). Its brief settles the protocol, the filter, replay from the outbox and the health rules. Two things it leaves open had alternatives:

- **The WebSocket server.** Node has a WebSocket client and no server. `ws` is installed only as a dependency of the Univer SDK's collaboration transport, and the transport itself is the SDK's, which only the modules that use Univer may import. The alternatives were adding `ws` to the root `package.json`, or writing the part of RFC 6455 a channel of short JSON messages needs.
- **Knowing that a change committed.** A module publishes its event inside its change's transaction, which the outbox joins (decision 0021), and nothing tells the bus when that transaction ends. The alternatives were a hook after commit in both databases' transaction code (`platform/database`), handing live delivery to the worker's pass over the outbox (which runs in another process when `WORKSPACE_WORKER=only`, waits for the pass, and is the `events` queue's path, which the brief rules out), or confirming each event with a transaction of the outbox's own, begun outside the publisher's.

## Decision

1. **A WebSocket server of the platform's own**, `platform/server-core/src/websocket.ts`: the handshake with a subprotocol, text messages in one or several frames, pings, the closing handshake, and refusals with the code that says why; no extensions and no binary messages. About two hundred lines, tested against Node's own client and frames written by hand. No dependency is added, and any module that upgrades a connection (call signaling later) uses the same one.
2. **Events confirmed after commit by a transaction's turn.** While someone listens, the bus collects what is published and confirms it in a transaction of the outbox's own, bound to the context the bus was made in so that it does not join the publisher's. Transactions take turns in both databases (decision 0010) and in the outbox in memory, so that transaction begins once the publisher's has ended: an event it finds was committed, one it does not find was not. The rule is stated on `OutboxRepository.atomically` and tested by the outbox's contract on both databases. Listeners hear events in the order they committed; nothing is tried again, and what a listener misses it reads from the outbox.
3. **Replay from the outbox, within a window.** A connection that reconnects with the last event it received is sent what it missed, read newest first by the outbox's existing `list` until that event is found, then sent oldest first through the same filter. More than 1,000 events, or an event the outbox no longer keeps (it forgets events handed on a month before), is a `reset`, and the client reads again.
4. **Access asked for every event**, of the authorization service's `check`, once for each distinct principal among the connections that want the event, all at once. Nothing is cached between events, so a grant taken away stops what is sent with the next event.

## Consequences

- One confirming transaction runs per burst of events, and only while a live connection is open. On PostgreSQL it takes the same lock every write takes.
- Events committed in another process (a worker run apart, another machine) do not reach this process's connections until N3 feeds the hub from the bus between machines; the hub reads events from a `LiveSource` interface for that reason. A client that reconnects still gets them from the outbox.
- An authorization port that answers, for one resource, which of many principals may read it would spare the files' resolver a read per principal; it belongs to `modules/authorization` and is not built.
- The rest of RFC 6455 (extensions such as compression, binary messages) is added to `websocket.ts` when a channel needs it, or `ws` is reconsidered then.
