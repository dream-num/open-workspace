# Accounts and signing in

How identity works in the code today, and how to set it up. The target, with organizations, memberships and authorization per resource, is section 8 of [architecture.md](../architecture.md).

## Three ways to run

| `WORKSPACE_AUTH` | Meaning |
| --- | --- |
| `local` (the default) | A workspace of one's own. There are no accounts; every request is the same local person, the owner of the deployment's first organization, and may do everything |
| `accounts` | Accounts the workspace keeps itself: passkeys and passwords, made from invitation links ([below](#accounts-of-the-workspaces-own)). With the `WORKSPACE_OIDC_*` settings a company's provider is offered beside them |
| `oidc` | Accounts. People sign in with an OpenID Connect provider; each has their own files and shares them with others of their organization |

Every way into the server asks `identify` in [platform/server-core/src/identity.ts](../../platform/server-core/src/identity.ts): the HTTP routes, the Univer SDK's endpoints including WebSocket upgrades, and the MCP endpoint. It turns a request into a `Principal` ([platform/core/src/api.ts](../../platform/core/src/api.ts)): a user, whether it is a person or an agent, scopes (`read`, `write`, and `admin` for the deployment's administrators), the organization it works in with its role there, and the app it acts through, if any. Modules see only the principal and never how someone signed in.

Any other value of `WORKSPACE_AUTH`, or settings that do not add up, stop the server at start with the reason. A server never runs open when it was meant to ask for a sign-in.

## Setting up accounts

Accounts are the [identity module](../../modules/identity/server/index.ts). The protocol and the checks on the ID token are done by `openid-client`, which is certified for OpenID Connect. Put the settings into `.env.local`, which is not committed.

| Setting | Meaning |
| --- | --- |
| `WORKSPACE_URL` | The address people open the workspace at, such as `https://workspace.example.com`; `http://localhost:5173` in development. Signing in comes back to it, and a session counts only for pages at this address |
| `WORKSPACE_OIDC_ISSUER` | The provider's address. It must be https; plain http is accepted only for a provider on the same machine |
| `WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET` | What the provider issued for this workspace. The secret stays on the server. A public client leaves it out |
| `WORKSPACE_OIDC_NAME` | The name on the sign-in button. `Single sign-on` when left out |
| `WORKSPACE_OIDC_DOMAINS` | Optional, comma-separated email domains. With it, only people with a verified address at one of them are admitted. Set it with a provider anyone can register at, such as Google, or anyone can sign in |

Register `<origin of WORKSPACE_URL>/workspace-api/sign-in/oidc/callback` with the provider as the redirect address. The server prints it when it starts.

**The first administrator.** With accounts, nobody administers the workspace until someone is named. With accounts of the workspace's own and nobody named, the server prints a set-up link when it starts (`Set up the workspace: …/#/setup/<link>`): it works once within 24 hours, each start prints a new one and ends the sessions of the last, and the set-up pages it opens make the administrator, or `open-workspace setup <link>` does from a terminal (FR1). Under a service the link is in the service's journal (`journalctl -u open-workspace`, or the launchd log), read by whoever may read that. Otherwise, on the server's machine, run `open-workspace admin first ada@example.com` with the server's settings and data directory (or `pnpm admin:first ada@example.com` in a source checkout); the address becomes its person's when they first sign in with it, verified by the provider, and Admin then appears in their apps launcher. The command runs once: with an administrator in place it refuses, and others are added in Admin ([decision 0012](../decisions/0012-settings-and-secrets.md)).

To try it without a provider, run the stand-in the tests use, `PORT=3011 node tests/support/oidc-provider.mjs`, and set the issuer to `http://127.0.0.1:3011`, the client id to `workspace` and the secret to `only-for-tests`.

## What happens when someone signs in

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Workspace server
    participant P as Provider
    B->>W: GET /workspace-api/session
    W-->>B: nobody, and the ways to sign in
    B->>W: GET /workspace-api/sign-in/oidc?return=#/…
    W-->>B: remembers the attempt, redirects to the provider (state, nonce, PKCE)
    B->>P: signs in
    P-->>B: redirects back with a code and the state
    B->>W: GET …/callback
    W->>P: exchanges code and PKCE verifier for an ID token; checks signature, issuer, audience, nonce
    W-->>B: starts the session (cookie), redirects to the address asked for
```

The rules the server holds to:

- **A session** is a random token in an `HttpOnly`, `SameSite=Lax` cookie. The database keeps its SHA-256. It lasts no longer than the organization it works in allows, `identity.sessionMaxHours`, counted from when the person signed in: 14 days by default (Google Workspace's default web session), set between an hour and 30 days in Admin. Over https the cookie is `Secure` and carries the `__Host-` prefix.
- **Back-channel logout.** Register `<WORKSPACE_URL>/workspace-api/sign-in/oidc/back-channel-logout` at the provider as the client's back-channel logout address (OpenID Connect Back-Channel Logout 1.0; the server's notes print it). When a person signs out or is disabled there, the provider posts a logout token; the workspace checks it against the keys the provider publishes, ends every session of that person and revokes every token their apps hold, and records it as `identity.session.end` in their organizations' audit logs. Sessions are ended by the token's subject: all of the person's, not only the one the provider names by `sid`.
- **Only the workspace's own page counts.** A request that names an `Origin` other than that of `WORKSPACE_URL` is treated as nobody. Since every entry asks `identify`, this holds for routes, the Univer endpoints and MCP alike.
- **A person** is known by the pair their provider gives: issuer and subject. Name, address and picture are taken from the provider at every sign-in.
- **The first person to sign in takes over the local workspace.** Their account gets the local user's id, so the files the workspace held before it had accounts are theirs, and so is the local person's place as the first organization's owner. Only a person who signed in counts: the local person's own row does not. After that everyone has their own files and sees another's only when it is shared with them.
- **Sharing** is within an organization ([design/permissions.md](../design/permissions.md)). Drive's Share dialog gives a member, a group or everyone in the organization a role on a file or folder: viewer, commenter, editor or manager, never more than one's own. A folder's grants reach everything inside it. Each file and folder has settings for who may see who has access, add people, copy content, take a copy out and comment, which a folder's settings cap and the organization's floors in Admin (Permissions) hold up. What is shared on its own appears under "Shared with me". Every request is checked against the grants as they are then: a grant taken away, a removal or a suspension holds from the next request. The organization's administrators manage any of its files in Admin › Apps › Files without opening it: who has access, each setting, a lock on a setting the file's managers cannot lift, and handing the file to another owner (W13).
- **Signing in makes nobody a member** ([decision 0020](../decisions/0020-organizations.md)). Each time someone signs in, the organization module looks up where they belong: an invitation to the address their provider verified, a verified domain of an organization that lets its domains in, or an organization open to everyone the deployment lets sign in, as the deployment's first organization is. A deployment's administrator who signs in while that first organization has no owner becomes its owner. Someone who belongs nowhere can only answer invitations.
- **A session works in one organization at a time**: the one its person last chose (`PUT /workspace-api/session/workspace`), else the first they belong to. `GET /workspace-api/session` lists their organizations and the invitations waiting for them, which `POST` or `DELETE /workspace-api/invitations/<id>` accept or decline. A suspension or removal holds from the next request. In the page, the account menu names the organization, switches to another and shows an invitation that arrived while one was signed in, with Join and Decline; someone in no organization is told so, with their invitations and Sign out.
- **Running an organization** is done in Admin, which its owners and administrators see in their launcher: Directory › Users (invite, change a role, suspend, remove), Directory › Groups, Account › Account settings (its name and who joins without an invitation), Admin roles and Domains (add one, put its TXT record into DNS, verify). The deployment's administrators also have Account › Organizations, where they make one and name its first owner by inviting them.
- **An attempt is used once.** It is kept on the server, tied by a cookie to the browser that started it, and forgotten after ten minutes. The `return` address must be inside the page (`#/…`), so signing in cannot be made to end on another site.
- **When signing in does not end in a session**, the browser comes back with `?sign-in-error=`: `denied` (the person cancelled at the provider), `not-allowed` (outside the admitted domains), `failed` (anything else; the reason is in the server's log).
- **Signing out** ends the workspace's own session. It does not sign the person out of the provider.
- **Programs present a token** the workspace gave them for a person ([Apps and programs](#apps-and-programs)); MCP answers a request without one with where to get it. A workspace of one's own needs none.

On the page, [workspace.tsx](../../platform/client-core/src/workspace.tsx) asks for the session before it lists any file. Someone unknown gets the sign-in page ([SignIn.tsx](../../platform/client-core/src/SignIn.tsx)) with one button per way the server reports, and returns to the address they asked for. Every header ends in the account picture and its menu ([AccountMenu.tsx](../../platform/client-core/src/AccountMenu.tsx)). When a session ends while the page is open, the next request is answered 401 and the page goes back to signing in.

## Other ways of signing in

A way of signing in implements `SignInProvider` in [provider.ts](../../modules/identity/server/provider.ts): `begin` gives the address to send the browser to, `complete` checks what comes back and says who it is. Keeping the attempt, admitting the person and starting the session are the module's and are not written again.

| Way | State | Note |
| --- | --- | --- |
| OpenID Connect | Built | Covers Google, Microsoft Entra, Okta, Keycloak, Auth0 and most company directories |
| OAuth 2.0 without OpenID Connect, such as GitHub | Not built | Each provider needs its own call for the profile |
| SAML 2.0 | Not built, and not planned inside the application | Put an identity broker (Keycloak, Authentik, Zitadel) in front and speak OpenID Connect to it |
| Passkeys and passwords | Built (K7) | Accounts of the workspace's own, [below](#accounts-of-the-workspaces-own) |
| Email codes | Not built | Depends on mail arriving and adds a third way to guard ([requirements-accounts.md](../requirements-accounts.md), Open) |

Signing in and giving programs access are different things. People sign in with the ways above; programs get tokens from the workspace acting as an OAuth authorization server, as the next section says.

## Accounts of the workspace's own

With `WORKSPACE_AUTH=accounts` the workspace signs people in itself (K7, [decision 0059](../decisions/0059-accounts-of-the-workspaces-own.md), [requirements-accounts.md](../requirements-accounts.md); [modules/identity/server/own-accounts.ts](../../modules/identity/server/own-accounts.ts)). How each thing is kept is in the identity module's [design](../../modules/identity/DESIGN.md#accounts-of-the-workspaces-own-k7).

- **The first administrator.** While nobody is named, the server prints the set-up link, which opens the set-up pages once: the administrator gives their name, address and organization there, then a passkey or a password (FR1). Or `pnpm admin:first ada@example.com` on the server's machine names them and prints a link that makes their account once, within 24 hours, and no set-up link is printed. Before anyone signed in, that account takes over the local person's files and the first organization.
- **Accounts come from invitations.** In Admin › Directory › Users an administrator invites an address and, where the workspace sends no mail, takes a link to share (`organization.invitation.create` with `link: true`); the link makes the account once and ends with the invitation. Someone signed in with that address joins with it instead. There is no sign-up without a link.
- **Signing in.** The page asks for the address, then offers the passkey first and the password as the other way, then the second step when it is on. A passkey is verified on the server with `node:crypto` and asks for the device's own check of the person, so it needs no second step. A password is 12 to 128 characters, refused when common or the person's own name or address, and kept as a scrypt hash. The second step is a code from an authenticator app, with ten backup codes shown once. An unknown address and a wrong password get the same answer.
- **Attempts** are limited with the service accounts' mechanism and settings: after `identity.credentialAttempts` (10) wrong passwords for an address, or ten times as many from one connection, attempts wait `identity.credentialLockoutSeconds` (60), doubling up to 15 minutes, and the answer is 429 with `Retry-After`.
- **Getting back in.** Where something provides the mail port (`OUTBOUND_MAIL`; nothing does yet), "Forgot password?" mails a link that works once for `identity.recoveryLinkMinutes` (60). Otherwise an administrator issues a link in Users (`identity.account.recoverylink`), shown once, working once for `identity.administratorLinkHours` (24), in the audit log both when issued and when used. The last owner runs `pnpm account:recover ada@example.com` on the server's machine; it prints a link for an owner or a deployment administrator, and does nothing while a link it printed is unused. A recovery link ends the account's other sessions and lets the person choose a new password without the old one.
- **Each person's ways in** are in the account menu, Signing in and security: passkeys by name, the password, the second step.
- **Moving to a company's provider.** Set the `WORKSPACE_OIDC_*` settings beside `WORKSPACE_AUTH=accounts`. An organization's administrators confirm the rule "Bind accounts to the company's sign-in service" (`identity.providerBinding`, `address`): at a member's first sign-in through the provider, the identity whose verified address is that member's becomes their account, with everything they had. Without the rule nothing is bound. Then "Members may sign in with a workspace password or passkey" (`identity.ownSignIn`) off refuses a bound member's password or passkey with the reason.

## Apps and programs

With accounts, the workspace is an OAuth 2.1 authorization server for the apps and programs people let act for them (K1, [modules/identity/server/apps.ts](../../modules/identity/server/apps.ts), [decision 0023](../decisions/0023-apps-sign-in-with-oauth.md)). Its metadata is at `/.well-known/oauth-authorization-server`, and the MCP endpoint's at `/.well-known/oauth-protected-resource/workspace-api/mcp`, so an MCP client finds its way in by itself.

- **Registering.** An app registers itself at `/workspace-api/oauth/register` (RFC 7591) as a public client, with the addresses it comes back to: HTTPS, a loopback address over HTTP on any port, or a scheme of its own (RFC 8252).
- **Signing in.** The app sends the person's browser to `/workspace-api/oauth/authorize` with a PKCE challenge (S256). The page asks the person whether the app may read, write, or administer as they can; `administer` is offered only to an organization's administrators. A program without a browser, such as the command line, asks `/workspace-api/oauth/device` for a code and the person confirms it at `#/device` (RFC 8628).
- **Which account, which organization.** The page names the account that is signed in and the organization the grant is for (AGF-030, [decision 0056](../decisions/0056-service-accounts-and-consent.md)): the one the session works in, until the person chooses another of theirs from the list. "Use another account" signs out and comes back to the same question. An approval carries the account and the organization that were on the screen, and the server takes none without them or for an organization the person is not in; nothing in the app's address chooses either or answers for the person, since only the request's own parameters reach the page. A grant is one per person, app and organization: someone in two approves twice, each token reaches its own organization alone, and the token endpoint's answer says which with `organization_id` and `organization_name`.
- **Tokens.** `/workspace-api/oauth/token` gives an access token for an hour and a refresh token for 30 days; a refresh token is replaced each time it is used, and one used twice ends the grant. `/workspace-api/oauth/revoke` takes a token back (RFC 7009). Codes and tokens are kept as hashes.
- **Calls.** A request with `Authorization: Bearer …` is the person, through the app: reading and writing as the grant says, administration only when it says `administer`. Every call asks again whether the grant stands, whether the person is still a member, and whether the organization allows the app.
- **Taking access back.** The person disconnects an app in My agents, from the account menu, where each grant is listed under its organization's name with its items, and an item or the whole grant is taken back on its own; an organization's administrators trust or block apps in Admin › Security › App access control, and the setting "Apps people may use" (`identity.appAccess`) lets them allow only trusted apps. Either way the app's next call is refused.

An app can include an RFC 9396 `authorization_details` array in its authorization or device request. For example:

```json
[{"type":"open_workspace_grant","actions":["read"],"resource":{"kind":"drive.file","id":"sales"}}]
```

Each selected detail creates one item under the token's existing grant. Omit the resource id for all reachable resources of its kind. The consent response uses the request index and a duration from the choices the server offered. `identity.app.grant.list` accepts an optional app id. `identity.app.grant.narrow` can drop actions, shorten the end or require confirmation. `identity.app.grant.revoke` takes back one item. The organization administrator can inspect a parent's items with `identity.grant.item.list`. These capabilities use HTTP or their underscore-separated MCP tool names. Per-call enforcement follows in AP2.

The organization settings `identity.grantDefault`, `identity.grantMaximum` and `identity.grantUntilRevoked` default to `P30D`, `P90D` and false. Their deployment variables are `WORKSPACE_IDENTITY_GRANT_DEFAULT`, `WORKSPACE_IDENTITY_GRANT_MAXIMUM` and `WORKSPACE_IDENTITY_GRANT_UNTIL_REVOKED`. In `identity.grantAppRules` (`WORKSPACE_IDENTITY_GRANT_APP_RULES`), each entry gives the client id, preferred duration, longest bounded duration and whether to offer an unlimited duration, for example `sales P1D P7D false`. The allowed values are `once`, `P1D`, `P7D`, `P30D`, `P90D` and, when enabled, `until_revoked`.

**My agents.** Each person's account menu opens My agents (AGP-040): their own Workspace Agent and every app they connected, per organization, with what each may do and the rules in effect, and what each did, by task. Activity is read from the audit record, so each task, act and grant carries the id Admin › Reporting › Audit and investigation shows for it (AGP-044). A person narrows or takes back one item, disconnects an app, pauses their own agent, and undoes an act where its capability declares an undo. Programs do the same with `identity.agent.list`, `identity.agent.pause`, `identity.agent.resume`, `identity.activity.list` and `identity.activity.undo` ([mcp.md](mcp.md)); an app reads only what it did itself. Administrators read a service account's activity in App access control (`identity.serviceaccount.activity.list`).

There are no personal access tokens: scripts sign in with a device code, as the command line does ([mcp.md](mcp.md#from-a-terminal)).

### Mention task credentials

When an agent first needs access, the mention author opens the consent link in the task view. The workspace names the app by its connector id and asks to read the thread, to reply in it to the organization's people, and to read the files named in the mention: each an item the author can untick or take back alone. A member can sign in from this page with up to 20 named files and return to the original task after approval. Retrying approval creates each item once. In a trusted-only organization an administrator can trust the agent by its connector id before anyone mentions it. Turning off or removing the connector, or holding its card for review, also stops credential use. Approving a new address does not transfer credentials issued to the previous address.

For a mention task, the connector redeems its one-use reference at `POST /workspace-api/oauth/token`. Send a URL-encoded form with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, the reference in `subject_token`, `subject_token_type=https://github.com/dream-num/open-workspace#task-reference`, and the connector's client in `client_id`, as the message's `credential.clientId` names it. Without it the exchange answers `invalid_request`; with another client's, `invalid_grant`. The reference lasts ten minutes. A second redemption, an expired reference or an ended task returns `invalid_grant`.

The response contains a bearer, its lifetime in `expires_in` seconds, and the issued scopes. An optional `scope` can narrow the author's granted `read` and `write` scopes. Asking for a scope the author did not grant returns `invalid_scope` and leaves the reference unspent. A connector that already redeemed the reference keeps using its first bearer when delivery of the same task is retried. The organization's administrator can set `identity.taskCredentialMaxSeconds` from 1 to 3600 for new bearers. A deployment can set its default with `WORKSPACE_IDENTITY_TASK_CREDENTIAL_MAX_SECONDS`. The default of 3600 seconds comes from the access token life in [decision 0056](../decisions/0056-service-accounts-and-consent.md).

Identity checks the mention author, connector, organization, active task and standing grant whenever it authenticates the bearer. Completion, failure, cancellation and grant revocation end access before the stated expiry. The capability routes and MCP take the bearer; the pipeline limits each call to the thread and files named in the task, and records it before giving its result. The page's other routes refuse it.

Work an app asks for that runs later, in a task, keeps the grant it came through. Before each attempt the worker asks again whether the grant stands, the person still belongs and the organization still allows the app, and runs with what the grant allows now; taken back, the task ends as refused and does nothing more (AG-04, AT-13). The audit log names the app a call came through.

## The workspace as a sign-in service for other tools

The company's other tools sign people in with their workspace account over OpenID Connect (K8, ACC-009, [decision 0059](../decisions/0059-accounts-of-the-workspaces-own.md); [modules/identity/server/openid.ts](../../modules/identity/server/openid.ts)). The workspace is the provider: its discovery document is at `/.well-known/openid-configuration`, and its issuer is the origin of `WORKSPACE_URL`. How each thing is kept and checked is in the identity module's [design](../../modules/identity/DESIGN.md#the-workspace-as-a-sign-in-service-for-other-tools-k8).

- **Registering a tool.** An organization's administrators add it in Admin › Apps › Web and mobile apps, or with `identity.ssoapp.create`: its name, the addresses it returns to after signing in and after signing out, and the details it may receive, any of name and picture (`profile`), the address (`email`) and the ids of the person's groups (`groups`). A tool that runs on a server gets a client secret, shown once and kept as its hash; a public one, in a browser or on a device, keeps none. Give the tool the issuer, the client ID and the secret, and the scopes `openid` and the details.
- **Who signs in.** Only the organization's active members, after they allowed the tool once on the workspace's page, which names the tool, the account, the organization and the details. A tool nobody registered, an address it did not register (compared exactly), an app that registered itself asking for `openid`, or a tool that was turned off gets nothing.
- **What the tool gets.** An ID token signed with RS256 (`iss`, `sub` the account's id, `aud`, `exp` an hour on, `iat`, `auth_time`, `nonce`, `at_hash`, and the claims of the details allowed and asked for), and an access token for an hour that reaches the user-details endpoint and nothing else of the workspace. No refresh token. Every client uses PKCE; `prompt` (`none`, `login`, `consent`, `select_account`) and `max_age` work as OpenID Connect Core 1.0 says. Each sign-in is in the organization's audit log as `identity.ssoapp.signin`.
- **Keys.** The keys are made by the server and published at the JWKS address; each private half is sealed with the server's key (`WORKSPACE_SECRET_KEY`) and never leaves it. A key signs for `identity.signingKeyRotationDays` (90, `WORKSPACE_IDENTITY_SIGNING_KEY_ROTATION_DAYS`); the next is published an hour before it signs. A deployment's administrator rotates at once with `identity.signingkey.rotate`, and after a leak withdraws the previous keys with it.
- **Signing out.** A tool sends the browser to the end-session endpoint with the ID token as `id_token_hint` and a `post_logout_redirect_uri` it registered: the workspace ends that browser's session and returns. Without the hint the page asks the person first. Other tools are not told (back-channel logout is not built).
- **Taking access back.** A person disconnects the tool in My agents, from the account menu; an administrator turns it off, narrows its details, rotates its secret or removes it. Each holds from the tool's next call.

## Service accounts

A program that works for an organization and for no person calls as a service account (K6, [decision 0056](../decisions/0056-service-accounts-and-consent.md), AGF-031; [modules/identity/server/service-accounts.ts](../../modules/identity/server/service-accounts.ts)). An organization's administrators create one in Admin › Security › App access control, or with `identity.serviceaccount.create`, with a name, what it is for and the member who answers for it.

- **What it is.** A principal of the kind `service` in the one organization it belongs to. It is nobody's member: it is not in the directory, takes no seat, has no session and cannot sign in to the page, and no person can sign in through its client. Its name stands where a person's would: in the audit log, as the owner of what it makes, in events.
- **What it has.** Only what it is given by name. A file's or a folder's managers, or an administrator from Admin, give it a role as they would a person, naming it as `{ kind: "user", id: <its id> }`; `authorization.grant.list` and the page say what it was given. It is not among "everyone in the organization" and in no group, so what is shared with all members is not shared with it. In its organization it stands as a guest does: nothing of the directory. A shared drive counts it as one of the organization's own, though, and takes it as a member with a role whether or not the drive lets guests in. Its scopes are `read` and `write`; `administer` counts only when an administrator gave it and the organization opens administration to programs (`workspace.mcpAdministration`), and never makes it an administrator of the deployment. It cannot create, change or re-key service accounts, its own included.
- **Its credential.** Either a secret the workspace makes from 32 random bytes, shown once in the answer that creates or rotates it and kept only as its SHA-256, or a key of the program's own, Ed25519 or P-256, of which only the public half is registered as a JSON Web Key; a private key sent by mistake is refused and not kept.
- **Signing in.** The OAuth client credentials grant at `/workspace-api/oauth/token` (RFC 6749, section 4.4): `grant_type=client_credentials` with the account's id as `client_id` and the secret, by HTTP Basic or in the form; or with `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and a `client_assertion` signed by the key (RFC 7523: `iss` and `sub` the account's id, `aud` the server's address or its token endpoint, `exp` at most five minutes ahead, a `jti` that is taken once). The answer is an opaque access token for an hour, for the scopes the account has, with no refresh token. A secret is compared in constant time with every credential of the account, and an account that does not exist gets the same answer at the same cost.
- **Rotation and revoking.** `identity.serviceaccount.rotate` gives a new credential and sets an end to the ones before it: they work for the overlap and stop then, and a token made with one of them never outlives it. The overlap is at most the organization's setting "Overlap when a service account's credential is rotated" (`identity.credentialOverlapHours`, 24 hours unless changed, 7 days at most, after the choices Stripe offers when a key is rolled); a rotation may ask for less, or for none. `identity.serviceaccount.revoke` ends every credential, or one, and every token made with them at once. Disabling an account refuses its next call and keeps its grants.
- **Attempts.** Wrong credentials are counted per account and per address. After 10 in a row for an account (`WORKSPACE_IDENTITY_CREDENTIAL_ATTEMPTS`), or ten times as many from one address, attempts are refused for 60 seconds (`WORKSPACE_IDENTITY_CREDENTIAL_LOCKOUT_SECONDS`), doubling with each further failure up to 15 minutes, after Microsoft Entra's smart lockout; the answer is 429 with `Retry-After` and is the same whether or not the account exists or the credential was right.
- **The audit.** Creating, changing, rotating and revoking are commands, so each is in the audit log with who did it, as is every grant given to the account and every call refused. The account's own sign-ins are recorded as `identity.serviceaccount.token`: issued, refused, or blocked. No record, event or log line holds a secret, a hash or an assertion.

## What each organization has

The deployment decides which modules the server loads (`WORKSPACE_MODULES`). Within that, each organization's administrators turn services on and off for their people in Admin › Apps › Overview, or with `workspace.module.turn` (EXT-11). The choice is the organization's setting "Services turned off" (`workspace.servicesOff`), changed with the version it was read at like any other.

A service that is off is off everywhere for that organization: its apps leave the launcher and their pages say so, its capabilities are in the catalog as `not_enabled` and refused over HTTP and MCP, its own routes and its collaboration answer 403, its tasks stop at their next attempt, and its subscribers are not handed the organization's events. What it already did stays done. Accounts, Organizations, Permissions, Admin and Drive cannot be turned off; their modules say so in their manifests (`essential`).

## What is not there

For the sign-in service: back-channel and front-channel logout, pairwise subjects, group names in the `groups` claim, and tools that cannot use PKCE ([modules/identity/DESIGN.md](../../modules/identity/DESIGN.md), Open). For accounts of the workspace's own: an organization requiring the second step, the list of where a person is signed in and the notice of a new device, open registration and joining by a domain, which need an address proved by mail ([modules/identity/DESIGN.md](../../modules/identity/DESIGN.md), Open). Synchronizing members from a directory by SCIM (P1); signing out at the provider; roles given to a group, and roles of one's own; apps that keep a secret of their own and act for people (confidential clients): only a service account has a secret. A service account as a member of a shared drive, and its name in the editors' version history, which both ask the directory of members ([modules/identity/DESIGN.md](../../modules/identity/DESIGN.md), Open).


### A new member’s first visit

An invitation link lets a new member choose a name and create their passkey or password. The next page names the organization and introduces the member’s own agent if the organization enabled Copilot with a model. **Enter workspace** opens the invited document or Chat space when it is shared with the member. Otherwise the member enters the organization home. The welcome can be reloaded after the invitation link is consumed. Programs can resolve their own current destination with `organization.invitation.arrival`.
