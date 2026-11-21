# Identity

Who is calling: accounts, signing in, sessions, and later the tokens programs present.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, W9, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-03, ID-04, ID-07, MCP-03, AG-02 to AG-04 |
| Read first | [Guide: accounts](../../docs/guides/accounts.md), [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | `modules/identity/server/`, `platform/server-core/src/identity.ts`, and on the page `platform/client-core/src/account.ts`, `SignIn.tsx`, `AccountMenu.tsx`, `NoOrganization.tsx`. OpenID Connect sign-in and sessions work; a session works in one of its person's organizations, and switches and answers invitations through `/workspace-api/session/workspace` and `/workspace-api/invitations/<id>`. |

## Owns

- Users, outside identities bound by issuer and subject, sessions, sign-in attempts
- Sign-in providers behind `SignInProvider`
- Tokens for programs and what they are delegated

## Offers to others

- `identify(request)` and the execution context's actor
- `identity.session.*` capabilities

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | OpenID Connect sign-in, sessions, the sign-in page, the account menu | done |
| W4 | An account is no longer a member: membership moves to `modules/organization` | planned |
| W9 | The workspace as an OAuth authorization server for programs, personal tokens, delegation, task identity (AT-13, AT-28, AT-29) | planned |
| P1 | Company sign-in policy (ID-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Signing in confirms who someone is and gives no access
- A token a client presents is never passed on to another system
