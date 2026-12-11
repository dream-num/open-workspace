---
name: admin-sign-in
description: Setting up how people sign in to the workspace - the company's directory by OpenID Connect, accounts the workspace keeps itself, moving from one to the other, the organization's domains and who joins without an invitation, and how long a session lasts. For an administrator's agent; read it before changing anything about signing in, since a mistake locks people out.
metadata:
  version: "{{version}}"
  audience: administrators
---

# Signing in

Open Workspace {{version}}. Use this when an administrator wants people to sign in with the company's identity provider (Google, Microsoft Entra, Okta, Keycloak and most company directories speak OpenID Connect), with accounts of the workspace's own (passkeys and passwords, made from invitation links), or both; and when they decide who becomes a member. Signing in makes nobody a member: membership comes from an invitation, a verified domain the organization lets in, or an organization open to everyone the deployment lets sign in.

How people sign in is the **deployment's**: variables of the server, read when it starts, set by whoever runs the server's machine. What follows from it for one organization (domains, who joins, binding accounts, session length) is its administrators', in Admin. Everything here changes how people sign in: rule 2 applies to every step.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:admin.setting.list` with scope `deployment` shows how the deployment signs people in: `setting:workspace.auth` (`local`, `oidc`, `accounts`), `setting:workspace.url`, `setting:workspace.oidc.issuer`, `setting:workspace.oidc.clientId`, `setting:workspace.oidc.name`, `setting:workspace.oidc.domains`, and for `setting:workspace.oidc.clientSecret` only whether it is set.
- `capability:organization.organization.get` answers the organization's name, who may join it without an invitation, and the caller's role.
- `capability:organization.domain.list` lists its domains with whether each is verified; `capability:organization.invitation.list` the invitations not taken up; `capability:organization.member.list` its members with their roles and how they joined.
- Ask who the deployment's administrators are and whether one of them is at hand: the steps on the server's machine are theirs.

## Steps

### The company's directory, by OpenID Connect

1. The administrator registers the workspace at the provider (Outside the workspace, 1) and gives you the issuer's address and the client id. Neither is a secret. The client secret never comes here.
2. On the server's machine, whoever runs it sets, where the server reads its variables (the deployment's environment file; `.env.local` in a copy of the repository): `WORKSPACE_AUTH=oidc`, `WORKSPACE_URL` (the address people open, https), `WORKSPACE_OIDC_ISSUER`, `WORKSPACE_OIDC_CLIENT_ID`, `WORKSPACE_OIDC_CLIENT_SECRET` (left out for a public client), optionally `WORKSPACE_OIDC_NAME` (the name on the sign-in button) and `WORKSPACE_OIDC_DOMAINS`. With a provider anyone can register at, such as Google, `WORKSPACE_OIDC_DOMAINS` is not optional: without it anyone can sign in.
3. They restart the server. Settings that do not add up stop it at start with the reason; it never runs open.
4. **The first administrator**, where nobody administers yet: on the server's machine, `pnpm admin:first <address>` with the server's settings. The address becomes its person's at their first sign-in. It runs once.
5. Check the redirect address with the administrator: the server prints it at start, and it is `<origin of WORKSPACE_URL>/workspace-api/sign-in/oidc/callback`.

### Accounts of the workspace's own

1. On the server's machine: `WORKSPACE_AUTH=accounts`, `WORKSPACE_URL`, and a restart. With the `WORKSPACE_OIDC_` variables beside it, the company's provider is offered as well.
2. The first administrator: `pnpm admin:first <address>` prints a link that makes their account once, within 24 hours. The link is a secret: it is theirs to open, not yours to see.
3. Accounts come from invitations. `capability:organization.invitation.create` with the address and role invites someone; where the workspace sends no mail yet (see `admin-workspace-mail`), the administrator takes a link to share in Admin › Directory › Users instead. Do not ask for `link: true` yourself: the answer would carry a single-use link into this conversation.
4. Someone locked out: an administrator issues a recovery link in Admin › Directory › Users, shown once. The last owner runs `pnpm account:recover <address>` on the server's machine.

