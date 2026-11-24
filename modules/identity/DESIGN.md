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

## Accounts of the workspace's own (K7)

[Decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md), [requirements-accounts.md](../../docs/requirements-accounts.md) ACC-001 to ACC-008. The workspace signs people in itself, beside or instead of a company's provider.

### Ways to run

`WORKSPACE_AUTH=accounts` keeps accounts of the workspace's own. With `WORKSPACE_OIDC_ISSUER` and its client id it offers the company's provider as well; `WORKSPACE_AUTH=oidc` stays the provider alone, as before, and `local` has no accounts. The session's `methods` carries the own accounts as `{ id: "account", kind: "password" }` with no `start`: the page shows its own steps for it.

### Contracts

`platform/core/src/accounts.ts`: the routes under `/workspace-api/account/`, what each answers (`AccountStep`, `LinkSummary`, `WaysIn`), the reasons a password is refused, the capabilities `identity.account.get`, `identity.passkey.rename`, `identity.passkey.remove`, `identity.password.remove`, `identity.secondstep.disable` and `identity.account.recoverylink`, and the events `identity.account.created`, `identity.account.changed`, `identity.account.bound` and `identity.account.recovered`. `platform/server-core/src/memberships.ts` gains, by addition, `invitationLink` and `redeemLink`, which the organization module answers; `platform/server-core/src/outbound-mail.ts` is the port `OUTBOUND_MAIL` that whatever sends mail provides.

A password, a code, a recovery code, a link's token or a private key never appears in a capability's input or output, an event, an audit record or a log. That is why setting a password, adding a passkey and turning the second step on are routes of the sign-in protocol and not capabilities: a capability's input can be kept for an idempotent replay and is described in the audit, and a secret must reach neither. What only reads or removes is a capability, served over HTTP to the page.

### Data (migration 175)

