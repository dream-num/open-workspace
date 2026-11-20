# Server core: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/server-core`. `container/` (tokens, scopes), `module/` (manifest, lifecycle), `registry/` (capabilities, events, resource types, configuration, admin contributions), `pipeline/`, `config/` (definitions, loader, service, secrets), `events/` (outbox, delivery), `audit/`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface ModuleManifest {
  id: string; version: string; platform: string;       // the platform API version it was built for
  requires: string[]; optional?: string[];
  provides: Token<unknown>[];
  capabilities: CapabilityDefinition[]; events: EventDefinition[]; resourceTypes: ResourceTypeDefinition[];
  config: ConfigDefinition[]; admin: AdminContribution[]; migrations: string;   // the module's name in platform/database
  start(context: ModuleContext): Promise<{ close(): Promise<void> }>;
}

function token<T>(name: string): Token<T>;
interface ModuleContext { get<T>(token: Token<T>): T; bind<T>(token: Token<T>, make: () => T): void }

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

- Start: read manifests, refuse duplicate ids, missing requirements, wrong versions and cycles, then start modules in order of their requirements.
- A call: build the context, check that the module is installed, enabled, configured and ready, validate the input, resolve the resources, ask authorization, apply idempotency, run the handler, and write the audit record and the outbox row in the handler's transaction.
- A capability that declares `execution: "task"` returns a `TaskHandle`; the worker runs it and checks permission again when it resumes.
- Configuration: definitions are registered by modules; a value is resolved through the layers of the architecture's section 12 and answered with its source and lock.

## Open

- The container: Univer's `redi` used with factories only, or a small one of our own. Decided by a trial in W3; decorators are ruled out because the server runs TypeScript by stripping types
