# Web client: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/web`: `main.tsx`, `apps.ts` (the list of installed apps), `index.html`, the Vite configuration and the size budget.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// export const apps: AppManifest[] = [drive, ...office];   // the only place that names them
```

## How it works

- The entry renders the shell and hands it the manifests. Nothing else.

## Interface

The whole client follows Google Workspace, product by product. `docs/ui/references.md` names the Google screen each part follows.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).
