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

For a mention, Automation supplies the live task through `MENTION_TASK_RECORD`. Identity checks its organization, author, connector, id and active state before issuing a reference, exchanging it, or authenticating the resulting bearer. Migration 258 binds both token kinds to the task, keeps a random dispatch nonce unique to the grant and task, records the approved recipient and keeps a durable end marker. One transaction consumes the reference and creates the bearer. Identity derives the reference with HMAC-SHA256 under the deployment key, so a retry can recover the same reference without storing it in clear text. A concurrent insert returns the winning nonce. After exchange, retrying the send preserves the bearer. An expired unspent reference can be renewed. Ending the task revokes its credentials, also when the worker ends the task before issuing a reference. Both issuers must have the same 32-byte deployment key; a key of any other length, an empty key file included, issues nothing (`unavailable`), since a reference derived from it could be worked out from its nonce.

Identity looks up the admitted connector through `MENTIONABLE.get` on use. This checks the current audience, enabled state and card review, including changes since dispatch. An administrator can list and trust an allowed connector before use, including a connector outside the administrator's own Chat audience. Identity reads Automation's public administrator catalog through the capability registry under the caller's authority. The trust decision or first admitted use creates the task-only OAuth client under the connector id. Ordinary OAuth grants cannot be requested for this client. A client-id collision with another kind of client fails closed.

For first consent, the live record reader also serves queued tasks and tasks waiting for a grant. Identity asks Authorization which current items cover the task targets. Automation and Identity use `mentionGrantDetails` for `read` on the thread, `reply` in it for the organization's people, and `read` on each named file. An item limited to an audience covers only an ask for the same audience. The local consent link carries the task binding and a digest of those details, so sign-in can preserve its bounded return address with 20 files. On display and approval Identity rebuilds the details, compares their digest and checks the author's current non-guest membership and the organization's trust. The first approval claims the task decision in the same transaction as the items and creation events. Concurrent and repeated approvals return to the task with the same decision. This first-party flow issues no authorization code.

Credential and consent reads remain closed after the task ends. A remote cancellation is Automation's: it is checked by the pipeline against the task's recorded reach under the original grant, and needs nothing of Identity.

The exchange requires `client_id`, and it must be the task's connector, which the task's message names (`credential.clientId`). An outside agent is a public client with no secret of its own here, so beyond that the binding rests on possession: whoever holds an unspent reference within its ten minutes and names the right client is given the bearer. The reference travels only in the A2A message to the connector's admitted address. The exchange reads the organization's `identity.taskCredentialMaxSeconds` through the configuration service. The stored expiry and OAuth `expires_in` describe the same interval. The exchange stores the issued scope ceiling. Each bearer use intersects it with the current personal grant. The default and upper bound come from the one-hour access token life in [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md).

`TASK_BEARER` returns the author's current principal with the task in `via.task`. HTTP and MCP map this to `ExecutionContext.delegation.task`. The pipeline reads the same task record after resolving the capability's resources, enforces its targets, uses and grant-item ceiling, and records every call made with it before giving its result (#470; AGP-071, AGP-084). Only capability routes and MCP take a task's bearer; general sign-in does not.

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
- A request for scopes alone names no item. `POST /oauth/request` answers `everything`: the durations the organization offers for the one item such an app is given, every act on every kind within its scopes (`scopeWideDetail`), and the default among them. The page shows it under the scopes as a box of its own, the only one that starts ticked, with how wide it is and its duration. `POST /oauth/consent` takes `selected` for it as for named items: index 0 with the chosen duration records the item; an empty list connects the app with no item, so each of its calls answers `approve_yourself`, and takes back a scope-wide item that stood from an earlier approval, publishing `identity.grant.item.revoked`; an answer without `selected` records it for the default duration, which is what a program that approves for itself in a test sends. Approving again while the item stands renews nothing. A sign-in app is given no item. The owner confirmed the arrangement on 2026-11-27 (requirements-agent-permissions.md, section 13, item 1): the item stays ticked by default, with the organization's default duration, and nothing else is added to it.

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

## The workspace as a sign-in service for other tools (K8)

[Decision 0059](../../docs/decisions/0059-accounts-of-the-workspaces-own.md), point 5; [requirements-accounts.md](../../docs/requirements-accounts.md) ACC-009 and ACT-06. The company's other tools sign people in with their workspace account over OpenID Connect, on the authorization server the workspace already is for its apps ([decision 0023](../../docs/decisions/0023-apps-sign-in-with-oauth.md)). Built after OpenID Connect Core 1.0, Discovery 1.0 and RP-Initiated Logout 1.0.

### What a sign-in app is

A tool that signs people in here is a **sign-in app**: registered by an organization's administrators, for that organization alone, in Admin › Apps › Web and mobile apps (after Google's console, where custom SAML apps are) or with `identity.ssoapp.create`. It is not an app that registered itself (K1): an app that registered itself cannot ask for `openid`, and a sign-in app cannot ask for `read`, `write` or `administer`. Its token reaches the user's details and nothing else of the workspace. An administrator gives it:

