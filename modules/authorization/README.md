# Authorization

The one place that answers whether someone may do something to a resource, for every module.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W5, W8, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AUTH-01 to AUTH-13 |
| Read first | [Permissions on files and documents](../../docs/design/permissions.md) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. Two scopes, read and write, and files filtered by owner. |

## Owns

- Roles and grants, the settings in effect, policy
- The four questions: one check, many checks, capabilities, explanation
- The registry of resource types, actions and resolvers that modules contribute

## Offers to others

- `IAuthorizationService`; stage 5 of the execution pipeline

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W5a.1 | Grants on users, groups and members; inheritance along folders; the check (AT-05, AT-07) | planned |
| W5a.2 | Capabilities on every file; checks for lists and search (AT-19); every existing route and tool checked | planned |
| W5b | Settings with folder ceilings and policy floors; explanation; with `modules/drive` | planned |
| W8 | Checks in the collaboration service on reading and on every change | planned |
| P1 | Links for anyone, expiry, access requests, policy extensions (AUTH-12) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Unknown and unsupported are refusals
- Imports no domain: modules register their resource types here
- The public meaning does not change if the engine does
