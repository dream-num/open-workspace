# Media editors: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Two file kinds, `image` and `video`, each with an editor in the editor shell; export runs as a task on the worker.
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Projects are the content of files in Drive

## How it works

- An upload is never changed in place: "Open with" makes an editor's file next to it.

## Interface

The video editor follows Google Vids; the image editor follows the editor of Google Photos.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The engine for transcoding