- a name, and optionally its home page;
- the addresses it comes back to after signing in, and after signing out, each compared exactly as registered: HTTPS, or HTTP at a loopback address for a tool on the same machine. No port is left open, no fragment is taken;
- the details it may receive, any of `profile` (name and picture), `email` (address and whether it is verified) and `groups` (the ids of the organization's groups the person is in, directly or through other groups);
- whether it is a server that keeps a secret (`confidential`, the default) or runs where nothing can be kept (`public`). A secret is 32 random bytes of the server's making, shown once when the app is made or its secret is rotated, kept as its SHA-256, and compared in constant time, as a service account's is (K6). Rotating ends the old secret at once: the administrator changes it in the tool as they rotate.

### Signing in

1. The tool sends the browser to the authorization endpoint with `response_type=code`, `scope=openid …`, a registered `redirect_uri`, `state`, a PKCE challenge (S256, required of every client as OAuth 2.1 has it, confidential ones included), and optionally `nonce`, `prompt` and `max_age`. A client id nobody registered, an address it did not register, or a disabled app gets an error page and no redirect (RFC 6749, 4.1.2.1). `openid` from an app that registered itself is `invalid_scope`.
2. The page names the tool, the account and the organization the tool is registered for, and lists the details it would receive: those the request asks for that the administrator allowed, and no others. A person who is not an active member of that organization is refused, with the reason, and Cancel sends the tool `access_denied`. Once the person allowed the tool, a later sign-in asks nothing until the tool asks for more, `prompt=consent` asks again, or the person removed the tool from "Apps with access to your account".
3. `prompt=none` answers at the authorization endpoint without showing anything: `login_required` without a session or with one too old, `consent_required` when the person has not allowed it yet, else a code. `prompt=login`, and `max_age` past, ask the person to sign in again: the page signs them out and comes back to the same request. The authorization endpoint turns `prompt=login` into `auth_after`, the time it saw the request, which the page hands back with the request; a sign-in before it, or before `max_age` allows, is not taken.
4. The code is good once for five minutes, bound to the app, the redirect address, the PKCE challenge, the `nonce` and the time the person signed in (`auth_time`, the session's start).
5. At the token endpoint a confidential app proves itself with its secret, by HTTP Basic or in the form (`client_secret_basic`, `client_secret_post`); a public one sends none. Failed secrets count under the app and the address with the limits on attempts of K6 and K7 (`server/attempts.ts`). The answer is an access token for an hour, which the user-details endpoint alone takes, and an ID token. No refresh token is given: a tool signs in again.

### The ID token

A JSON Web Token signed with RS256, the algorithm every OpenID Connect library supports and Core requires of a provider, with a key named by `kid`. It carries `iss` (the page's origin, the issuer of the discovery document), `sub` (the person's account id, which never changes), `aud` and `azp` (the app's client id), `iat`, `exp` (an hour later, as Google's ID tokens), `auth_time`, `nonce` when the request had one, `at_hash`, and the claims of the scopes granted: `name` and `picture`, `email` and `email_verified`, `groups`. A claim the administrator did not allow is never there, whatever the request asks for. The user-details endpoint (`userinfo`) answers the same claims, read afresh: the administrator's choice and the person's membership as they are now; a token of an app that was disabled or removed, of a grant taken back, or of a person no longer an active member is refused with `WWW-Authenticate: Bearer error="invalid_token"`.

### Signing keys

- An RSA key of 2048 bits, made with `node:crypto`. Its private half is kept in the sealed secrets (`SECRETS`, AES-256-GCM with the server's key) and only a reference to it in `signing_keys`; its public half is published at the JWKS address as a JSON Web Key. Nothing else ever holds the private half, and it is never logged, returned or put in an event.
- A key signs for `identity.signingKeyRotationDays` (90 days, after Okta, which rotates its keys about four times a year). Before its time ends a new key is made and published, and signs only an hour later, the time a JWKS may be cached here, so a tool that keeps the old set finds the new key in time. The key it replaced stays published a day longer than the last ID token it signed can live, then is dropped and its sealed secret forgotten.
- A deployment's administrators rotate at once with `identity.signingkey.rotate`; with `withdraw` the previous keys leave the JWKS at once, for a key that may have leaked, and the ID tokens they signed stop verifying. `identity.signingkey.list` shows the keys, never a private half.
- Several machines may make a key at the same moment; both are published, and the newest signs.

### Signing out

RP-Initiated Logout 1.0 at the end-session endpoint, by GET or POST, with `id_token_hint`, `client_id`, `post_logout_redirect_uri` and `state`. The address to return to must be one the app registered for signing out, compared exactly, and the app is known by `client_id` or by the hint's audience; otherwise nothing is redirected. A hint is checked with the workspace's own keys and issuer; it may have expired, since it only names who it was for. When the hint names the account the browser's session is, the workspace ends that session and returns to the tool. Without such a hint the page asks the person whether to sign out, since a link on any site could otherwise sign them out; their answer is taken only from the workspace's own page. Without a session nothing is ended and the tool is returned to. Telling the tools by back-channel logout when a session ends here is not built; the workspace takes the company's provider's back-channel logout (EN1, ENT-011).

### Data (migration 183)

- `sso_apps` (client id, organization, the addresses to return to after signing out, the details allowed, the secret's SHA-256 or none, when it was set, state, version, who made it, when): the app's name, home page and sign-in addresses are its row of `oauth_clients`, its grants rows of `oauth_grants`
- `signing_keys` (kid, algorithm, the public key as a JSON Web Key, the private key as a reference to the sealed secrets, made, signs from, retired, withdrawn)
- `oauth_codes.nonce`, `oauth_codes.auth_time`
- A session's start, `sessions.created_at`, is read as the time its person signed in

### Contracts

`platform/core/src/sign-in-service.ts`: the routes, the details (`ssoClaims`), `SsoApp` and what a creation or a rotation answers, the capabilities `identity.ssoapp.list`, `.create`, `.update`, `.rotate`, `.remove`, `identity.signingkey.list`, `.rotate`, and the events `identity.ssoapp.created`, `.changed`, `.rotated`, `.removed` and `identity.signingkey.rotated`. `ConsentRequestView` gains, by addition, `signIn`, `granted` and `reauthenticate`. Managing sign-in apps is administration: over HTTP and the command line, and over MCP where an organization opened administration to programs (decision 0024). Signing in itself is the protocol's and no capability; each sign-in a tool completes is in the organization's audit log as `identity.ssoapp.signin`.

## Sessions for an app's WebView (K5)

A native app opens documents on the page's mobile editors in a WebView (decision 0013, MOD-02). It holds an OAuth token for its person (K1) and calls `identity.embed.session.create { fileId, access? }` with it. Only an app acting for a person may: a browser session, a service account or an agent is refused. The session is W10's embedded session, kept as the hash of an opaque `owe_` credential in `embed_sessions` (no new table, no migration), with these differences:

- Its audience is `app:<client id>`, not a portal origin, so no organization setting lists it. In its place, every request to the embedded endpoints asks `Identity.delegation` whether the grant the session was made under still stands, and refuses a session whose grant is gone, belongs to another app, or that has no grant at all.
- It is for one file with an Office editor. Its access is `edit` when the person may edit the file and the grant holds `write`, else `read`; asking for `edit` without both is refused, asking for `read` narrows it. A file the person cannot see is not found.
- It lasts at most `EMBED_LIMITS.lifetimeSeconds` (600 s). The app renews it by creating another and sending it to the page, which keeps the open editor.
- Its answer is a credential, so it is `oneTimeResult`, refuses an idempotency key, and is left out of MCP and flows.

The capability is identity's in name and contract (`platform/core/src/embedding.ts`), and served by `apps/api/src/embedding.ts`, which already owns the session store, the embedded endpoints and the check that a kind of file has an editor (which needs the Office module, and a module may not reach another). The page's side, the WebView's entry and the messages over the app's bridge, is W10's embedded entry in `platform/client-core/src/embed/` ([guide](../../docs/guides/embedding.md#in-a-native-apps-webview)).

## Interface

The sign-in page and the account menu follow Google's: the account chooser, and the panel under the account picture (measured). The sign-in page itself is not measured yet.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Chat platform installations (AP8.2)

The installation address identifies the platform and its installation id. Administrator calls use the caller's organization. The callback verifies the exact body with the installation's credentials, as its connector declares them. Within one transaction it claims the delivery, stores the parsed mention or ignore code and publishes a text-free hand-over for a new mention from a linked speaker. Task creation follows in a later step.

An off or unknown installation returns the same 404. An active installation checks the signed destination even for ignored events because two installations of a Slack app can share a signing secret, and a Feishu key is checked against the app it was issued for. A signed event without a delivery id returns 400.

Identity derives readiness within the credential update transaction. The configuration repository joins the installation transaction on both databases, so a failure to publish the change rolls back the installation and its secret writes together.

The installation capabilities and events use the lowercase `identity.platform` namespace. [AP8 decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7184875420).

Creation returns a pending installation. An enabled installation becomes active as soon as it has every credential its connector declares and the bot user ID. Its first signed challenge or delivery for that destination sets `verifiedAt` once. While pending, the receiver answers signed challenges and acknowledges other signed deliveries with 200 without storing them. Active installations store a linked speaker's mention as `handed` in the event transaction or an ignored delivery as `ignored` with its reason. Disabled installations return the same 404 as unknown installations.

For account linking, migration 241 stores the address's SHA-256 digest, organization, platform speaker and expiry. The signed-in confirmation handler consumes the address, creates the link and publishes its event in one repository transaction. Each organization sets `identity.platform.linkLifetimeMinutes`, with a ten-minute default. [RFC 6749 §4.1.2](https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2).

### Linking a speaker (AP8.3, AGP-060)

The receiver looks up the organization and the verified speaker's platform, team and user inside the delivery transaction. A new delivery for a link with a live reply grant updates its last use and includes the account and delegation in the mention event. A retry leaves the use time alone. An unlinked or revoked speaker produces an ignored receipt with `not_linked` and no message text. The connector builds a speaker-only reply in the organization's language. If the connector answers `unsupported`, the receipt stands and nobody receives an address. After commit, the sender reads the installation's current credentials and sends the private reply through the guarded transport. The private reply never enters the task queue. A failed send ends the attempt, and a new mention gets a fresh address. [AP8 delivery decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7186315709).

The fragment opens the account card after ordinary sign-in. A tab keeps the token in session storage under a random local reference so that sign-in return URLs and the workspace's assistant context contain only that reference. Both page endpoints accept a token in the POST body. Preview reads the address in the active organization. Confirmation requires a same-origin person session and the preview's ETag in `If-Match`, derived from the session cookie, account, organization, address digest and offered access. It takes the speaker from the stored address. A different session or organization cannot confirm what the page showed. An unavailable address returns 410, a changed session with a stale preview returns 412, and attempting to link a speaker to a different account returns 409.

The personal list and removal capabilities use the caller's account and organization. Administrator listing returns link metadata for the current organization. Creating and removing links publish the speaker and account with the change. Grant checks and task delegation belong to AP1 and AP2.

## Sending through a chat platform (AP8.3)

When a credential that requests are sent with is entered and all of them are there, the installation update asks the connector to identify the bot. The guarded transport performs the lookup before the write transaction. Slack uses `auth.test`. Only a connector whose lookup returns `unsupported` accepts a hand-entered id. A rate-limited lookup stores the credentials and queues identification by the mark of what is sent with, which names secret references and never a secret. The worker applies the same readiness rule to the current credentials and preserves an administrator’s off switch.

Identity callers pass a credential-free connector request to `queuePlatformRequest(tasks, context, installationId, request)`. An unsupported operation returns immediately. The outside queue worker reads the active installation and opens its current credentials together, then sends over public HTTPS outside the transaction. The transport bounds both bodies to 64 KiB and follows no redirects. The connector reads the response. A rate limit puts the task back on the queue until the transport's Retry-After delay expires, or for the queue's usual backoff when the response gives no delay. [AP8 retry decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7186315709).

Each secret that is entered gets a fresh secret reference and clears the previous one. A revoked response switches off only the installation whose sending credentials are still the ones the request used. The same transaction records the change, its system audit entry and one notification task per revocation. Retries of that task use the same notification key. The view records `reason: "revoked"` and `revokedAt`, and the refused secrets among what is sent with are cleared; what deliveries are checked with stays. Turning the installation on again requires their replacement and clears the reason and time. Notifications tells active owners and administrators where installed. The event and audit record are available in every installation.

### A platform that encrypts, and one that issues its bearer (AP9)

Two steps exist for [Feishu](../../connectors/feishu/DESIGN.md) and are taken for any connector that has the interface's optional members. After `verify`, the receiver calls the connector's `open` with the same credentials and reads the delivery it returns; one they do not open is answered 401. Before a request, the sender calls `authorize` with the credentials, sends that exchange directly through the guarded transport and never queues it, and presents the bearer `authorized` returns. A connector without `authorize` names one credential in `sendsWith`, and that one is the bearer. An issued bearer is kept in the process, under a digest of what it was issued for, until a minute before it ends, and is dropped when a request fails as `unknown` or `revoked`. An exchange refused as `revoked` turns the installation off as a revoked token does. `sent` is given the request beside the response.

### A platform that signs only its time, and one that names its bearer's header (AP10)

[DingTalk](../../connectors/dingtalk/DESIGN.md) signs the time of a post and not its body, so a verified post proves only that DingTalk sent something under those headers. Where a connector has `signatureId`, the receiver takes the signature right after `verify`, by its SHA-256, in the same transaction as the rest of the delivery (`takeSignature`, migration 268). A post under a signature the installation already took is answered 200 and makes nothing, whatever its body; one without a signature to take is answered 401. The taken signatures are purged with the deliveries, after `identity.platform.deliveryRetentionDays`.

Where a connector names `bearerHeader`, the sender puts the bearer there, as it is, and not in `Authorization`. Identification hands the connector the installation's credentials that are no secret, for a platform whose call names one of them (DingTalk's robot code), and hands `identified` the request beside the response. Whether a manual bot id is refused is decided by the platform's `supports.identify`, not by building a request.

### Credentials by the ids a connector declares (AP9)

A connector declares what an installation keeps: an ordered list of `{ id, secret }`, and in `sendsWith` the ids requests are sent with. Slack declares `signingSecret` and `botToken`; Feishu and Lark declare `appId`, which is no secret, `appSecret`, `verificationToken` and `encryptKey`. Identity keeps nothing else and knows no platform's fields. `identity.platform.list` answers each platform's declaration, `identity.platform.installation.update` takes `credentials` as a map by those ids and refuses an id the platform does not declare, and a view lists every declared credential with `set`, and with `value` only where it is no secret.

A connector may also name, in `installationFrom`, the credential its installation's id is taken from (Feishu's `appId`; Slack has none). For such a platform `identity.platform.installation.create` refuses an installation id and keeps the row under a placeholder of the server's own, `pending:` and the local id, which a view never shows and the receiver answers 404 for. The view then has no `installation` and no `requestUrl`, and the manifest is written without an address. Entering that credential sets the installation's id to its value, after checking the same rule as the create input and that no other installation already has it (409), and clears `verifiedAt`, since another app's first request is still to come. The repository's `update` writes the id with the rest.

Migration 257 replaces the two reference columns by one `credentials` column on both databases: a JSON object by id, `{"ref": …}` for a secret in the secret store and `{"value": …}` otherwise. What the two columns held is not carried over, since nothing was released with them. [The helpers](server/chat-platform-credentials.ts) read exactly the declared credentials at the moment of use and hand them to `verify`, `open`, `authorize` and the sender; a field that was not entered is absent, and a connector verifies and exchanges nothing without what it needs.

## Chat platform setup in Admin (AGP-091)

[Chat platforms](client/ChatPlatforms.tsx) lists the registered platforms, every support flag and the current organization's installations. Creating one requires an app name and the destination ID the platform puts on its deliveries (the workspace ID for Slack, the App ID for Feishu and Lark), labelled with the platform's own name for it; a platform that takes it from a credential is not asked for it there, and the page says that it is entered with the credentials. Until it is, the detail is titled by the app's name and shows, in place of the request address, that the address appears once that credential is entered. The detail draws one input for each credential the platform declares, labelled by the message `identity.platformCredential.<platform>.<id>` in English and Chinese; a platform the page has no words for shows the field's id. A secret is a password input that only ever says whether it is set, and a value that is no secret is a text input beside its current value. Every read rebuilds the manifest from the stored app name and the public events address. The detail displays both on reload.

Credential inputs accept replacements and clear on submission. The response supplies each credential's presence, the state and the bot user ID. Saving what requests are sent with identifies the bot on platforms that support lookup. Other platforms have a manual bot ID field. The status card distinguishes missing credentials, an active installation awaiting first contact, receiving, and off. A revoked token shows its revocation time. An administrator can turn the installation off or back on. The page reads the list again on an installation change, on a live-channel reset and when the administrator refreshes the status. Removal asks for confirmation before calling the destructive capability.

## The page where a request is decided (AP3)

[`client/RequestsPage.tsx`](client/RequestsPage.tsx) is the app `requests`, without a tile or a menu entry: `#/requests/<id>` is what a notification, a refusal's `detail.request.link` and a link in an outside chat open, after signing in, and `#/requests` lists what waits for the person's decision and what they asked (AGP-030, AGP-033). It reads and decides through `workspace.request.*` and shows only what the server answers to this person.

It is drawn on the sign-in card with the consent page's classes (`consent consent-grants`), which is one column at a phone's width, and adds no style of its own. The title says who asks for what; the facts list the app the asking came through, whom it acts for, the resource, and for a confirmation the recipients, attachments with their versions, guests, audience and target version the approval is bound to, the rule that asks, who decides and until when. The approving button says what it does: "Let Ada edit" for access, "Allow this once, to chen@example.com" for a confirmation. Whoever asked sees where it stands and may take it back.

Those who answer for a service account are deciders of the type `identity.serviceaccount` (`server/index.ts`): a rule a level set to "ask first" asks them before the administrators (requirements, section 13).

## My agents (AP4)

[Decision 0069](../../docs/decisions/0069-agent-delegation-and-confirmations.md), item 7; [requirements-agent-permissions.md](../../docs/requirements-agent-permissions.md), section 6. Contract: `platform/core/src/agent-activity.ts`. Server: `server/my-agents.ts`. Page: `client/AgentsPage.tsx`, `client/AgentActivity.tsx`.

### What it is made from

- **Permissions** are the grants this module keeps (`oauth_grants`, the grant items of AP1) and, for the person's own Workspace Agent, its account (`agent_accounts`) with `paused_at` (migration 254). A person's own agent has no items: decision 0042's rules are its delegation (AGP-011), so the page shows the rules instead. The rules in effect, with the level that set each and its lock, come from whoever keeps them, through `INSIDE_AGENT_FEED`; where nothing does, the page shows the pipeline's own defaults (`defaultAgentPolicy`).
- **Activity** is read from the audit record and the tasks. Nothing is logged a second time. The pipeline writes on every record the task, the operation and, for an app's call, the grant items that allowed it (`platform/server-core/src/capabilities.ts`, migration 253), and for an agent's or app's call the acts it was, the resource it acted on or made, the way out a refusal named and the task it was queued as. The audit answers by task, operation, grant and agent, by an index on a person's records made through an agent.

### The three ids (AGP-044)

| Id | Is | Kept as |
| --- | --- | --- |
| Task | The task of a mention when the credential was made for one; else the chain the call belongs to (a run of the inside agent `copilot.run:<id>`, a flow's run, a queued task and the call that asked for it); else the call alone. A lone call its caller keyed is named by its operation, so that a retry, which arrives as another request, is the same task | `audit_log.activity_task` |
| Operation | One act. A retry under the same `Idempotency-Key`, and a task's step repeating the call it was queued for, carry the same id; anything else is an act of its own | `audit_log.operation_id`, and `ExecutionContext.operationId` for the capability |
| Grant | The person's grant to the app, as the token names it, with the items of it that allowed the call | `audit_log.grant_id`, `grant_items` |

"It was sent twice" is then read off: two tasks are two task ids; one retry is one operation recorded more than once (a step's `attempts`); one act shown twice is one record id. Admin's audit shows the same three and filters by each.

### A step

One step is one operation with every record of it. It is `done` when any attempt was; `refused` for `forbidden`, `unauthenticated` and `not_enabled`, with the resolution of AGP-034; `failed` otherwise; `waiting` when the refusal named a request, or the inside agent's module says a proposal waits; `decided` for what the inside agent decided without calling anything, which only its module knows. Deciding what waits is not done here (AP3's page, Copilot's proposals).

Undo is offered only where the act's capability declares one (AP1's `undo`), and only where the record holds all the inverse needs: something the act made, named by its result, or something it changed in place, named by its target (`platform/server-core/src/undo.ts`). The undoing is the person's own act, run through the pipeline with their access as it is now; its own audit record names the operation it undid (`operation.undoes`), which is how a step is known to be undone. An act with no declared undo says that it stands.

### Who reads what

A person reads the tasks done for them through every agent. An app reads the tasks it did for its person and nothing of their other agents; a service account reads its own; an organization's administrators read a service account's (`identity.serviceaccount.activity.list`, in App access control). A resource is named only where the reader may see it now: Drive's names are read as the reader, through the catalog, and left out when that is refused. Other kinds of resource are shown by kind and id.

### Without Copilot, without a model, without accounts

Identity looks `INSIDE_AGENT_FEED` up when a person opens the page (the token is `on-use`), and works without it. In a workspace without accounts the accounts module is not loaded; the server entry loads `localAgents` in its place, which serves My agents for the one person: no app holds a grant there and every program acts as that person, so only their own agent is told apart.

### Interface

The page follows the account pages beside it (Connect an AI assistant, Signing in and security): a title, a lead and a column of cards, with two tabs. Its measures are those pages', recorded in [docs/ui/sign-in.md](../../docs/ui/sign-in.md), "My agents"; nothing was measured anew, and it was not compared with Google's page in the batch that built it.

## Open

- The deciding page (AP3) was not compared with a Google screen: Google's consent screen, which the card follows, is recorded in `docs/ui/sign-in.md`, and nothing of Google's asks to confirm one act. It has no entry in the account menu; "My agents" (AP4) is where a waiting step is shown and opened from.
- The deciding page (AP3) names a decider by kind ("One person", "The shared drive's managers"), not by name: a request carries its deciders' keys, and the names are the directory's.
- **My agents: a task for an outside agent's separate calls.** Calls an outside agent makes one by one, outside a mention's task and without a chain, are each a task of their own: nothing in a request says they belong together. Whether a client may name its task (a header, an MCP `_meta` field) is the protocols' to add and the owner's to decide.
- **My agents: reads.** The audit records commands and refusals, and reads only inside a mention's task. An agent's ordinary reads are therefore not in its activity. Recording every read of an agent would grow the audit by an order of magnitude; whether to, and for which kinds, is the owner's.
- **My agents: waiting steps.** A step waits when its refusal named a request (`detail.request`, AGP-034). Until AP3 keeps requests, nothing names one for an outside app, whose "ask first" is refused with `approve_yourself`; and a request's present state will have to be read from AP3's service, which this page does not yet ask.
- **My agents: recipients and versions.** A step shows whom it was sent to and which version it wrote only where the capability's module notes them on its audit record (`noteAudit`). None does yet; a step shows that it reaches people or outside, from the capability's declaration.
- **My agents: names of resources other than Drive's.** A calendar event, a chat or a flow is shown by kind and id. A port that names any resource under its reader's access would serve this page and the consent page alike.
- **My agents: pausing without accounts.** Where the workspace has no accounts, no account of the agent is kept, so it cannot be paused here; Copilot's stop remains. Whether a workspace of one's own should keep the agent's account is the owner's.
- **My agents: pausing and outside apps acting on the agent.** A pause holds the agent's runs (Copilot's gate and the authorization service's limit). An outside app that calls `copilot.agent.wake` for its person is refused by the same limit only once the run makes a call.
- **My agents: the audience of its events.** `identity.agent.paused`, `identity.agent.resumed` and `identity.activity.undone` are published without a resource resolver, so the live channel brings them to nobody but subscribers who may read every event; the page reads again after its own actions.
- AP1 permits the workspace issuer and its canonical MCP URL as RFC 9396 locations. Should other same-workspace resource URLs be registered?
- A new consent item starts with confirmation off. A person can turn it on by narrowing. Should a future consent policy require it from the start?
- AP2 uses the private single-use flag and receipt. Does AP6 need to distinguish a single-use item in the public grant contract?
- Approving again with another duration while a scope-wide item stands changes nothing; the person narrows or revokes it in their account. Whether a new approval should replace the standing item's end is not settled.

- Back-channel logout ends every session of the person a logout token names by `sub`, never one session by `sid`: the workspace does not keep the provider's session id. Keeping it needs a column on `sessions` and a migration; whether to end only that session is the owner's to decide (EN1)
- A logout token's id is remembered in this process only, so two machines could each take the same token once. Ending sessions twice does nothing more, so this is safe; a shared store would make the check exact (EN1, several machines)
- ENT-011's "the provider is asked again when a session is renewed": sessions here are not renewed, they end at their organization's maximum and the person signs in again at the provider, which is asked then. A sliding session renewed by a refresh at the provider would need the provider's refresh token kept, sealed; not built (EN1)
- Confidential clients, with a secret of their own, for servers that act for people. An app's own account, for work nobody asked for in person, is the service account of K6
- What becomes of a service account when the member who answers for it leaves the organization. Today it goes on working and the page still names them
- Whether a rotation's overlap may be shortened afterwards without revoking, and whether an administrator should be told when a credential nears its end unused
- The address attempts are counted by is the connection's. Behind a proxy that is the proxy's unless the server is told to trust its forwarding header, which is the server entry's setting to add
- The organization's name in MCP's server information (AGF-030). The token endpoint's answer carries it; `initialize` is `protocols/mcp`'s to change
- Requiring the second step in an organization (ACC-003): signing in with a password then has to enrol before the session counts, which needs a session state the page understands. Not built in K7
- A list of where a person is signed in, ending one, and telling of a sign-in from a new device (ACC-006). Not built in K7; recovery and a new password end the other sessions
- Open registration (ACC-004) and joining by a verified address at an organization's domain with an account of the workspace's own both need an address proved by mail. Nothing in the workspace sends mail yet (`OUTBOUND_MAIL` has no provider), so neither is built
- The commonly used passwords are a short list kept here. A check against a larger list, such as Have I Been Pwned's by k-anonymity, would call outside and is a choice for the owner
- Chrome refuses an IP address as a relying party, so the browser tests, which run at 127.0.0.1, cannot make a passkey; the passkey ceremony is tested over HTTP with a software authenticator
- Sign-in apps (K8) that cannot send PKCE. OAuth 2.1 lets a confidential OpenID Connect client rely on `nonce` instead; some older tools do. Today every sign-in app must use PKCE (decision 0023); allowing a confidential app without it, by an administrator's choice per app, is the owner's to decide
- The `groups` claim carries the ids of the organization's groups, as Microsoft Entra's does by default. Their names would need a port from `modules/organization` that answers a group's name, which K8 could not add (the module is outside its parts)
- `sub` is the account's id, the same for every tool and organization (`subject_types_supported: public`). Pairwise subjects, one per organization or per tool, would keep tools of two organizations from matching a person; whether to offer them is the owner's to decide
- Whether an administrator may let a sign-in app skip the person's consent altogether, as Google's console does for apps it trusts. Today each person allows each app once
- Back-channel and front-channel logout to the tools signed in here: a tool is not told when the workspace's session ends. EN1 built the other direction, the company's provider signing people out of the workspace
- Whether an app's session for the WebView should move into this module once the session store and the editor check are ports of `platform/server-core` (K5). Today it lives beside W10's in `apps/api/src/embedding.ts`
- Whether an organization should be able to turn WebView sessions off for an app while leaving its other calls on. Today Admin › Security › App access control blocks the app as a whole, which ends them too (K5)
- Settled: no personal access tokens (the owner, 2026-11-21; decision 0023)
- EN2: verifying an assertion here uses the WebAuthn verifier K7 built with `node:crypto` (`server/webauthn.ts`), not SimpleWebAuthn as decision 0044 proposed: the batch that built EN2 added no dependency, and the verifier already takes ES256, EdDSA and RS256 with `none` attestation. Whether to replace it is the owner's to decide.
- EN2: DBSC is implemented after the W3C draft as Chrome ships it (`Secure-Session-Registration`, `Secure-Session-Challenge`, `Secure-Session-Response`, and the earlier `Sec-Session-*` names) and tested with a simulated browser only; no Chrome with DBSC ran against it.
- EN2: revoking one's own browser asks for a sign-in within `identity.browserRevokeSignInMinutes` (10 by default). The published source of that number is to be named; it is a setting meanwhile.
- EN2: a once-only proof id and a nonce are kept in the database (`browser_once`), so that several machines share them; each protected request costs a read and a write there. ENT-051's 10 ms at the 95th percentile was not measured.

## Settled by the owner

- **A shared drive's "allow guests" does not govern the organization's own service accounts** (2026-11-25). A service account keeps a guest's standing in its organization (nothing of the directory), but Drive counts the organization's own as internal members: a shared drive that keeps guests out still takes one, and turning guests off does not take it out of reach. One of another organization stays an outsider ([modules/drive/DESIGN.md](../drive/DESIGN.md), "Settled by the owner").

## Step 4

### A. A person's delegation to the installation (AGP-060)

When it is created, each installation registers its own OAuth `AppClient`. The client id belongs to the installation. The account link belongs to the organization and the verified `PlatformSpeaker` (platform, team, user). Resolve the `AppGrant` by **organization, linked account and this installation's client id**. Each installation has its own consent and reply authority. An unlink ends the affected installation grants and their items in the same transaction. Any other link relying on the revoked standing must ask for consent again.

- Registration uses `routes.oauthRegister` in `modules/identity/server/apps.ts` or the Identity-owned `AppsRepository.putClient(AppClient)`. `APPS_REPOSITORY`, `grantOf`, `putGrant`, `grant` and `grantItems` are in `modules/identity/server/apps-repository.ts`. The OAuth consent handler's `grantTo` creates or reuses the parent. Keep grant lifetimes and independently revocable items in AP1's tables.
- The base `AuthorizationDetail` requests `reply` on the installation's own `identity.app` client id. Its use is confined to a verified stored mention by this speaker, in that mention's conversation and thread. Linking offers this one item. Outside apps request access to files in their own OAuth consent. [Installation consent decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189422278) The tuple identifying the delivery determines the destination on the server.
- `platform/core/src/grant.ts` supplies `AuthorizationDetail`, `authorizationDetailsSchema`, `GrantItem` and `GrantDuration`. In `modules/identity/server/grants.ts`, `grantOffers` applies policy, `approvedItems` validates the selected items and durations and `recordGrants` records them inside the grant transaction. Choices are `once`, `P1D`, `P7D`, `P30D`, `P90D` and `until_revoked`, subject to the configured maximum. `revokeAppGrant` ends a parent. `identity.app.grant.list`, `identity.app.grant.narrow` and `identity.app.grant.revoke` manage the person's individual items. Administrators inspect them with `identity.grant.item.list`.
- The default export `Consent({ route, user }: { route: string; user: User })` in `platform/client-core/src/Consent.tsx` reads a `ConsentRequestView` (`platform/core/src/service-account.ts`) from `routes.oauthRequest` and submits the selected indices and durations to `routes.oauthConsent`. AP1 owns the shared consent rows and primary button. Until #453 exports them, the link page renders its reply row with the same consent skin. [Shared consent components decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189422278)
- Each row in `.consent-items` renders an offer from `asked.items`. Its `Checkbox` starts unchecked. Selecting it with `choose` reveals the `.consent-duration` select with the offer's default and permitted `choices`. The local helpers are `actionPhrases`, `rowLabel`, `durationLabel` and `approvalText`. Action and resource labels use `workspace.grantAct.<act>`, `workspace.grantNamed.<kind>` and `workspace.grantEvery.<kind>`. The other consent strings use `workspace.grant*` and `workspace.consent*`. The link flow keeps its own `identity.platformLink.*` text. The measurements are in [An app asking for access](../../docs/ui/sign-in.md#an-app-asking-for-access).
- A hands B a `Delegation` from `platform/core/src/api.ts` (client id, display name and grant id) and the linked account. `IDENTITY.delegation(grantId, user)` in `modules/identity/server/apps.ts` resolves the current principal. Recheck membership, installation and grant standing at delivery and at run time. Missing, revoked or expired reply authority takes the existing `not_linked` path and the speaker-only consent request.

### B. A person's Workspace Agent (AGP-090)

Identity owns the signed delivery, its destination and the bot sender. Copilot owns the run and the model. Identity uses `AGENT_RUNS`, `AgentRuns`, `AgentRunRequest` and `AgentRunUpdate` from `@open-workspace/server-core/agent-runs`. AP6 owns the shared contract. [AP6 contract additions](https://github.com/dream-num/open-workspace/issues/454#issuecomment-7188262595)

- **One task per delivery.** Accept `identity.platform.mention.received` with stream A's delegation. Resolve the linked person in the event organization and enqueue one `identity.platform.agent.run` keyed by the local installation id and signed delivery id. A retry reuses that task. These two ids are the whole queue payload. Reload the verified prompt, conversation and thread from the delivery. A mention names no files. The task's reach comes from the speaker's grant items for this bot. Recheck them at execution and send the answer to the delivery's conversation and thread. [AP8 task decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7188261818)
- **The speaker's tools.** Call `start({ task, prompt, tools: "own" }, context, report, signal?)` with that task's id. A mention of the workspace bot runs the speaker's own Workspace Agent under the person's rules. The request omits both `connector` and `operations`. Pass the resolved person's `ExecutionContext.delegation` separately. The provider owns the person's agent tools and applies the person's policy and access. The installation's grant covers the reply to the verified delivery. [AP8 tools decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7188261818)
- **No model.** If a model is missing, the port returns `{ reason: "no_model" }` before running or reporting any update. Send one private notice telling the speaker the workspace's agent is unavailable. Nothing is posted to the conversation or thread, including a queued state. [AP8 model decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7188261818)
- **Waiting for input.** On `waiting_for_input`, post the localized waiting state with a link to the workspace task view. The person the task runs for signs in there to see the question and answer it. A reply in the platform thread cannot answer the question. [AP8 waiting decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7188261818)

The reporter also receives queued, running, completed, failed and cancelled updates. Identity admits the run for the same delivery resource and reply act as `identity.platform.mention.reply`. It enqueues each send with the running task's context. The sender rechecks the captured grant and delivers updates in order.

One use of `reply` covers one admitted delivery, including its state changes and final answer. The receipt names the delivery task as its root. A send that task starts for the delivery presents the root's receipt. Today the sender passes the parent's task ID in the enqueue context, but the queue stores neither a parent nor a root on the child. AP2's receipt lookup matches only the stored task ID. The SQLite test `one use of reply covers the states and answer of its admitted delivery` awaits AP2's queue and receipt change. [Decision on one use and task ownership](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189326225) · [AP2 receipt work](https://github.com/dream-num/open-workspace/issues/459)

Identity owns the account page at `#/platform-task/<id>`. The waiting notice links there using the workspace's public URL. The private task checkpoint holds the current question. The three `identity.platform.task` capabilities verify the task kind, organization and person before reading the original signed mention and its installation. They return the same missing-task error to every other person, including administrators. Removing an installation or expiring its signed delivery also removes access to the mention. A cancel request reaches the worker through the abort signal passed to `AGENT_RUNS.start`. The page will join **My agents** in AP4.

Copilot supplies the production run provider on AP6. The SQLite acceptance tests inject that provider and a function that hands the owner's answer to its waiting run. Until AP6 supplies the answer operation, the production answer capability reports that the service is unavailable and the page keeps the person's draft.

### C. Scheduled work as the organization (AGP-061, AGP-012)

The administrator chooses the local installation, conversation, service account and Drive folder or shared drive (`sourceId`). Its first kind is a weekly report at a local start time in an IANA time zone with an explicit DST policy. Validate the organization and active account through `SERVICE_ACCOUNTS.of`. Resolve that account's own standing for enqueue and again at execution. AP2 checks its resource ACLs and admitted task targets. The service posts through the same sender as B. No person's grant is part of a schedule.

AP1 declares `read`, `create`, `edit`, `rotate` and `revoke` on `identity.serviceaccount` for management of those accounts. An installation schedule configures the bot. Its add, list and remove capabilities declare `edit`, `read` and `edit` on `identity.app`, with remove as the undo for add. Stream C still checks the administrator's role and organization when managing the schedule.

Migration 243 stores the source catalog ID, weekly rule and next UTC occurrence. A delayed worker task advances the occurrence and enqueues the report in the same transaction. The timer can keep time while an installation or account is off. The report task and its sender carry the service account's own grant. At execution Identity reloads the schedule, installation and account. A checkpoint commits with the sender task so a retry cannot enqueue a second post.

The report covers the last completed calendar week at the scheduled occurrence, using the organization's first weekday and time zone. The worker runs `drive.file.list` as the service account. It checks read access to the named container and uses the Drive documents port for current metadata within it, including descendants. It excludes unreadable and protected files the account cannot open. A file created and then edited that week counts once as added. The bot posts localized totals and the number beyond the ten newest files. Each of those ten names labels a structured HTTPS link to the file on the configured workspace origin. The connector renders the links after the report text, newest first. A platform without link support gets the names as plain text. Opening a file checks the reader's own access. [Decision on issue #455](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189284456).

The last line of the report text says it covers files added or changed that week that are still in the source. A quiet week states that limit in one line. Drive supplies each file's current parent, creation time and last change time. A later edit can hide an earlier edit during the week. Files moved out of the source or deleted during the week are absent. Drive owns any future capability for reading a source's activity over a period. [Weekly report and link decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7189969269).

A refused read is audited as the account and posts a generic notice in the organization's language. Removing the schedule stops queued reports that have yet to hand a post to the sender.

### Repository and file ownership

| Stream | Server, database and tests |
| --- | --- |
| A | `chat-platform-grants.ts`, the receiver, existing link and consent files, and the installation grant provisioning hook. Use the bound `PLATFORM_GRANT_REPOSITORY` and its two `chat-platform-grants.ts` drivers for installation-specific data. Use `APPS_REPOSITORY` for grant items. Own `schema/chat-platform-grants.ts` (242) and the existing link tests. |
| B | `chat-platform-agent-runs.ts` and new `chat-platform-agent-runs.test.ts` cases. Inject the published server-core port, read the stored delivery and use the task queue. Ask before using 244. |
| C | `chat-platform-schedules.ts`, a new schedule repository and its SQLite/PostgreSQL drivers, `schema/chat-platform-schedules.ts` (243) and new schedule tests. Fill the bound `PLATFORM_SCHEDULE_REPOSITORY` and both `chat-platform-schedules.ts` drivers. |

The registration hooks own their optional service lists. The receiver and the link page receive the apps repository and Identity's current-principal resolver through the chat services. B and C use the established sender entry points without editing the sender. The API binds `database.platformGrants` and `database.platformSchedules` on both engines. A and C fill their own interfaces and factories. B uses the stored delivery and task queue.

### Stream A implementation

Migration 242 registers existing installations as OAuth clients and binds each new consent address to its local installation. A confirmed speaker can grant more than one installation. Each handed delivery records the id of the reply item that admitted the mention. Revoking the parent ends those delivery bindings, including when AP1 later reuses the grant id. The `identity.platform.mention.reply` capability takes `installationId`, `deliveryId` and `text`. Its authorization target is the signed delivery under the installation client. The resolver checks the speaker and original grant, and the connector takes the destination from the stored mention. Queueing the answer preserves the delegated caller and the admission decision for the worker.

A renewal points the speaker’s link at the newly approved item and records a new consent in their activity. Each delivery keeps its original item as its authorization parent, including when two consents overlap. It admits later mentions. Explicit replies, agent updates and queued sends require the original item and a live delivery task. A single-use receipt covers the remaining output of the root that consumed it. If the item ends during a run, the bot sends the linked speaker one private notice in the original conversation. Removing the link revokes the parent and its items. [Reply renewal decision](https://github.com/dream-num/open-workspace/issues/455#issuecomment-7190103944)

### Open

- AP6 must provide a way to deliver the signed-in owner's answer to the matching pending question, once, including when another process runs the agent. Identity checks ownership and waiting state before handing over. The present run port exposes only `start` and its abort signal. [AP6 approval delivery](https://github.com/dream-num/open-workspace/issues/454#issuecomment-7188241671)
