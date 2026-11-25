# Collaboration process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/collab`: the collaboration service of `modules/office` as a process of its own.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Starts UniverCollabService with the database adapter of the chosen database and the authorization hooks.
```

## How it works

- Runs inside the API process first. It becomes its own process when several instances have to route a document to one of them.
- N5: the role `collab` of the one entry (`apps/api/src/main.ts`, `roles.ts`). The way in sends `/universer-api/` to `collab` processes by consistent hashing on the unit id (`platform/server-core/src/cluster/gateway.ts`), so the sessions of one document meet on one process without the SDK's pub/sub; N4 brings the pub/sub, after which a unit may move between processes with no session lost.
- N4 (`modules/office/server/cluster.ts`): where the process's bus is shared (`Bus.shared`), the endpoint is made with `pubSub` and `ticketStore` that answer the SDK's `IPubSubAdapter` and `ISessionTicketStore` on the workspace's bus: channels under `office.collab.`, tickets as values read once (`Bus.once`, GETDEL). The SDK's own adapters, `@univerjs-pro/collaboration-cluster-redis`, are not installed; the interfaces are the endpoint's, so one set of connections to Valkey serves the platform and the SDK alike. With a Univer license for one node, the development license among them, the SDK refuses the pub/sub at construction ("A single-node License does not allow configuring PubSub"): the endpoint is then made with the shared tickets alone, the process says so at start and in Admin, and the gateway's hashing is what keeps one document's sessions on one process.
- The editors put `unitID` in the query of their session ticket and WebSocket, which name no unit otherwise, so that the gateway hashes the whole session to the unit's process, as it does the unit's other requests.
- A process that stops ends its collaboration WebSockets first (a `preClose` hook of the module): the server would otherwise wait on them, and the editors reconnect through the way in to a process that stays, from their revision. That is how a process that leaves hands its rooms over.
- While a shared bus is down, the ticket route and the WebSocket upgrade answer the bus's retryable 503 (`Retry-After`), so no session begins that would not hear the other processes (CL-06); open sessions go on, and every change is committed in the database.
- Every process that starts the office modules makes an endpoint, the `api` and `worker` ones included: a document tool's change committed there is published by that process's endpoint, so open sessions on the `collab` processes hear it, with the pub/sub. With a license for several nodes, each such process counts as a node of the SDK's license.

## Open

- Routing by document across instances (DOC-06, P1): by consistent hashing at the way in since N5; with the SDK's pub/sub (N4) correctness does not need it, and leases and fencing of a unit's owner are not needed: the order of changes is the revisions in the database. Not built: no lease, since the SDK keeps no owner of a unit.
- Whether `api` and `worker` processes should count as nodes of the Univer license. Each makes an endpoint, so that the changes their document tools commit are published; a process could instead publish without an endpoint if the SDK offered that. To be asked of Univer with the license for several nodes.
- Whether a `collab` process loads only what collaboration needs rather than every module: today it loads them all and refuses the rest of the requests
