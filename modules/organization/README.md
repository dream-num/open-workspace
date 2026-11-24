# Organization

Workspaces and who belongs to them: organizations, members, groups, invitations, guests and the organization's roles.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, W16, K7 (invitation links), PE1, EN1 (a leaver handed over in one step), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-01, ID-02, ID-05, ID-06, ADM-03; [PEO-001, PEO-002, PEO-008](../../docs/requirements-people-and-mentions.md) |
| Read first | [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization), [Who manages](../../docs/design/permissions.md#5-who-manages) |
| Depends on | `platform/server-core`, `platform/client-core`, `modules/identity` |
| Today | Built: organizations, members with roles and states, invitations, verified domains, groups, admission at sign-in, and the `MEMBERSHIPS` port; every file and session belongs to an organization ([decision 0020](../../docs/decisions/0020-organizations.md)). The pages are in Admin (Users, Groups, Account settings, Admin roles, Domains, and Organizations for the deployment), and the account menu switches organizations and answers invitations. A member joining or changing publishes `organization.member.joined` or `changed` (W7). Roles given to groups and SCIM come with P1. Organization administrators can grant and revoke administration of individual groups. W16 records the assignment and its event together and rechecks an active member’s delegation on each group administration request. An invitation can carry a link, answered once by `organization.invitation.create` with `link: true` and kept as its SHA-256 (K7): it makes an account of the workspace's own once, or lets someone signed in with its address join, through `Memberships.invitationLink` and `.redeemLink`; renewing an invitation ends its link. In Users, administrators create such a link and issue members recovery links. |

## Owns

- Workspaces, memberships and their states, groups
- Invitations and guests
- Organization roles: owner, administrator, member, guest
- Domains and whom they let in
- The directory every app finds people in, members' agents included, and who may find whom ([decision 0030](../../docs/decisions/0030-people-and-mentions.md))

## Offers to others

- `MEMBERSHIPS` (platform/server-core): which organizations a person belongs to, admitting them at sign-in, invitations
- `organization.organization.*`, `organization.member.*`, `organization.invitation.*`, `organization.domain.*`, `organization.group.*` capabilities; the directory ones over MCP too
- Events when a member joins or changes: `organization.member.joined`, `organization.member.changed`
- `organization.people.search` and `get`, behind the shared picker and card of `platform/client-core` (PE1)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W4.1 | A workspace id on every table and every request, with `platform/database` | done |
| W4.2 | Organizations, the first administrator, members, invitations, guests (AT-01, AT-03, AT-04, AT-23) | done |
| W4.3 | Groups | done |
| W16 | Group administrators, given and taken by the organization's administrators; a group's layer in the configuration service, the agents' rules first ([decision 0042](../../docs/decisions/0042-agent-permissions.md)) | done. WAT-25 covers HTTP, MCP and Chromium on SQLite and PostgreSQL. |
| PE1 | The directory for every app: search by name, address and reading, who may find whom, members' agents; the data of the person card (PAT-01 to PAT-03, PAT-08, PAT-09) | planned |
| P1 | Users and groups from a directory by SCIM; organization roles given to a group (ID-06) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Being a member is looked up after signing in, never assumed from an address
- No department tree: groups are what the standards carry
