# Collaboration process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W8: With the office module

Needs: W8 of `modules/office`.

1. The entry and its settings; health and shutdown

Proves: AT-08, AT-09.

## N5: A process of its own

1. `--roles collab`: the one entry, refusing what is not collaboration's; routed by unit at the gateway: done in `apps/api` and `platform/server-core`

Proves: the refusals in `../api/src/roles.test.ts`; the routing by unit in `platform/server-core/src/cluster/gateway.test.ts`.

## N4: Several collab processes

Needs: N3, N5, W8. The owner's Univer license for several nodes for the pub/sub across processes (decision 0017, item 7).

1. The SDK's pub/sub and session tickets on the bus, made when the bus is shared; without a license for several nodes, the endpoint without the pub/sub and Admin and the notes saying so (done in `modules/office/server/cluster.ts`)
2. Sessions named by unit in their ticket and WebSocket, so that the gateway hashes them to the unit's process (done in `modules/office/client/collaboration.ts`)
3. New sessions refused with the bus's retryable 503 while it is down; sessions ended when a process stops (done in `modules/office/server/exchange.ts`)
4. A change committed on one process heard as it happens by the sessions of another: needs the license for several nodes; the test checks it when `UNIVER_LICENSE` is one

Proves: CL-01 and CL-06 in `apps/api/src/collaboration-nodes.test.ts` (CL-06 on SQLite and PostgreSQL, CL-01 on PostgreSQL), `modules/office/server/cluster.test.ts`, `platform/server-core/src/bus/*.test.ts`; Admin in `tests/collaboration-nodes.spec.ts`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
