# Identity

Who is calling: accounts, signing in, sessions, and later the tokens programs present.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, K1, W9, X7 (Connect an AI assistant), EN1 (bounded sessions, back-channel logout), EN2 (browser keys, WebAuthn, DBSC, proofs), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-03, ID-04, ID-07, MCP-03, AG-02 to AG-04 |
| Read first | [Guide: accounts](../../docs/guides/accounts.md), [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | `modules/identity/server/`, `platform/server-core/src/identity.ts`, and on the page `platform/client-core/src/account.ts`, `SignIn.tsx`, `AccountMenu.tsx`, `NoOrganization.tsx`. OpenID Connect sign-in and sessions work; a session works in one of its person's organizations, and switches and answers invitations through `/workspace-api/session/workspace` and `/workspace-api/invitations/<id>`. Apps and programs sign in through the workspace as an OAuth 2.1 authorization server (`server/apps.ts`, K1): registration, PKCE and device codes, refresh and revocation, the consent page (`Consent.tsx`), the account menu's apps with access, "Connect an AI assistant" in the account menu with the MCP address, the scopes, the command line and the apps with access (`client/ConnectAssistant.tsx`, X7), and Admin › Security › App access control (`client/`). Work an app asked for runs later only while its grant stands (`delegation` in `server/apps.ts`, W9). |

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
| K1 | The workspace as an OAuth 2.1 authorization server for apps and programs, MCP with accounts ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| W4 | An account is no longer a member: membership moves to `modules/organization` | planned |
| W9 | Delegation for work that runs later: `Identity.delegation` answers what an app's grant lets it do now, and tasks an app asked for run with it or stop (AT-13). Personal tokens are not offered ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| X7 | "Connect an AI assistant": the address, the tools it lists, the scopes, the command line, the apps with access (AGF-016, AGT-12) | done |
| P1 | Company sign-in policy (ID-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Signing in confirms who someone is and gives no access
- A token a client presents is never passed on to another system
