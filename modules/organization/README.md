# Organization

Workspaces and who belongs to them: organizations, members, groups, invitations, guests and the organization's roles.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, W16, K7 (invitation links), PE1, PE2 (the group card), EN1 (a leaver handed over in one step), BP18 step D (trusted partner domains), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-01, ID-02, ID-05, ID-06, ADM-03; [PEO-001, PEO-002, PEO-008, PEO-009](../../docs/requirements-people-and-mentions.md) |
| Read first | [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization), [Who manages](../../docs/design/permissions.md#5-who-manages) |
| Depends on | `platform/server-core`, `platform/client-core`, `modules/identity` |
| Today | Built: organizations, members with roles and states, invitations, verified domains, groups, admission at sign-in, and the `MEMBERSHIPS` port; every file and session belongs to an organization ([decision 0020](../../docs/decisions/0020-organizations.md)). An invitation can carry a document or Chat space privately into a new membership without changing its sharing (SET-022). The pages are in Admin (Users, Groups, Account settings, Admin roles, Domains, and Organizations for the deployment), and the account menu switches organizations and answers invitations. A member joining or changing publishes `organization.member.joined` or `changed` (W7). Roles given to groups and SCIM come with P1. Organization administrators can grant and revoke administration of individual groups. W16 records the assignment and its event together and rechecks an active member’s delegation on each group administration request. PE1 (in progress): the directory every app finds people in, `organization.people.search`, `.get` and `.update` over HTTP, MCP, the command line and flows, under who may find whom (a member finds the organization, a guest or a service account only the people of the places it shares, as modules registered with `DIRECTORY` say; someone hidden and someone unknown answered alike), matched by name, address and a reading a member or an administrator gives, with its initials (migration 177); the picker and the card of `platform/client-core` on Admin's Users and group pages. Chat, to-dos, comments and Mail's compose do not use them yet, and no module registers its places yet but the tests' fixture. An invitation can carry a link, answered once by `organization.invitation.create` with `link: true` and kept as its SHA-256 (K7): it makes an account of the workspace's own once, or lets someone signed in with its address join, through `Memberships.invitationLink` and `.redeemLink`; renewing an invitation ends its link. In Users, administrators create such a link and issue members recovery links. PE2 (in progress): a group's card from `organization.people.get` says whether the reader administers the group and, where the organization lets the reader see them, its members with a held group's members under it (at most 50) and its administrators; who sees a group's members is the organization's choice (`groupMembers` on `organization.organization.update` and in Account settings, migration 191), everyone in it by default, and the same rule leaves a group off a person's card and refuses `organization.group.members` for whoever may not see them. Changing the organization is told as `organization.organization.changed`. K1: `MEMBERSHIPS.membersByAddress` says which mail addresses are active members', asking the accounts module whose verified address each is (`ACCOUNT_ADDRESSES`), so that neither reads the other's tables. EN1: removing a member in Users offers "Transfer data", on by default, which hands their Drive to a chosen successor with Drive's `drive.admin.owner.transfer` before the membership ends. |

## Owns

- Workspaces, memberships and their states, groups
- Invitations and guests
- Organization roles: owner, administrator, member, guest
- Domains and whom they let in
- The directory every app finds people in, members' agents included, and who may find whom ([decision 0030](../../docs/decisions/0030-people-and-mentions.md))

## Offers to others

- `MEMBERSHIPS` (platform/server-core): which organizations a person belongs to, admitting them at sign-in, invitations; `membersByAddress`, which mail addresses belong to an active member and with which role, from the accounts module's `ACCOUNT_ADDRESSES`, for a grant limited to the organization
- `organization.organization.*`, `organization.member.*`, `organization.invitation.*`, `organization.domain.*`, `organization.trusteddomain.*`, `organization.group.*` capabilities; the directory ones over MCP too
- `TRUSTED_DOMAINS` (platform/server-core): enforces the organization's trusted partner domains policy (`organization.trustedDomainsOnly` + `workspace_trusted_domains`, migration 345) across guest invitations, external file sharing, shared drive guest additions, external Chat and outgoing Mail
- Events when a member joins or changes, when the organization does, and when trusted domains change: `organization.member.joined`, `organization.member.changed`, `organization.organization.changed`, `organization.trusteddomain.changed`
- `organization.people.search`, `get` and `update`, behind the shared picker and card of `platform/client-core` (PE1)
- `DIRECTORY` (platform/server-core): where Chat, Drive and to-dos register the places guests share, and Copilot the members' agents

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W4.1 | A workspace id on every table and every request, with `platform/database` | done |
| W4.2 | Organizations, the first administrator, members, invitations, guests (AT-01, AT-03, AT-04, AT-23) | done |
| W4.3 | Groups | done |
| W16 | Group administrators, given and taken by the organization's administrators; a group's layer in the configuration service, the agents' rules first ([decision 0042](../../docs/decisions/0042-agent-permissions.md)) | replaced by BP51 Step B ([decision 0074](../../docs/decisions/0074-departments.md)): group administrator role removed without shims; group layer now holds ordered IT exceptions with IT-locked membership. |
| PE1 | The directory for every app: search by name, address and reading, who may find whom, members' agents; the data of the person card (PAT-01 to PAT-03, PAT-08, PAT-09) | in progress: the directory, its rule and readings are built and tested on both databases over HTTP and MCP; the first apps' use of the picker is left to their packages |
| EN1 | Removing a member with "Transfer data": their Drive, Sites and flows to a successor first (ENT-014, EAT-11); a member suspended or removed has the tasks they left waiting cancelled, conversions and exports among them (ENT-012) | in progress: `client/Users.tsx`; `cancelWaiting` in `server/index.ts`, with EAT-04 over HTTP on SQLite and PostgreSQL (`apps/api/src/enterprise.test.ts`); the browser steps in `tests/enterprise.spec.ts`, written and not yet run. Google's Delete user dialog was not measured ([docs/ui/admin.md](../../docs/ui/admin.md#handing-over-en1)) |
| PE2 | The group card's data (PEO-009): a group's members by the organization's rule of who sees them, held groups' members under them, its administrators, and whether the reader administers it (PAT-11) | in progress: built and tested on memory, SQLite and PostgreSQL, over HTTP and MCP; PAT-11's browser test is written |
| BP18, step D | Trusted partner domains ([DESIGN.md](DESIGN.md#trusted-partner-domains-bp18)): `workspace_trusted_domains` (migration 345), `organization.trustedDomainsOnly`, `organization.trusteddomain.{list,add,remove}`, event `organization.trusteddomain.changed`, `TRUSTED_DOMAINS` port enforced in sharing, shared drives, guest invitations, Chat and Mail, and Admin › Security › Trusted domains (ADP-040) | done: ADT-08 passes over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/trusted-domains.test.ts`); the browser scenario is `tests/trusted-domains.spec.ts` |
| BP51, step A | Departments contracts and tree ([DESIGN.md](DESIGN.md#departments-bp51), [decision 0074](../../docs/decisions/0074-departments.md)): `platform/core/src/departments.ts`, migration `470` (`workspace_departments`, `workspace_department_members`, `workspace_department_heads`, member profile fields), `organization.departmentDepthLimit` (default 15), `organization.department.{list,get,create,update,move,archive,members}`, `organization.member.{departments.set,profile.update}`, department events and extended `organization.member.changed`, Admin › Directory › Departments UI with EN/zh-CN catalogs (DEP-001 to DEP-012, DEP-025, DEP-028 to DEP-030) | done: DAT-01 to DAT-03 over HTTP, MCP and CLI on SQLite and PostgreSQL (`apps/api/src/departments.test.ts`) and DAT-04 in Chromium (`tests/departments.spec.ts`) |
| BP51, step B | Department policy layer, ordered IT group exceptions (`config_exception_orders`, migration `475`), safety floors (`floor: true`), IT-locked groups, W16 group-admin removal, delegated department administrators (`workspace_admin_scopes`, migration `476`, `organization.adminscope.{list,assign,revoke}`), scoped audit/reports, directory visibility (`organization.directoryVisibility`, `organization.directory.export`) and Admin UI (DEP-013 to DEP-021, DEP-028, DEP-029) | in progress on `wp/bp51b-departments-policy`: DAT-05 to DAT-09 over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/departments-policy.test.ts`) and Chromium (`tests/departments-policy.spec.ts`) |
| BP25 | Groups for Business (GRP-001 to GRP-012, all 10 D4 rows): `platform/core/src/groups.ts`, migration `495` (`workspace_group_members.role`, `workspace_group_settings`, `workspace_group_topics`, `workspace_group_posts`, `workspace_group_join_requests`, `workspace_target_audiences`), `organization.groups.memberCreation`, business roles (`owner`/`manager`/`member`) separate from IT policy with transitive IT-lock enforcement, discussion groups, moderation queue, collaborative inbox, nested group expansion, distribution list expansion in Mail, group Calendar invites, preset target audiences (`organization.audience` subject provider in Authorization + Drive/Calendar sharing UI), `#/groups` workspace app and Admin › Directory › Target audiences | done (`wp/bp25-groups-business`: `apps/api/src/groups-business-bp25.test.ts` on SQLite & PostgreSQL over HTTP and MCP, `tests/groups-business.spec.ts`) |
| P1 | Users and groups from a directory by SCIM; organization roles given to a group (ID-06) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Being a member is looked up after signing in, never assumed from an address
- Department tree inside one organization with primary and secondary membership, scoped department administrators, automatic department groups and org chart ([decision 0074](../../docs/decisions/0074-departments.md), package BP51)


The new account created through an invitation reaches a short welcome. `organization.invitation.arrival` reads only that caller's current membership, and checks document or Chat access when they enter the workspace. A missing destination leads home. The invitation and the welcome confer no resource access.

On entry to an accepted partner document or Chat space, an idempotent event identifies the member. The inviter’s opted-in agent can check the private pair and its still-shared destination to offer a joint to-do. The event carries no destination or inviter. Administrators can add a plain-text welcome line and choose published organization skills. Each member sees only the selections still available to them.
