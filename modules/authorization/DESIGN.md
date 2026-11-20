# Authorization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/permissions.md`; this says how it is built.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface AuthorizationService {
  check(context: ExecutionContext, resource: ResourceRef, action: string): Promise<Decision>;
  checkMany(context: ExecutionContext, resources: ResourceRef[], action: string): Promise<Decision[]>;
  capabilities(context: ExecutionContext, resource: ResourceRef): Promise<Record<string, boolean>>;
  explain(context: ExecutionContext, resource: ResourceRef): Promise<AccessExplanation>;
}

interface ResourceTypeDefinition {             // contributed by the owning module
  type: string; actions: string[];
  parents(resource: ResourceRef): Promise<ResourceRef[]>;     // the folders above, the Drive
  settings?: SettingDefinition[];
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `grants` (workspace, resource, subject kind, subject, role, by, at, expires)
- `resource_settings` (resource, key, value, changed as, locked, reason, version)
- `share_links`, `access_requests`: P1

## How it works

- One recursive query resolves the highest role along the folders above a file; a list is checked once for its folder plus the direct grants on its children.
- The line for an action is its fixed role or the strictest of the setting on the resource, the folders above it and the organization's floor.
- The answer is the intersection with policy, the source's own answer and the delegation. Every refusal names what drew the line.

## Open

- How long a decision may be cached, and what clears it
