# Accounts and signing in

How identity works in the code today, and how to set it up. The target, with organizations, memberships and authorization per resource, is section 8 of [architecture.md](../architecture.md).

## Two ways to run

| `WORKSPACE_AUTH` | Meaning |
| --- | --- |
| `local` (the default) | A workspace of one's own. There are no accounts; every request is the same local person, the owner of the deployment's first organization, and may do everything |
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

**The first administrator.** With accounts, nobody administers the workspace until someone is named. On the server's machine, run `pnpm admin:first ada@example.com` with the server's settings; the address becomes its person's when they first sign in with it, verified by the provider, and Admin then appears in their apps launcher. The command runs once: with an administrator in place it refuses, and others are added in Admin ([decision 0012](../decisions/0012-settings-and-secrets.md)).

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

- **A session** is a random token in an `HttpOnly`, `SameSite=Lax` cookie. The database keeps its SHA-256. It lasts 30 days. Over https the cookie is `Secure` and carries the `__Host-` prefix.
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
| Passwords, email codes | Not built | Means keeping credentials ourselves |

Signing in and giving programs access are different things. People sign in with the ways above; programs get tokens from the workspace acting as an OAuth authorization server, as the next section says.

## Apps and programs

With accounts, the workspace is an OAuth 2.1 authorization server for the apps and programs people let act for them (K1, [modules/identity/server/apps.ts](../../modules/identity/server/apps.ts), [decision 0023](../decisions/0023-apps-sign-in-with-oauth.md)). Its metadata is at `/.well-known/oauth-authorization-server`, and the MCP endpoint's at `/.well-known/oauth-protected-resource/workspace-api/mcp`, so an MCP client finds its way in by itself.

- **Registering.** An app registers itself at `/workspace-api/oauth/register` (RFC 7591) as a public client, with the addresses it comes back to: HTTPS, a loopback address over HTTP on any port, or a scheme of its own (RFC 8252).
- **Signing in.** The app sends the person's browser to `/workspace-api/oauth/authorize` with a PKCE challenge (S256). The page asks the person, in the organization their session works in, whether the app may read, write, or administer as they can; `administer` is offered only to an organization's administrators. A program without a browser, such as the command line, asks `/workspace-api/oauth/device` for a code and the person confirms it at `#/device` (RFC 8628).
- **Tokens.** `/workspace-api/oauth/token` gives an access token for an hour and a refresh token for 30 days; a refresh token is replaced each time it is used, and one used twice ends the grant. `/workspace-api/oauth/revoke` takes a token back (RFC 7009). Codes and tokens are kept as hashes.
- **Calls.** A request with `Authorization: Bearer …` is the person, through the app: reading and writing as the grant says, administration only when it says `administer`. Every call asks again whether the grant stands, whether the person is still a member, and whether the organization allows the app.
- **Taking access back.** The person removes an app from the account menu's "Apps with access to your account"; an organization's administrators trust or block apps in Admin › Security › App access control, and the setting "Apps people may use" (`identity.appAccess`) lets them allow only trusted apps. Either way the app's next call is refused.

There are no personal access tokens: scripts sign in with a device code, as the command line does ([mcp.md](mcp.md#from-a-terminal)).

Work an app asks for that runs later, in a task, keeps the grant it came through. Before each attempt the worker asks again whether the grant stands, the person still belongs and the organization still allows the app, and runs with what the grant allows now; taken back, the task ends as refused and does nothing more (AG-04, AT-13). The audit log names the app a call came through.

## What each organization has

The deployment decides which modules the server loads (`WORKSPACE_MODULES`). Within that, each organization's administrators turn services on and off for their people in Admin › Apps › Overview, or with `workspace.module.turn` (EXT-11). The choice is the organization's setting "Services turned off" (`workspace.servicesOff`), changed with the version it was read at like any other.

A service that is off is off everywhere for that organization: its apps leave the launcher and their pages say so, its capabilities are in the catalog as `not_enabled` and refused over HTTP and MCP, its own routes and its collaboration answer 403, its tasks stop at their next attempt, and its subscribers are not handed the organization's events. What it already did stays done. Accounts, Organizations, Permissions, Admin and Drive cannot be turned off; their modules say so in their manifests (`essential`).

## What is not there

Synchronizing members from a directory by SCIM (P1); signing out at the provider; roles given to a group, and roles of one's own; apps that keep a secret of their own (confidential clients).
