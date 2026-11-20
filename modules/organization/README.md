# Organization

Workspaces and who belongs to them: organizations, members, groups, invitations, guests and the organization's roles.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-01, ID-02, ID-05, ID-06, ADM-03 |
| Read first | [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization), [Who manages](../../docs/design/permissions.md#5-who-manages) |
| Depends on | `platform/server-core`, `modules/identity` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. A row belongs to a user, and no table has a workspace. |

## Owns

- Workspaces, memberships and their states, groups
- Invitations and guests
- Organization roles: owner, administrator, member, guest, Drive administrator, auditor

## Offers to others

- `organization.member.*`, `organization.group.*` capabilities; events when a member joins, leaves or is suspended

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W4.1 | A workspace id on every table and every request, with `platform/database` | planned |
| W4.2 | Organizations, the first administrator, members, invitations, guests (AT-01, AT-03, AT-04, AT-23) | planned |
| W4.3 | Groups | planned |
| P1 | Users and groups from a directory by SCIM; organization roles given to a group (ID-06) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Being a member is looked up after signing in, never assumed from an address
- No department tree: groups are what the standards carry