- `account_logins` (address, user): the address an account of the workspace's own signs in with, one account per address
- `account_passwords` (user, hash, when): the scrypt hash, with its parameters and version inside it
- `account_passkeys` (credential id, user, name, public key as a JSON Web Key, COSE algorithm, signature counter, transports, made, last used)
- `account_second_steps` (user, the authenticator's secret as a reference to the sealed secrets, when confirmed, the last time step used)
- `account_recovery_codes` (user, SHA-256 of a code, when used)
- `account_links` (SHA-256 of the token, kind `setup` or `recovery`, the user or the address, who issued it, made, ends, used)
- `invitations.link_hash`: the SHA-256 of an invitation link's token, kept by the organization module

A ceremony in progress (a passkey's challenge, a password that waits for its code) is a row of `sign_in_attempts`, kept by the SHA-256 of its challenge or ticket and handed out once, like an OpenID Connect attempt.

### How it works

- **Passwords.** Kept only as `scrypt:<version>:<salt>:<hash>` from `crypto.scrypt`, version 1 being N = 2^17, r = 8, p = 1, a 16-byte salt and a 32-byte key (OWASP's Password Storage Cheat Sheet's scrypt floor), compared with `timingSafeEqual`. A hash of an older version is made again with the current one at the next sign-in, so the parameters can be raised by adding a version. At most two hashes run at once, so that a flood of attempts costs time and not the server's memory. A password is 12 to 128 characters with no rules about kinds of characters (NIST SP 800-63B; the requirements' proposal), refused with its reason when it is among the commonly used ones, made of one repeated character or a run, or the person's own address or name.
- **One answer.** An address nobody has, an account without a password and a wrong password get the same answer, `401` "Wrong address or password", after the same work: an unknown address is compared with a hash of the same cost. The address step itself asks the server nothing.
- **The second step.** A one-time code from an authenticator (TOTP, RFC 6238: HMAC-SHA-1, six digits, 30 seconds, one step either side), its secret sealed with the server's key in the configuration's secrets and shown once as a key and an `otpauth://` address; a code is taken once (the last step used is kept). Ten recovery codes of 80 bits each, shown once, kept as SHA-256, each used once. A password that is right but waits for its code answers `{ step: "code", ticket }`; the ticket lives five minutes and takes five wrong codes. A passkey needs no second step.
- **Passkeys.** WebAuthn verified on the server with `node:crypto` alone: CBOR and the authenticator data read here, the challenge single-use and five minutes long, the origin the workspace's page, the relying party its host name, user presence and user verification required, ES256, EdDSA and RS256 keys, a signature counter that must grow when the authenticator keeps one. Only `none` attestation is accepted: the page asks for none, browsers answer none, and nothing here depends on who made the authenticator; an attestation statement of another format is refused rather than taken unverified. Signing in with a passkey asks for no address: the credential names its account.
- **Limits on attempts.** The service accounts' (K6): the same store, `credential_attempts`, the same settings `identity.credentialAttempts` and `identity.credentialLockoutSeconds`, the same doubling delay, by the code in `server/attempts.ts` that both now use. A person's attempts count under `person:<SHA-256 of the address>`, so an address nobody has counts alike, and under the connection's address, shared with service accounts. Wrong second-step codes count under the account too. A blocked attempt is answered `429` with `Retry-After` before any password is looked at.
- **Invitations.** An account comes from a link: an invitation (`organization.invitation.create` with `link: true` answers the link once; by mail, `OUTBOUND_MAIL` sends it), or the set-up link `pnpm admin:first` prints in a deployment with accounts of its own. A link is a random 32-byte token in the page's fragment (`#/join/<token>`), kept as its SHA-256, taken once in one statement, and ends with its invitation (30 days) or after 24 hours. An account is made with the address the link was for; making it takes the link, and a second opening is refused. There is no sign-up without a link: open registration is off and cannot yet be turned on.
- **Recovery.** By mail where `OUTBOUND_MAIL` is there: `POST /account/recover` answers the same whether or not the address has an account, and sends a link that works once within `identity.recoveryLinkMinutes` (60). By an administrator: `identity.account.recoverylink` answers a link once (`oneTimeResult`), for `identity.administratorLinkHours` (24); it is a command, so it is in the audit log, and its use is recorded as `identity.account.recover`. An organization's administrator may issue one only for a member of theirs who belongs to no other organization, is not a deployment administrator and, unless the issuer is an owner, not an owner; a deployment administrator for anyone but another deployment administrator. From the server's machine: `apps/api/src/recover-account.ts <address>` opens the database itself, so it needs the machine; it issues a link for an owner or a deployment administrator, and does nothing while a link it issued is unused. A recovery link signs in and leads to Signing in and security; an account with a second step is asked for its code after a mailed link, not after an administrator's or the machine's. Using any link ends the account's other sessions.
- **Binding to a provider.** When a company's provider is offered beside the own accounts, an organization's administrators confirm the rule `identity.providerBinding`: `address` binds an identity the provider vouches for, with a verified address, to the account of the workspace's own with that address when that account is an active member of the organization, at its first sign-in through the provider. Without the rule nothing is bound, and the provider's person is a new account, as before (ID-04). `identity.ownSignIn` off then refuses a password or a passkey for a bound account that is a member, with the reason, once the password or passkey was right. Binding keeps the account's id, so its files, memberships and agent stay where they were.
- **The second step is not required yet by an organization** (Open).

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
- Requiring the second step in an organization (ACC-003): signing in with a password then has to enrol before the session counts, which needs a session state the page understands. Not built in K7
- A list of where a person is signed in, ending one, and telling of a sign-in from a new device (ACC-006). Not built in K7; recovery and a new password end the other sessions
- Open registration (ACC-004) and joining by a verified address at an organization's domain with an account of the workspace's own both need an address proved by mail. Nothing in the workspace sends mail yet (`OUTBOUND_MAIL` has no provider), so neither is built
- The commonly used passwords are a short list kept here. A check against a larger list, such as Have I Been Pwned's by k-anonymity, would call outside and is a choice for the owner
- Chrome refuses an IP address as a relying party, so the browser tests, which run at 127.0.0.1, cannot make a passkey; the passkey ceremony is tested over HTTP with a software authenticator
- Settled: no personal access tokens (the owner, 2026-11-21; decision 0023)
