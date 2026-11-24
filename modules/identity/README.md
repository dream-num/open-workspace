# Identity

Who is calling: accounts, signing in, sessions, and later the tokens programs present.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, K1, W9, K6, WA1 (the principal kind `agent`), EN1 (bounded sessions, back-channel logout), EN2 (browser keys, WebAuthn, DBSC, proofs), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-03, ID-04, ID-07, MCP-03, AG-02 to AG-04, AGF-030 to AGF-032 |
| Read first | [Guide: accounts](../../docs/guides/accounts.md), [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | `modules/identity/server/`, `platform/server-core/src/identity.ts`, and on the page `platform/client-core/src/account.ts`, `SignIn.tsx`, `AccountMenu.tsx`, `NoOrganization.tsx`. OpenID Connect sign-in and sessions work; a session works in one of its person's organizations, and switches and answers invitations through `/workspace-api/session/workspace` and `/workspace-api/invitations/<id>`. Apps and programs sign in through the workspace as an OAuth 2.1 authorization server (`server/apps.ts`, K1): registration, PKCE and device codes, refresh and revocation, the consent page (`Consent.tsx`), the account menu's apps with access, and Admin › Security › App access control (`client/`). Work an app asked for runs later only while its grant stands (`delegation` in `server/apps.ts`, W9). The account menu opens Connect an AI assistant with MCP and command-line setup, copyable client configurations and the person’s revocable app grants. The consent page names the account and the organization, lets the person choose another of either, and an approval carries both; a grant is listed under its organization and reaches it alone (K6, AGF-030). Service accounts, an organization's own callers of the principal kind `service`, are created, changed, rotated and revoked with `identity.serviceaccount.*` and in Admin › Security › App access control (`client/ServiceAccounts.tsx`), and sign in with the client credentials grant by a secret kept as its hash or by a registered key (`server/service-accounts.ts`, migration 170, [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)). Other modules ask which callers are service accounts through `SERVICE_ACCOUNTS` (`platform/server-core/src/service-accounts.ts`). A service account is not yet taken as a member of a shared drive, and the editors' version history does not yet show its name: both ask the directory of members ([DESIGN.md](DESIGN.md), Open). Each person's Workspace Agent is an account of the principal kind `agent` bound to them (WA1, [decision 0032](../../docs/decisions/0032-workspace-agent.md)): made at their first use with a name no member goes by, holding no credential and signing in nowhere, active while its person is an active member (`server/agents.ts`, `agent_accounts` of migration 179); other modules ask through `AGENT_ACCOUNTS` (`platform/server-core/src/agents.ts`). |

## Owns

- Users, outside identities bound by issuer and subject, sessions, sign-in attempts
- Sign-in providers behind `SignInProvider`
- Tokens for programs and what they are delegated
- Service accounts, their credentials, and the count of failed attempts to sign in with one
- The accounts of people's Workspace Agents, each bound to its person

## Offers to others

- `identify(request)` and the execution context's actor
- `identity.session.*` capabilities
- `SERVICE_ACCOUNTS`: whether an id is a service account of an organization, and its name
- `AGENT_ACCOUNTS`: a person's agent, made at their first use; whether an agent is someone's and active; its label, "Mochi · Ada's agent"

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | OpenID Connect sign-in, sessions, the sign-in page, the account menu | done |
| K1 | The workspace as an OAuth 2.1 authorization server for apps and programs, MCP with accounts ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| W4 | An account is no longer a member: membership moves to `modules/organization` | planned |
| W9 | Delegation for work that runs later: `Identity.delegation` answers what an app's grant lets it do now, and tasks an app asked for run with it or stop (AT-13). Personal tokens are not offered ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| K6 | Service accounts and consent ([decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)): the principal kind `service`, the client credentials grant with a rotated secret or a key, the consent page naming account and organization, Admin › Security › App access control with people's apps and service accounts apart | done: AGT-24, AGT-25 and AGT-26 pass over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/service-accounts.test.ts`). Left: a service account as a member of a shared drive (`modules/drive`), its name in the editors' version history (`modules/office`), and the organization's name in MCP's server information (`protocols/mcp`) |
| WA1 | The principal kind `agent`: an account bound to one member, with no credential, active while its person is a member ([decision 0032](../../docs/decisions/0032-workspace-agent.md)) | in progress: `server/agents.ts`, migration 179; held by `server/testing.ts` on both databases and `apps/api/src/workspace-agent.test.ts` |
| P1 | Company sign-in policy (ID-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Signing in confirms who someone is and gives no access
- A token a client presents is never passed on to another system
- A secret is shown once, in the answer that makes it, and kept only as its hash. It is never logged, put into an event or an audit record, or stored where an answer could be replayed (`oneTimeResult`)
- A service account has what it was given by name. Nothing here gives it a member's standing, a group or another organization
- An agent's account signs in nowhere and holds no credential: it acts only through the workspace's runs, on its person's actor
