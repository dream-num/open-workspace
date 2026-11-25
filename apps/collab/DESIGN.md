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

## Open

- Routing by document across instances (DOC-06, P1): by consistent hashing at the way in since N5; leases and fencing of a unit's owner come with N4
- Whether a `collab` process loads only what collaboration needs rather than every module: today it loads them all and refuses the rest of the requests
