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
  grantedTo(context, subject): Promise<{ type, id, role }[]>;   // K6: what a subject was given by name, for administrators
  sharedWith(context, type): Promise<string[]>;
  forget(workspace, type, ids): Promise<void>;
}
interface ResourceResolver { type: string; resolve(workspace, ids, context): Promise<Map<string, Placement>> }
```

Drive passes the catalog placements in a batch. For files under a Team Drive it resolves membership and policy for the caller and provides an access boundary with role, restrictions, and setting ceilings. The Authorization service does not import Drive. A file move evaluates access with these same rules inside the file transaction. The group lookup must succeed for this decision to use complete inputs.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `grants` (workspace, resource type, resource, subject kind, subject, role, by, at); all members are the subject kind `members` with an empty id. Expiry is P1
- `resource_settings` (workspace, resource type, resource, key, value, by, at, version). Locks by administrators come with W13
- `file_marks` (workspace, user, file, starred, opened at) belongs to Drive: a star and an opening are each person's
- `share_links`, `access_requests`: P1

## How it works

- One recursive query resolves the highest role along the folders above a file; a list is checked once for its folder plus the direct grants on its children.
- The line for an action is its fixed role or the strictest of the setting on the resource, the folders above it, the Team Drive, and the organization's floor. A Drive boundary can reject access altogether or reserve an action such as moving content for certain Drive roles.
- A creator's default grant inside a Team Drive can be replaced or revoked. Revocation is stored separately from normal grants so the default does not reappear after another policy change.
- The answer is the intersection with policy, the source's own answer and the delegation. Every refusal names what drew the line.
- A caller of the kind `service` has one subject, itself. The service asks the port `SERVICE_ACCOUNTS` whether an id a grant names is a service account of the organization, where it asks the directory whether it is a member; without the accounts module there are none. A boundary a module supplies, such as a shared drive's, still decides first.

## Open

- How long a decision may be cached, and what clears it
