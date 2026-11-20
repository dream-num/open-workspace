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

## Open

- Routing by document across instances (DOC-06, P1)
