# Organization: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

The models are in `platform/core/src/organization.ts`: `WorkspaceRole`, `WorkspaceSummary`, `Organization`, `Member`, `Invitation`, `OrganizationDomain`, `Group`, `GroupMember`, `JoinPolicy`. The port the accounts module asks is in `platform/server-core/src/memberships.ts`:

```ts
interface Memberships {
  of(userId: string): Promise<WorkspaceSummary[]>;                 // active memberships, in the order they joined
  roles?(workspace: string, userIds: string[]): Promise<Map<string, WorkspaceRole>>; // active roles for a roster
  admit(person: { user: User; emailVerified: boolean; administrator?: boolean }, now: number): Promise<void>;
  invitations(person, now): Promise<PendingInvitation[]>;
  answer(person, invitation: string, accept: boolean, now): Promise<WorkspaceSummary | undefined>;
  local(): Promise<WorkspaceSummary>;                               // the first organization, for a deployment without accounts
}
```

The store is `OrganizationRepository` (`server/repository.ts`), answered by both databases and by `server/memory.ts`, all held to `server/testing.ts`.

## Data

In the workspace database, in both of its forms ([platform/database](../../platform/database/README.md), steps 5 to 7):

- `workspaces` (id, name, join policy, made when and by whom); the first, `default`, made by the step itself
- `memberships` (organization, user, role, state, how they joined, when)
- `invitations` (one per organization and address, with its role and expiry, and the SHA-256 of its link's token when it has one: migration 175, K7)
- `workspace_domains` (one organization per domain, its verification token, when it was verified)
- `workspace_groups`, `workspace_group_members` (people and groups in groups)
- `files` and `file_contents` carry their organization, the content bound to its file's organization by constraint; `sessions` remember the organization their person chose; `users` whether their address was verified at the last sign-in

## How it works

- Signing in says who someone is; whether they are a member is looked up here afterwards, each time they sign in (ID-03). An invitation admits the address it names once its person signs in with it verified; a verified domain admits where the organization's policy allows domains; an organization open to everyone admits everyone the deployment lets sign in. An address alone, unverified, admits nobody (ID-02).
- The first organization holds what the deployment had and is open to everyone; organizations made later only invite until they verify a domain. Only the deployment's administrators open an organization to everyone ([decision 0020](../../docs/decisions/0020-organizations.md)).
- Owners alone make or change owners; the last active owner stays one. Admins administer members, invitations, domains, groups and the organization's settings. Guests see nothing of the directory.
- A membership is its own: suspending someone in one organization takes it out of their list there at once and leaves their other organizations as they are (AT-04). Every request looks the membership up again, so a suspension or removal holds from the next request.
- Groups are flat and may contain groups; a group never comes to hold itself. `groupsOf` gives every group above a person, for authorization (W5).

## Interface

The pages are Admin pages of `client/` (`@open-workspace/organization-client`): Directory › Users and Groups, Account › Account settings, Admin roles and Domains, and for the deployment's administrators Account › Organizations. They follow the Google Admin console's pages of those names ([docs/ui/admin.md](../../docs/ui/admin.md)) and call the capabilities above, which decide whatever the page shows. The page's frame has the rest: the account menu names the organization one works in, switches to another and answers invitations; someone signed in to no organization sees a page saying so, with their invitations (`platform/client-core`, [docs/ui/sign-in.md](../../docs/ui/sign-in.md)).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