### Moving from own accounts to the company's directory

1. Set the `WORKSPACE_OIDC_` variables beside `WORKSPACE_AUTH=accounts` and restart.
2. `setting:identity.providerBinding` to `address`: at a member's first sign-in through the provider, the identity whose verified address is that member's becomes their account, with everything they had. Left `off`, nothing is bound and a second account would be made. Ask first, and have one person try before everyone is told.
3. Only when every member is bound: `setting:identity.ownSignIn` off refuses a bound member's password or passkey with the reason. Members not bound to the provider are not affected, so nobody is locked out by it; still ask first.

### Who becomes a member

1. `capability:organization.domain.add` answers the DNS TXT record for a domain; the administrator publishes it (Outside, 2); `capability:organization.domain.verify` then looks for it.
2. `capability:organization.organization.update` with `joinPolicy`: `invitation` (only those invited), `domain` (also people with a verified address at a verified domain), `anyone` (everyone the deployment lets sign in). Say which people the change lets in before making it.
3. `capability:organization.member.update` changes a role, suspends or reactivates a member; `capability:organization.member.remove` removes one. Owners alone make owners, and the last owner stays one.

### How long a session lasts

The page is Admin › Security › Session control. Both settings hold from each caller's next call: shortening one signs out, or refuses, everyone whose sign-in is older than the new length. Say so, and ask first.

- `setting:identity.sessionMaxHours`: hours after signing in that a person signs in again in a browser, in this organization: 336 (14 days) unless changed, between an hour and 30 days.
- `setting:identity.appSessionMaxHours`: hours after a person signed an app in that they must sign it in again: 16 unless changed, between an hour and 30 days. Past it the app's tokens are refused and its refresh answers `invalid_grant`; what the person allowed the app stands. Service accounts are not affected.
- `setting:identity.appSessionScope`: which apps that length holds for. `administration`, unless changed: only apps a person let administer, which is what you are if you can change this; an assistant or the command line that does not administer follows `setting:identity.sessionMaxHours`. `all`: every connected app. Either bounds the token you are calling with: a shorter value may end this conversation's own access until the administrator signs you in again. A terminal its person trusts is held to the same length.
- `setting:identity.appSessionTrustedExempt`: on lets the apps the organization marked Trusted in App access control go on until their grant ends. Off unless changed.

### Requiring a second step or a security key

The page is Admin › Security › Authentication. Each holds from each member's next call: a member who signs in with a workspace password and has not set up what is required reaches nothing but the step that sets it up. Members who sign in through the company's sign-in service are not affected. Say who will be asked, and ask first.

- `setting:identity.secondStep`: `required` asks every member for a code from an authenticator app, or a passkey, after their password; `optional`, unless changed, leaves it to each person. Set it for a group with its `groupId` to require it of that group alone; a group may only make it stricter.
- `setting:identity.secondStepFrom`: a date as YYYY-MM-DD from which the second step is required, so that people can be told first. Not set: at once.
- `setting:identity.secondStepEnrollmentDays`: days a new member has, from when their account was made, before either requirement applies to them. 0 unless changed.
- `setting:identity.securityKey`: `required` asks for a security key, a passkey whose authenticator says it cannot be synced; a password, a code or a synced passkey is then not enough. Usually set for a group. Before you require it, ask whether those people have a key: without one they cannot get in.
- Someone who lost their authenticator and their backup codes: `identity.secondstep.reset` (an account capability, offered where the workspace keeps accounts of its own) with their `userId` takes their second step off and signs them out everywhere, their apps too; where it is required, they set it up again at their next sign-in. Where they had none, nothing changes.
- Someone who lost a passkey or security key: `identity.member.passkey.list` with their `userId` shows their passkeys, security keys marked; `identity.member.passkey.remove` with its `id` removes it and signs them out everywhere. Where a key is required they add another at their next sign-in. Before requiring security keys of the whole organization, list the administrators' passkeys and say who has none.
- `setting:identity.secondStepApplies`: off for a group exempts its members from the second step the organization requires, as in Google Workspace; set it with the group's `groupId`. It cannot be undone, shows no code and signs nobody in. Do it only once the administrator knows it is that person who asks.

