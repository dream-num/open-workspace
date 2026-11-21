# Authorization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/permissions.md`; this says how it is built.

## Contracts

As built in W5. The port is `platform/server-core/src/authorization.ts`; the vocabulary is `platform/core/src/access.ts`.

```ts
interface Authorization {
  register(resolver: ResourceResolver): void;                  // a module's resource type: owner and folders above
  check(context, resource, action): Promise<Reach>;            // not_found without a role, forbidden below the line
  reach(context, type, placements): Promise<Map<string, Reach>>; // many at once, for lists (AUTH-09)
  explain(context, resource): Promise<AccessExplanation>;      // role, its sources, and per action what draws the line
  access(context, resource): Promise<AccessList>;              // who has access and the settings in effect; list_access
  grant(context, resource, subject, role); revoke(context, resource, subject);
  setSetting(context, resource, key, value, expectedVersion);
  sharedWith(context, type): Promise<string[]>;
  forget(workspace, type, ids): Promise<void>;
}
interface ResourceResolver { type: string; resolve(workspace, ids): Promise<Map<string, { owner: string; parents: string[] }>> }
```

The resolver is handed the whole catalog's placements by Drive for a list, so a list costs one read of the catalog, one of the grants of the caller's subjects and one of the settings, whatever its length.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `grants` (workspace, resource type, resource, subject kind, subject, role, by, at); all members are the subject kind `members` with an empty id. Expiry is P1
- `resource_settings` (workspace, resource type, resource, key, value, by, at, version). Locks by administrators come with W13
- `file_marks` (workspace, user, file, starred, opened at) belongs to Drive: a star and an opening are each person's
- `share_links`, `access_requests`: P1

## How it works

- One recursive query resolves the highest role along the folders above a file; a list is checked once for its folder plus the direct grants on its children.
- The line for an action is its fixed role or the strictest of the setting on the resource, the folders above it and the organization's floor.
- The answer is the intersection with policy, the source's own answer and the delegation. Every refusal names what drew the line.

## Open

- How long a decision may be cached, and what clears it
