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
- A person's Workspace Agent (WA1, decision 0032) is named on its person's actor (`Actor.agent`), so its subjects are its person's and its answer can be no wider. Before that the service checks, once per call, that the accounts module knows the agent as the actor's and active and that the person is an active member; then it asks the agent limits Copilot registered for the resource type's module, and takes away what the rule leaves out: everything for `off` (a list shows nothing), all but reading for `read`. The refusal says the rule and the level (`limitedBy.kind` `agent`). An agent never administers, and without registered limits an agent may do nothing. A module that decides inside its own transaction cannot read another store there, which is why the agent's standing is read once per call and kept for it; what cannot be read is refused.
- A caller of the kind `service` has one subject, itself. The service asks the port `SERVICE_ACCOUNTS` whether an id a grant names is a service account of the organization, where it asks the directory whether it is a member; without the accounts module there are none. A boundary a module supplies, such as a shared drive's, still decides first.

## Open

- AP1's initial acts name a resource kind but omit the extraction of resource IDs and required access actions. AP2 binds those three inputs explicitly until capabilities supply their own resource uses. For the current organization, the membership port supplies a member's read access. A service account needs an explicit resource grant.

- The [AP2 resolver inventory](grant-resolvers.md) lists the affected kinds and capabilities. AP1 checks both current placement and read access for a resource grant. For a kind without a registered resolver the coverage check returns false. Should every grantable kind register a resolver before AP2 enforces grants, or should its owning module supply an equivalent reach check?

- How long a decision may be cached, and what clears it
- EN2: an approval names the protected place it was asked for; a file under two protected places needs an approval for each. A copy of protected content made inside the workspace (Make a copy) asks what an export asks, and the copy is protected only if it lands under a protected place.
- EN2: an open collaboration connection keeps the context it opened with; it stays open while the key's standing has a proof from the last five minutes, which the page's requests renew. Asking the connection itself for a new proof needs a message the collaboration protocol does not have.
