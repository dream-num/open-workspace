# Command line: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/cli`: `workspace <capability> --input`, generated from the registry's definitions; signing in by the device flow.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// workspace drive.file.list --folder <id>      one command per capability offered to the "cli" channel
```

## How it works

- The CLI has no implementation of its own: it calls the HTTP API with the caller's token.