### The password policy

The page is Admin › Security › Password management. Each holds for passwords chosen from then on and, where said, at each member's next sign-in. Members who sign in through the company's sign-in service or only with a passkey are not affected. A person in several organizations follows the strictest of them.

- `setting:identity.passwordMinLength`: the fewest characters, 8 unless changed, as in Google Workspace; up to 100.
- `setting:identity.passwordMaxLength`: the most characters, 128 unless changed.
- `setting:identity.passwordStrong`: on unless changed: a commonly used or trivial password, or one made of the member's own name or address, is refused at any length. Off leaves only the lengths.
- `setting:identity.passwordReuse`: off unless changed, and then none of the passwords remembered can be chosen again.
- `setting:identity.passwordHistory`: how many passwords are remembered, the current one included: 24 unless changed, 1 to 24.
- `setting:identity.passwordExpiryDays`: after how many days a password must be changed at the next sign-in; 0, unless changed, is never. Say that members whose password is older than this will be asked at once.
- `setting:identity.passwordEnforceNextSignIn`: on asks a member whose password is now too short or too long to change it at their next sign-in, before anything else. Off: the policy holds from their next change.
- Who does not comply: `identity.password.report` (an account capability, offered where the workspace keeps accounts of its own) answers the policy and each member with a password: its length against the policy, when it was chosen, whether it expired, and whether the second step and a security key are on. It never shows a password. Read it before raising the length or turning enforcement on, and say how many people will be asked.

### Encrypted connections

The page is Admin › Security › Encrypted connections. Read `capability:identity.transport.get` first: it reports whether the organization currently requires encrypted connections, whether the current request arrived over TLS or through a trusted reverse proxy, and which reverse proxy ranges the deployment trusts (`setting:workspace.trustedProxies`).

- `setting:identity.requireEncryptedConnections`: when on, every sign-in, OAuth token request, session check, API call and MCP call that did not arrive over TLS (or HTTPS forwarded by a trusted proxy) is refused with the reason, and encrypted responses carry Strict-Transport-Security. Off unless changed. Before turning it on, verify that the current connection is already encrypted or that the deployment's reverse proxy is listed in `setting:workspace.trustedProxies`, or the administrator will lock out plain HTTP connections. Ask first.

### Organization single sign-on (OIDC and SAML 2.0)

The page is Admin › Security › Single sign-on. Each organization can configure its own external identity providers over OpenID Connect or SAML 2.0 (Service Provider) scoped to its email domains, alongside managing relying-party OIDC apps that sign members in with their workspace account.

- `capability:identity.sso.provider.list` lists the organization's configured OIDC and SAML 2.0 providers (never returning OIDC client secrets).
- `capability:identity.sso.provider.get` reads one provider with its computed OIDC callback URL or SAML SP Entity ID, ACS URL, and metadata XML URL.
- `capability:identity.sso.provider.create` adds an OIDC (`issuer`, `clientId`, optional sealed `clientSecret`, `scopes`) or SAML 2.0 (`idpEntityId`, `ssoUrl`, public X.509 PEM `certificate`) provider for named `domains`. Ask first, and never ask the administrator to paste an OIDC `clientSecret` into chat — direct them to Admin › Security › Single sign-on for secrets.
- `capability:identity.sso.provider.update` edits a provider against its `expectedVersion`, toggles `enabled`, or rotates/clears an OIDC client secret.
- `capability:identity.sso.provider.remove` removes a provider and deletes its sealed client secret and assertion replay records.
- SAML sign-in attempts are audited as `identity.saml.signin.succeeded` and `identity.saml.signin.failed` (filterable in Admin › Reporting › Audit and investigation under SAML sign-in).

