# Identity

Who is calling: accounts, signing in, sessions, and later the tokens programs present.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, K1, W9, K5, K6, WA1 (the principal kind `agent`), K7, K8, EN1 (bounded sessions, back-channel logout), EN2 (browser keys, WebAuthn, DBSC, proofs), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ID-03, ID-04, ID-07, MCP-03, AG-02 to AG-04, AGF-030 to AGF-032, ACC-001 to ACC-009 |
| Read first | [Guide: accounts](../../docs/guides/accounts.md), [Architecture, section 8](../../docs/architecture.md#8-identity-organizations-and-authorization) |
| Depends on | `platform/server-core`, `modules/organization` |
| Today | `modules/identity/server/`, `platform/server-core/src/identity.ts`, and on the page `platform/client-core/src/account.ts`, `SignIn.tsx`, `AccountMenu.tsx`, `NoOrganization.tsx`. OpenID Connect sign-in and sessions work; a session works in one of its person's organizations, and switches and answers invitations through `/workspace-api/session/workspace` and `/workspace-api/invitations/<id>`. Apps and programs sign in through the workspace as an OAuth 2.1 authorization server (`server/apps.ts`, K1): registration, PKCE and device codes, refresh and revocation, the consent page (`Consent.tsx`), the account menu's apps with access, and Admin › Security › App access control (`client/`). Work an app asked for runs later only while its grant stands (`delegation` in `server/apps.ts`, W9). The account menu opens Connect an AI assistant with MCP and command-line setup, copyable client configurations and the person’s revocable app grants. The consent page names the account and the organization, lets the person choose another of either, and an approval carries both; a grant is listed under its organization and reaches it alone (K6, AGF-030). Service accounts, an organization's own callers of the principal kind `service`, are created, changed, rotated and revoked with `identity.serviceaccount.*` and in Admin › Security › App access control (`client/ServiceAccounts.tsx`), and sign in with the client credentials grant by a secret kept as its hash or by a registered key (`server/service-accounts.ts`, migration 170, [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)). Other modules ask which callers are service accounts through `SERVICE_ACCOUNTS` (`platform/server-core/src/service-accounts.ts`). A service account is not yet taken as a member of a shared drive, and the editors' version history does not yet show its name: both ask the directory of members ([DESIGN.md](DESIGN.md), Open). Each person's Workspace Agent is an account of the principal kind `agent` bound to them (WA1, [decision 0032](../../docs/decisions/0032-workspace-agent.md)): made at their first use with a name no member goes by, holding no credential and signing in nowhere, active while its person is an active member (`server/agents.ts`, `agent_accounts` of migration 179); other modules ask through `AGENT_ACCOUNTS` (`platform/server-core/src/agents.ts`). With `WORKSPACE_AUTH=accounts` the workspace keeps accounts of its own (K7, `server/own-accounts.ts`, migration 175, [decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md)): passkeys verified with `node:crypto` (`server/webauthn.ts`), passwords as versioned scrypt hashes (`server/password.ts`) with a TOTP second step and backup codes (`server/totp.ts`), accounts made once from invitation or set-up links, recovery by mail where `OUTBOUND_MAIL` is provided, by an administrator's audited link and from the server's machine (`apps/api/src/recover-account.ts`), the service accounts' limits on attempts (`server/attempts.ts`), and binding to a company's provider by an organization's rule; the sign-in page's steps (`SignIn.tsx`, `Join.tsx`) and Signing in and security in the account menu (`client/SecurityPage.tsx`). An organization requiring the second step, the list of sessions and the new-device notice are not built ([DESIGN.md](DESIGN.md), Open). The workspace is an OpenID Connect provider for the company's other tools (K8, `server/openid.ts`, migration 183): an organization's administrators register each tool as a sign-in app in Admin › Apps › Web and mobile apps (`client/SignInApps.tsx`) or with `identity.ssoapp.*`, with addresses compared exactly and the details it may receive; it signs in only that organization's members, on the consent page, and gets an RS256 ID token and the user's details for what was allowed, read afresh. Keys are made with `node:crypto`, sealed in the secrets, published ahead at the JWKS address and rotated (`identity.signingkey.*`); RP-initiated logout ends the session for a hint the workspace signed for that person, or on their answer (`EndSession.tsx`). Back-channel logout is not built. A native app opens one file in its WebView with `identity.embed.session.create` (K5, MOD-02): a short-lived session for that file alone, bound to the app's grant, with the person's role narrowed by the grant; the capability's contract is in `platform/core/src/embedding.ts` and it is served by the composition's embedding server, `apps/api/src/embedding.ts`, beside W10's portal sessions ([guide](../../docs/guides/embedding.md#in-a-native-apps-webview)). |

## Owns

- Users, outside identities bound by issuer and subject, sessions, sign-in attempts
- Sign-in providers behind `SignInProvider`
- Tokens for programs and what they are delegated
- Service accounts, their credentials, and the count of failed attempts to sign in with one or with a password
- Sign-in apps an organization registered (K8), their secrets as hashes, and the keys ID tokens are signed with, as references to the sealed secrets
- Accounts of the workspace's own: the address each signs in with, password hashes, passkeys' public keys, the second step's key as a sealed secret, backup codes and set-up and recovery links as hashes
- Service accounts, their credentials, and the count of failed attempts to sign in with one
- The accounts of people's Workspace Agents, each bound to its person

## Offers to others

- `identify(request)` and the execution context's actor
- `identity.session.*` capabilities
- `SERVICE_ACCOUNTS`: whether an id is a service account of an organization, and its name
- `identity.account.*`, `identity.passkey.*`, `identity.password.remove`, `identity.secondstep.disable`: a person's own ways in, to the page alone
- OpenID Connect for the company's tools (K8): `/.well-known/openid-configuration`, the JWKS, the user's details and signing out; `identity.ssoapp.*` to an organization's administrators, `identity.signingkey.*` to the deployment's
- `AGENT_ACCOUNTS`: a person's agent, made at their first use; whether an agent is someone's and active; its label, "Mochi · Ada's agent"
- `identity.embed.session.create`: to an app acting for a person, a session that opens one file in its WebView (K5)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | OpenID Connect sign-in, sessions, the sign-in page, the account menu | done |
| K1 | The workspace as an OAuth 2.1 authorization server for apps and programs, MCP with accounts ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| W4 | An account is no longer a member: membership moves to `modules/organization` | planned |
| W9 | Delegation for work that runs later: `Identity.delegation` answers what an app's grant lets it do now, and tasks an app asked for run with it or stop (AT-13). Personal tokens are not offered ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)) | done |
| K5 | The embedded editor for apps (MOD-02): `identity.embed.session.create` makes a short-lived session for one file and one app grant, with the editor's role from authorization; the page's mobile editor opens it at `/embed/editor?host=app` and talks to the app over its bridge | in progress: "an app opens, edits and saves a document without a browser session" passes over HTTP on SQLite and PostgreSQL (`apps/api/src/embedding-app.test.ts`); the browser case is in `tests/embed.spec.ts` |
| K6 | Service accounts and consent ([decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)): the principal kind `service`, the client credentials grant with a rotated secret or a key, the consent page naming account and organization, Admin › Security › App access control with people's apps and service accounts apart | done: AGT-24, AGT-25 and AGT-26 pass over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/service-accounts.test.ts`). Left: a service account as a member of a shared drive (`modules/drive`), its name in the editors' version history (`modules/office`), and the organization's name in MCP's server information (`protocols/mcp`) |
| K7 | Accounts of the workspace's own ([decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md)): passkeys, passwords with a second step, invitation links, recovery by mail, by an administrator and from the machine, limits on attempts, binding to a company's provider, the sign-in page's steps | in progress: ACT-01 to ACT-05 pass over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/own-accounts.test.ts`); the browser steps are in `tests/own-accounts.spec.ts`. Left: an organization requiring the second step, sessions listed and ended, a new-device notice, open registration and joining by domain (need mail) |
| K8 | The workspace as a sign-in service for other tools ([decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md), ACC-009): OpenID Connect discovery, ID tokens, the user's details and RP-initiated logout on the authorization server, tools registered by administrators | in progress: ACT-06 and its refusals pass over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/sign-in-service.test.ts`); the keys' rotation in `server/openid.test.ts`; the browser steps are in `tests/sign-in-service.spec.ts`. Left: back-channel logout (EN1), and what DESIGN.md lists under Open |
| WA1 | The principal kind `agent`: an account bound to one member, with no credential, active while its person is a member ([decision 0032](../../docs/decisions/0032-workspace-agent.md)) | in progress: `server/agents.ts`, migration 179; held by `server/testing.ts` on both databases and `apps/api/src/workspace-agent.test.ts` |
| P1 | Company sign-in policy (ID-07) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Signing in confirms who someone is and gives no access
- A token a client presents is never passed on to another system
- A password is kept only as a memory-hard hash; it, a code, a key or a link's token never reaches a capability's input or output, an event, the audit or a log
- A signing key's private half is kept only in the sealed secrets; it is never returned, logged or put into an event
- A sign-in app's token reaches the user's details and nothing else; it never reaches the API or MCP
- A secret is shown once, in the answer that makes it, and kept only as its hash. It is never logged, put into an event or an audit record, or stored where an answer could be replayed (`oneTimeResult`)
- A service account has what it was given by name. Nothing here gives it a member's standing, a group or another organization
- An agent's account signs in nowhere and holds no credential: it acts only through the workspace's runs, on its person's actor
