# API process: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`apps/api`: `server.ts` lists the installed modules, opens the database, binds the repositories and, without accounts, who is asking, has the host start the modules by their manifests, registers their capabilities and serves the routes, the catalog and MCP. `main.ts` reads the environment, calls `compose`, listens, prints the notes and closes on a signal. A setting, a manifest or a capability that is wrong stops it with one line.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
export const installed: ServerModule[] = [exchange, covers, files, office];   // the only place that names them; accounts join by WORKSPACE_AUTH
export function compose(config: Config, available?: ServerModule[]): Promise<{ app; notes(): Promise<string[]>; close(): Promise<void> }>;
```

## How it works

- Stateless: any number of instances behind a balancer once PostgreSQL holds the data.
