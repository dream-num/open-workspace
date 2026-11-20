# Server core: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/server-core`. Built so far: `module.ts` (the module contract, tokens, the manifest), `host.ts` (the start-up checks, the order, the services a module sees, closing), `capabilities.ts` (the registry and the pipeline), `config.ts`, `identity.ts`, `documents.ts`. To come: the registries of events, resource types, configuration and admin contributions, `config/` (definitions, loader, service, secrets), `events/` (outbox, delivery), `audit/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
// Built in W3 (module.ts):
interface ModuleManifest {
  id: string; version: string; platform: number;       // the PLATFORM_API it was built for
  requires?: Token<unknown>[]; optional?: Token<unknown>[]; provides?: Token<unknown>[];
}
interface ServerModule { manifest: ModuleManifest; start(context: ServerContext, services: Services): RunningModule | Promise<RunningModule> }
function token<T>(key: string, description: string): Token<T>;
interface Services { get<T>(token: Token<T>): T; find<T>(token: Token<T>): T | undefined; provide<T>(token: Token<T>, service: T): void }

// To come: what the manifest adds with W6, W7 and D1.
//   events: EventDefinition[]; resourceTypes: ResourceTypeDefinition[];
//   config: ConfigDefinition[]; admin: AdminContribution[]; migrations: string;   // the module's name in platform/database

interface Pipeline {
  run(capability: string, input: unknown, context: ExecutionContext): Promise<unknown>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `module_state` (module, workspace, enabled, configured)
- `config_values` (scope, scope id, key, value, version, changed by, changed at)
- `secrets` (reference, sealed value, version)
- `outbox` (id, workspace, type, payload, correlation, causation, created, delivered, attempts)
- `audit` (id, workspace, actor, acted for, application, capability, resource, before, after, at)
- `idempotency` (key, result, expires)

## How it works

- Start: read manifests, refuse duplicate ids, missing requirements, wrong versions and cycles, then start modules in order of their requirements. Built: the host reports every problem in one message and closes what started when a later module fails.
- A call: build the context, check that the module is installed, enabled, configured and ready, validate the input, resolve the resources, ask authorization, apply idempotency, run the handler, and write the audit record and the outbox row in the handler's transaction.
- A capability that declares `execution: "task"` returns a `TaskHandle`; the worker runs it and checks permission again when it resumes.
- Configuration (W6): definitions are declared in manifests; a value is resolved through the layers of the architecture's section 12 and answered with its source and lock (`config/service.ts`).

## Open

- Settled in W3: a small container of our own, not `redi` ([decision 0008](../../docs/decisions/0008-own-module-container.md))
- How a module that is installed but turned off for an organization keeps its capabilities in the catalog as `not_enabled` (W6)
