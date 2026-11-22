# 0047 The workspace signs in to Stalwart with a sealed secret of each account it makes, and carries shared mailboxes' members over by JMAP sharing

Date: 2026-11-22. Status: accepted for E1, open for the owner to change (requirements-mail.md, section 13, "Workspace accounts and Stalwart accounts").

## Context

The workspace reads and sends mail in the organization's Stalwart instance as the person who asks (MAIL-004), so it needs a way in for each mailbox. The requirements proposed that Stalwart sign people in through the workspace by OpenID Connect, which its Community edition supports, to be verified in E1. Two further facts came from Stalwart 1.1.1's own management schema: a group account has no credentials of its own (`x:GroupAccount` has none), and a person's access to a mailbox is given by JMAP Sharing (RFC 9670, `shareWith`) or by group membership, which gives all of the group's mailbox at once.

| Way | For | Against |
| --- | --- | --- |
| OpenID Connect: Stalwart trusts the workspace's sign-in, the server uses each person's token | One sign-in; ending it in the workspace ends it in Stalwart | The workspace must be an OpenID provider Stalwart reaches, and act with a person's token in tasks and imports while they are away; not verifiable without a running release |
| The workspace makes each account with a long random secret it seals, and signs in with it | Works with the management objects alone; the same for tasks, imports and sends; nothing for Stalwart to reach back | Mail programs need their own password, given at Stalwart |
| The workspace signs in as Stalwart's administrator for every mailbox | One secret | Stalwart's own checks of who may send as what no longer hold |

## Decision

1. **A secret per account, sealed.** When the workspace makes a Stalwart account (Alice and Bob of the local test, a person's mailbox, a shared mailbox), it gives it a 24-byte random secret, seals it among the workspace's secrets, and signs in to JMAP with the account's address and that secret. The page never sees it; a retry of the local test keeps it.
2. **A shared mailbox is an account the workspace holds.** It is reached with its own sealed secret; who may read it, send as it and manage it is the workspace's and checked on every call (MAIL-024). Stalwart is brought in line by sharing the shared account's folders with each member's own account (`shareWith`), so that mail programs hold to the same rights; Stalwart's own check of the sending address stays.
3. **OpenID Connect later.** Signing people in to Stalwart through the workspace remains the way for mail programs to use the workspace's sign-in; it comes with E5, on a running release.

## Consequences

- `modules/mail/server/instance.ts` makes accounts through `x:Account/set` with a password credential; `providers/stalwart.ts` reaches each mailbox with its own secret.
- Removing a mailbox from the workspace keeps its account and mail at Stalwart; nothing deletes mail.
- The management calls were written from the 1.1.1 sources and its schema, without a running release on the machine E1 was built on; they are checked against the release before E5.
