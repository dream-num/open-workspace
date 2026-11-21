# Engines: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`engines/<name>/` is one engine. An engine that comes as an npm package with its binary, such as mediasoup, has no directory here: it is a dependency of the module that uses it, and this part only records the evaluation.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// No shared interface: each engine is hidden behind a provider of the module that uses it.
```

## How it works

- An engine must install with `pnpm install`: it ships prebuilt binaries for the supported platforms through the public registry, or it is not taken (decision 0006).
- An engine knows nothing of users and permissions.

## Open

- How an engine written here in Rust publishes its binaries: one npm package per platform, as other native tools do
