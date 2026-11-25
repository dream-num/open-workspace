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

- Roles (N5): one entry, `main.ts`, runs the roles `WORKSPACE_ROLES` names. Every process of `api`, `collab` and `worker` composes the same modules in its own container (DI-04); `roles.ts` refuses with 421 the requests and upgrades the process's roles are not sent, collaboration's (`/universer-api/`) without `collab`, the rest without `api`. A worker alone does not listen. `gateway` alone starts no module: `gateway.ts` keeps the machine's row through a control listener and runs server-core's gateway.
- A clean stop (N5): not ready, listed as draining in the roster, live connections closed so their clients reconnect elsewhere, requests in hand finished, the worker drained, then out of the roster, all within `WORKSPACE_DRAIN_SECONDS`.

- Stateless: any number of instances behind a balancer once PostgreSQL holds the data. The live channel's connections are the one thing an instance holds; a client that reconnects to another resumes from the outbox, and events committed on another instance reach its connections once N3 brings the bus.
- The live channel (`live.ts`, K2): the server's `upgrade` event for `/workspace-api/live`, beside collaboration's; who is calling as for every route; the connection handed to server-core's hub; a ping every 30 seconds and who each connection is asked again every 2; closed first when the server stops.