### Inbound SCIM 2.0 provisioning (Okta, Microsoft Entra ID, Google Cloud Identity)

The page is Admin › Security › SCIM provisioning. Administrators manage organization-scoped SCIM 2.0 bearer tokens for inbound user, department, and group provisioning at `/workspace-api/scim/v2/`.

- `capability:identity.scim.token.list` lists the organization's SCIM bearer tokens (non-secret prefixes and timestamps only) and returns the SCIM 2.0 base URL.
- `capability:identity.scim.token.create` creates a high-entropy bearer token bound strictly to the organization; its raw token is shown once (`oneTimeResult`) and stored only as a salted SHA-256 hash. Because it outputs a secret once, direct the administrator to Admin › Security › SCIM provisioning or their own terminal rather than repeating the secret in chat.
- `capability:identity.scim.token.revoke` immediately revokes an active SCIM token so subsequent SCIM calls using it are rejected with 401. Ask first before revoking an active integration token.
- `setting:identity.scim.ownsDepartmentTree` (`false` by default): when enabled alongside an active SCIM token, inbound SCIM 2.0 provisioning owns the organization's department tree and manual administrator creates, updates, moves, and archives via `organization.department.*` are refused (`409 conflict`) until turned off or SCIM tokens are revoked.

### Member profile self-edit policies

Administrators can decide whether members may edit their own display name or upload a custom raster profile photo (PNG, JPEG, GIF, or WebP; SVG is rejected):

- `setting:identity.memberCanEditName`: whether members may change their own display name (`true` by default; when left unset in an organization with an active OIDC/SAML SSO provider or active SCIM provisioning token, display names stay managed centrally until an administrator explicitly turns this on). Ask first before loosening name controls in an SSO/SCIM-managed directory.
- `setting:identity.memberCanEditAvatar` controls whether members can choose a built-in portrait, upload a photo or remove their choice. It defaults to `true`.
- `setting:identity.defaultAvatarStyle` sets the fallback for members without a picture. Choose `portraits` (default) for built-in 3D office portraits or `initials` for name initials. Existing member pictures take precedence.

### Bulk employee account activation (CSV onboarding)

When employees are pre-created in the directory (for example via bulk CSV import), administrators issue one-time 8-character activation codes and single-use activation links so each employee can set their own passkey or password and sign in for the first time:

- `capability:identity.account.activation.batch` (`oneTimeResult`): issues one-time activation codes and links for a batch of active members in this organization (never deployment administrators or members of other organizations), storing only SHA-256 hashes and returning plaintext codes and links once. Because the result contains one-time secrets, direct the administrator to run it in Admin or their own terminal rather than repeating codes or links in chat. Supports optional `expiresInHours` (default 72, up to 720) and `requireEmployeeId` to verify the member's directory employee ID at activation time.
- `capability:identity.account.activation.list`: lists activation records for the organization (optionally filtered by `userId` or lifecycle `status`: `pending`, `used`, `revoked`, or `expired`) with timestamps only, never returning codes, links, or hashes.
- `capability:identity.account.activation.revoke`: revokes a pending activation code and its companion link so they can no longer be claimed. Ask first before revoking an active onboarding code.

### Signing a member out

For a lost device or an account someone else may be using. `capability:identity.session.list` with the member's `user` id (from `capability:organization.member.list`) answers where they are signed in to this organization: each browser session that works in it, with its browser and system, when it began and was last used, and how many apps they connected here. Sessions of theirs in other organizations are not shown: say so, and that those organizations' administrators end them. `capability:identity.session.end` with `session` ends that one; with `all: true` it signs the member out of this organization: every session that works in it, the tokens of their apps in it and what those apps queued, and no older session of theirs can switch to it. A guest answers `not_found`; an owner is signed out by an owner, and a deployment administrator by the deployment's. Neither can be undone, and the member may sign in again at once: to keep someone out, suspend or remove them with `capability:organization.member.update` or `capability:organization.member.remove`. Ask first, and name the member and what will end.

### Failed attempts, recovery links and signing keys, the deployment's

