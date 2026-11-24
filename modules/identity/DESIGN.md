# Identity: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The server side holds the sign-in providers and the token service.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface SignInProvider { id: string; begin(returnTo: string): Promise<{ url: string; state: string }>; complete(answer: URLSearchParams, state: string): Promise<ExternalIdentity> }

interface TokenService {                       // W9: the workspace as an OAuth 2.1 authorization server
  authorize(client: ClientId, user: Id<"user">, scopes: string[], resources?: ResourceRef[]): Promise<Grant>;
  verify(token: string, audience: string): Promise<ExecutionContext | undefined>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `users`, `user_identities` (issuer, subject), `sessions` (hash, expires), `sign_in_attempts`: exist
- `oauth_clients`, `oauth_client_policies`, `oauth_grants`, `oauth_codes`, `oauth_tokens` (hashes, scopes, expiry, revocation): built (K1, migration 11)
- `service_accounts` (organization, name, purpose, who answers for it, scopes, its grant, state, version), `service_account_credentials` (kind, the secret's SHA-256 or the public key, the end of its overlap, revocation, last use), `credential_attempts` (failures under a key, blocked until), `service_account_assertions` (a signed assertion's id until it runs out), and `oauth_tokens.credential_id`: built (K6, migration 170). A service account's id is also a row of `users`, for its name, and of `oauth_clients` with one row of `oauth_grants`, which its tokens hang on. It has no row in `memberships`
- `agent_accounts` (organization, id, person, name, made, changed): built (WA1, migration 179). One per person and organization; no row in `users`, `memberships` or `user_identities`

## How it works

- A session is a random token in an HttpOnly cookie, kept as a hash; a request from another origin counts as nobody.
- A program gets a token for one grant: one person, one app, one workspace. What it may do is the person's permission narrowed by the grant's scopes (`read`, `write`, `administer`), and later by the task; every call reads the grant, the membership and the organization's word on the app again ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)).

- A service account (K6, [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)) gets a token for itself with the client credentials grant: for the scopes it was given and for no person. Every call reads the token, the account's state and its organization again. Its principal is of the kind `service`, in its one organization, with a guest's standing there, since that is the standing every module already narrows to what was shared by name; `administer` makes it an administrator of that organization only while the organization opens administration to programs, read on every call. Its principal carries `via`, naming the account's own client and grant, so that work it asked for which runs later (tasks, subscriptions) is checked against its standing through `Identity.delegation` as an app's is, and so that what is closed to apps (a person's list of apps, turning a flow on) is closed to it.
- A person's Workspace Agent (WA1, decision 0032) is an account bound to them for good, made at their first use by Copilot through `AGENT_ACCOUNTS`. It has no password, no identity and no session, so `identify` never answers with it. Whether it is active is read from the person's membership at every question, never kept, so a person removed or suspended takes it with them at once. Its name is checked against the names the organization's active members go by, whole or as their first word. The work it does carries it on its person's actor (`Actor.agent`): every module decides as for the person, and the authorization service narrows that by the agent's rules.
- Its secret is 32 random bytes of the server's making, kept as SHA-256: it is too long to guess, so a slow hash would buy nothing. A presented secret is hashed and compared with each of the account's credentials by `timingSafeEqual`, without stopping at a match; an unknown account is compared with nothing at the same cost and answered the same. A token is found by its hash, so the time a lookup takes says nothing of the token. A key's signature algorithm is the registered key's and never the assertion's choice.
- Rotation sets `expires_at` on the credentials it replaces, at most the organization's `identity.credentialOverlapHours` ahead, and lowers the expiry of the tokens made with them to it. Revoking sets `revoked_at` on the credential and on its tokens in one transaction.
- Failed attempts are counted per account, by the hash of the id presented so that an account that does not exist counts alike, and per address. Past the limit a key is blocked for a time that doubles with each further failure, up to 15 minutes; a blocked attempt is refused before the credential is looked at.
- The consent step takes an approval only with the account and the organization the page showed, from the workspace's own origin, with the person's session. The authorization endpoint hands the page the request's own parameters and nothing else.

## Interface

The sign-in page and the account menu follow Google's: the account chooser, and the panel under the account picture (measured). The sign-in page itself is not measured yet.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Confidential clients, with a secret of their own, for servers that act for people. An app's own account, for work nobody asked for in person, is the service account of K6
- A service account in a shared drive. Drive takes as a member of a shared drive only someone the directory of members knows (`Memberships.of`), and hides a shared drive from a guest unless the drive allows guests. So a service account can be given a role on a folder inside a shared drive that allows people outside it and guests, and cannot be made a member of the drive itself. Either Drive asks `SERVICE_ACCOUNTS` where it asks for a member, or the directory answers for service accounts; and whether a drive's "allow guests" should govern service accounts at all is a choice for the owner. AGT-25's "read on one Team Drive" waits for it
- A service account's name in the editors' version history and beside comments. Office asks `Memberships.people`, which leaves out whoever is not a member; `SERVICE_ACCOUNTS.people` answers the same question for service accounts and is not asked yet. The audit log, events and the owner of a file already name it
- What becomes of a service account when the member who answers for it leaves the organization. Today it goes on working and the page still names them
- Whether a rotation's overlap may be shortened afterwards without revoking, and whether an administrator should be told when a credential nears its end unused
- The address attempts are counted by is the connection's. Behind a proxy that is the proxy's unless the server is told to trust its forwarding header, which is the server entry's setting to add
- The organization's name in MCP's server information (AGF-030). The token endpoint's answer carries it; `initialize` is `protocols/mcp`'s to change
- Settled: no personal access tokens (the owner, 2026-11-21; decision 0023)
