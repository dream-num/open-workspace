# API process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/api`: `main.ts` reads the environment, opens the database, loads the modules by manifest and listens.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// const modules = [identity, organization, authorization, drive, office, ...];   // the only place that names them
```

## How it works

- Stateless: any number of instances behind a balancer once PostgreSQL holds the data.