Each is a `WORKSPACE_` variable of the server, read at the next start, and holds for every organization; propose a change only with the administrator's reason, since each trades safety for ease:

- `setting:identity.credentialAttempts` (10): how many times in a row a password, a code or a service account's credential may be given wrongly before attempts are refused for a while; an address is allowed ten times as many. `setting:identity.credentialLockoutSeconds` (60): the first delay then, doubling with each further failure up to 15 minutes.
- `setting:identity.recoveryLinkMinutes` (60): how long a recovery link sent by mail works, once; `setting:identity.administratorLinkHours` (24): how long a recovery link an administrator issues works, once. Shorter is safer: a link is a way into the account.
- `setting:identity.signingKeyRotationDays` (90): how many days one key signs the ID tokens the workspace issues to sign-in apps before the next, published an hour ahead, takes over. The previous key stays published for the tokens it signed.

## Outside the workspace

1. **At the identity provider**, in its administration console, a new application of the kind web application that signs in with OpenID Connect and the authorization code flow:
   - redirect (callback) address: `<origin of WORKSPACE_URL>/workspace-api/sign-in/oidc/callback`, exactly;
   - back-channel logout address: `<WORKSPACE_URL>/workspace-api/sign-in/oidc/back-channel-logout`, so that signing out or being disabled at the provider ends the person's sessions and their apps' tokens here;
   - scopes: `openid`, `profile`, `email`; the address must come verified.
   Copy the issuer's address (the one whose `/.well-known/openid-configuration` answers) and the client id for step 2. The client secret is copied by the server's administrator straight into the server's variables.
2. **At the domain's DNS host**: the TXT record `capability:organization.domain.add` answered, at the host and with the value it names.
3. **On the server's machine**: the variables, the restart, `pnpm admin:first`. You cannot do these; say exactly what to set and let the administrator report back.

## Verify

- `capability:admin.setting.list` with scope `deployment`: the values in effect after the restart, and the client secret reported as set.
- The administrator signs in once in a private window, as a person who should get in and, where domains are limited, as one who should not. A sign-in that fails comes back with `?sign-in-error=`: `denied` (cancelled at the provider), `not-allowed` (outside the admitted domains), `failed` (anything else; the reason is in the server's log).
- `capability:organization.member.list` shows who joined and how. `capability:admin.audit.list` with `kind` `identity.` shows what the audit log holds of accounts, such as sessions the provider or an administrator ended (`capability:identity.session.end`).
- You cannot sign in as someone else or read the provider's console: say which of these the administrator confirmed.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| The server does not start after the change | A variable is missing or does not fit `WORKSPACE_AUTH`; its one line of reason says which. Fix it on the machine |
| The provider shows a redirect error | The redirect address registered there is not exactly the one the server prints at start |
| `not-allowed` | The person's verified address is outside `WORKSPACE_OIDC_DOMAINS` |
| Someone signs in and belongs to no organization | Signing in made them nobody's member: invite them, or verify their domain and let domains in |
| A member got a second, empty account after the provider was added | `setting:identity.providerBinding` was `off` at their first sign-in through it. Do not merge by hand; ask the deployment's administrator |
| A domain does not verify | The TXT record is not visible yet, or sits at another host. Compare with `capability:organization.domain.list`, try again later |
| `forbidden` on a role change | Only owners make or change owners |

## Undo

- Back to the earlier way of signing in: the earlier values of `WORKSPACE_AUTH` and the `WORKSPACE_OIDC_` variables, and a restart. Accounts and files stay. Ask first, and keep one administrator who can sign in both ways until it is settled.
- `setting:identity.ownSignIn` on again lets bound members use their password or passkey again. `setting:identity.providerBinding` to `off` binds nobody new; accounts already bound stay bound.
- `capability:organization.organization.update` with `joinPolicy` `invitation` closes the organization to everyone not invited; members who joined stay. `capability:organization.domain.remove` gives a domain up; `capability:organization.invitation.revoke` withdraws an invitation.
