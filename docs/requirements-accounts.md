# Open Workspace supplementary requirements: accounts of the workspace's own

Version: 1.0
Date: 2026-11-23
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, the identity module, organizations, Admin, the sign-in page, the first run, testing

Written in English from the owner's answers of 2026-11-23, given in Chinese. The owner expected the workspace to come with its own accounts and permissions. Permissions, accounts, members and organizations it has; what it left to an outside provider was proving who someone is. A team that installs it for itself has no such provider. The workspace therefore signs people in itself as well, and later for the company's other tools ([decision 0059](decisions/0059-accounts-of-the-workspaces-own.md)).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Requirements

**ACC-001 P0 Three ways to run**
A deployment runs without accounts, as one person's own; with accounts the workspace keeps; or with a company's sign-in service over OpenID Connect. The last two can run together, each account saying how it signs in. An organization with a provider can turn the workspace's own sign-in off for its members (ID-07). Members, roles, groups and permissions are the same in all three.

**ACC-002 P0 Passkeys first, a password as the other way**
Making an account and signing in offer a passkey first. A password is the other way: long rather than complicated, refused when it is among the commonly used ones, kept only as a memory-hard hash, and never logged, returned or shown. A person may have both and several passkeys, names them, and removes any but the last way in.

**ACC-003 P0 A second step for passwords**
A person who signs in with a password can add a one-time code from an authenticator, with recovery codes shown once; an organization can require it. A passkey needs no second step.

**ACC-004 P0 Invited, not registered**
An account comes from an invitation, by address or by a link that works once and expires, from an administrator or a member the organization lets invite ([decision 0020](decisions/0020-organizations.md)). An organization may let anyone with a verified address at its domains join. Registration open to everyone is off unless the deployment turns it on.

**ACC-005 P0 Getting back in without a mail server**
A person who lost their way in gets a link by mail where the workspace can send mail. Where it cannot, an administrator issues a link that works once, expires and is audited. The last owner of a deployment recovers from the server's machine with a command (ENV-05).

**ACC-006 P0 Guarding the door**
Attempts are limited per account and per address with growing delays. The answer is the same whether or not an account exists. A person sees where they are signed in and ends any session; so does an administrator for a member. A sign-in from a new device is told to the person.

**ACC-007 P0 Moving to a company's provider**
When an organization connects a provider, an account is bound to the provider's identity at the next sign-in by the rule an administrator confirms, never merged silently by an address alone (ID-04). After that the workspace's own sign-in can be turned off, and nothing of the person's changes hands or is lost.

**ACC-008 P0 The sign-in page**
The page gains the steps it lacked: the address, the passkey, the password and the second step, each following the Google page already measured ([ui/sign-in.md](ui/sign-in.md)).

**ACC-009 P1 Signing in to other tools with a workspace account**
The company's other tools sign people in with their workspace account over OpenID Connect: discovery, ID tokens and the user's details, on the authorization server the workspace already is for its apps ([decision 0023](decisions/0023-apps-sign-in-with-oauth.md)). An administrator registers each tool and says which details it gets: name, address, groups.

## 2. Acceptance scenarios

| Id | Scenario | What must be observed |
| --- | --- | --- |
| ACT-01 | In the first run the administrator makes their account with a passkey, signs out and in | No password exists; the passkey signs in; a second passkey can be added and named |
| ACT-02 | Bob chooses a password and adds the second step; then a wrong password ten times, and an address nobody has | A common password is refused with the reason; the code is asked after the password; attempts slow down; the unknown address gets the same answer as a wrong password |
| ACT-03 | Ada invites Bob by a link; the link is opened twice; someone uninvited opens the sign-up address | Bob makes his account once; the second opening is refused; there is no registration |
| ACT-04 | Without a mail server, Bob loses his passkey; later the last owner loses theirs | An administrator's link lets Bob in once and is in the audit; the owner recovers with the command on the server's machine, and the command does nothing a second time |
| ACT-05 | The organization connects a provider and turns its own sign-in off | Each account is bound at the next sign-in by the confirmed rule; a password is then refused with the reason; files, memberships and the agent are as before |
| ACT-06 | Another tool of the company signs Ada in with her workspace account | It receives the details the administrator allowed and no others; a tool that was not registered is refused |

## 3. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| ACC-001, ACC-007 | ID-01 to ID-07 |
| ACC-002, ACC-003, ACC-006 | CFG-05, NFR-02; the sessions of EN1 |
| ACC-004 | ID-02; decision 0020 |
| ACC-005 | ENV-05 |
| ACC-008 | [ui/sign-in.md](ui/sign-in.md) |
| ACC-009 | MCP-03, EXT-05; decision 0023 |

## 4. Open

Each with the proposal the documents follow until answered.

- **A code sent by mail as a way to sign in.** Proposed: not at first; it depends on mail arriving and adds a third way to guard.
- **How long a password must be.** Proposed: twelve characters, no rules about kinds of characters.
