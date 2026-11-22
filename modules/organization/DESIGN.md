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
- `invitations` (one per organization and address, with its role and expiry)
- `workspace_domains` (one organization per domain, its verification token, when it was verified)
- `workspace_groups`, `workspace_group_members` (people and groups in groups)
- `workspace_group_admins` (who administers which group, made by whom and when; migration 50, W16)
- `workspace_people_recent` (whom each person mentioned or shared with lately, either way; migration 51, PE1)
- `files` and `file_contents` carry their organization, the content bound to its file's organization by constraint; `sessions` remember the organization their person chose; `users` whether their address was verified at the last sign-in

## How it works

- Signing in says who someone is; whether they are a member is looked up here afterwards, each time they sign in (ID-03). An invitation admits the address it names once its person signs in with it verified; a verified domain admits where the organization's policy allows domains; an organization open to everyone admits everyone the deployment lets sign in. An address alone, unverified, admits nobody (ID-02).
- The first organization holds what the deployment had and is open to everyone; organizations made later only invite until they verify a domain. Only the deployment's administrators open an organization to everyone ([decision 0020](../../docs/decisions/0020-organizations.md)).
- Owners alone make or change owners; the last active owner stays one. Admins administer members, invitations, domains, groups and the organization's settings. Guests see nothing of the directory.
- A membership is its own: suspending someone in one organization takes it out of their list there at once and leaves their other organizations as they are (AT-04). Every request looks the membership up again, so a suspension or removal holds from the next request.
- Groups are flat and may contain groups; a group never comes to hold itself. `groupsOf` gives every group above a person, for authorization (W5) and for the configuration service's layer of groups (W16).
- A group's administrators (W16, [decision 0047](../../docs/decisions/0047-group-settings-are-limits.md)) are active members who are not guests, made so by the organization's administrators. They set the group's settings, which only narrow what the organization leaves open, and administer nothing else; the memberships port answers which groups someone administers, and a session carries it so that the launcher offers Admin. They go with the group and with the membership.
- The directory (PE1, `server/people.ts`, [decision 0048](../../docs/decisions/0048-directory-reads-access-as-nobody.md)): a member finds the organization's active members and groups, a guest the people of the documents shared with him. A name matches by its words, its address and its readings (`platform/intl/src/readings.ts`); the results come as the place's people, the recent ones, then the directory sorted by the caller's language. The recent people are kept from `*.mention.created` and `authorization.access.changed` events, both ways. The card adds groups, the person's time zone from the localization service, and whether they can open a resource the caller can open.

## Interface

The pages are Admin pages of `client/` (`@open-workspace/organization-client`): Directory › Users and Groups, Account › Account settings, Admin roles and Domains, and for the deployment's administrators Account › Organizations. They follow the Google Admin console's pages of those names ([docs/ui/admin.md](../../docs/ui/admin.md)) and call the capabilities above, which decide whatever the page shows. The page's frame has the rest: the account menu names the organization one works in, switches to another and answers invitations; someone signed in to no organization sees a page saying so, with their invitations (`platform/client-core`, [docs/ui/sign-in.md](../../docs/ui/sign-in.md)).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **Preferences per group.** Only limits are set per group, so that a person in two groups gets the stricter (decision 0047). Google's console also applies preferences to groups and settles two groups by the order an administrator ranks them in; that order, and preferences per group, come when a module needs one.
- **Group administrators and membership.** They set their group's settings and do not change who is in it, as decision 0042 asks; Google lets a group's managers manage its members. Proposed: keep it so until the owner asks otherwise.
- **A guest's own documents.** A guest finds the people of the documents shared with him; the people he shared his own documents with join once the authorization service lists what a person owns.
- **Readings of Japanese names in kanji** need the reading the directory carries (a phonetic name from SCIM or the provider); until then they are found by their characters.
- **Scale (PEO-050).** A search reads the organization's members and works out each name's readings once, kept in memory; an index of readings in the database comes with the load test of 50,000 members.

