# 0059 The workspace keeps accounts of its own, with passkeys first, and can sign people in for other tools

Date: 2026-11-23. Status: accepted.

## Context

A workspace runs either without accounts, as one person's own, or with an OpenID Connect provider that signs people in ([guides/accounts.md](../guides/accounts.md)). Accounts, members, organizations and permissions are the workspace's own in both cases; only proving who someone is was left to a provider. A team that installs the workspace for itself has no provider, so it could neither make the administrator's account in the first run nor invite a partner ([requirements-first-run.md](../requirements-first-run.md)).

The owner had expected an account system to come with the workspace. Shown on 2026-11-23 what exists and the two ways to fill the gap, sign-in built into the identity module or a bundled sign-in service, with a proposal for each open point, the owner agreed with the proposals.

## Decision

1. **Sign-in is built into the identity module.** A deployment has three ways to run: no accounts, accounts the workspace keeps, or a company's provider; the last two can run side by side, and an organization that has a provider can turn the workspace's own sign-in off.
2. **Passkeys first, a password as the other way**, kept only as a memory-hard hash, with a one-time code from an authenticator as a second step that an organization can require.
3. **Invited by default.** An account comes from an invitation. An organization may let people with a verified address at its domains join; open registration is off unless a deployment turns it on.
4. **Recovery does not need a mail server.** Where the workspace can send mail it does; otherwise an administrator issues a link that works once, and the last owner recovers from the server's machine.
5. **Later, the workspace signs people in for other tools**: an OpenID Connect provider on the authorization server it already is for its apps ([decision 0023](0023-apps-sign-in-with-oauth.md)).

## Alternatives

- Bundling an existing sign-in service as an optional part, the workspace staying a client. Not chosen: installing would no longer be one command, a second console would appear beside Admin, and the first run would have to drive it to make users.
- Passwords only. Not chosen: a passkey cannot be phished or reused, and browsers and phones offer them without an app.
- Passkeys only. Not chosen: a person on a borrowed or old machine has to get in, and a team should not be locked out by one lost device.

## Consequences

- The requirements on accounts are new: [requirements-accounts.md](../requirements-accounts.md), ACC-001 to ACC-009.
- The sign-in page gains the steps Google's has and this one lacked: the address, the passkey, the password, the second step ([ui/sign-in.md](../ui/sign-in.md)).
- Package K7 builds the accounts and comes before FR1; K8 makes the workspace a provider for other tools.
- The identity module holds secrets of people for the first time. They are kept as hashes or public keys only, and never leave it (CFG-05).
