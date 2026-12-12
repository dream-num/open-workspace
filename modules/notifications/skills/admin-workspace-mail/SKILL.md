---
name: admin-workspace-mail
description: Setting up the mail the workspace sends of its own accord (invitations, notification mail, notices) - an SMTP relay or the organization's own native mail engine (`open-workspace-mail`), the sender's address and name, the domain with its SPF, DKIM and DMARC records, and the test message. For an administrator's agent; read it before changing an outbound.* setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# The workspace's own mail

Open Workspace {{version}}. Use this when invitations, notification mail or administrators' notices do not arrive, or when an organization is set up for the first time. Until a route is chosen nothing is sent: an invitation waits for its address to sign in, and notification mail stays in people's lists and on their phones. This is the mail the workspace sends itself; people's own mailboxes are the skill `admin-mail-providers`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:outbound.sender.get` answers everything this skill changes: the `route` (`off`, `server`, `smtp`), the `state` (`not_configured`, `ready`, `failing`) with its `reason`, whom mail is `from` and whether that address comes from a setting or the primary domain, the organization's verified `domains` and whether the sender is at one (`verified`), what the organization's own `server` offers and whether it is ready, the `smtp` relay's host, port, security and user and only whether a password is kept, `lastSent`, `lastFailure` with what the server said, and the DNS `records` the sender's domain needs.
- `capability:organization.domain.list` lists the organization's domains, each with whether it is verified and the TXT record that verifies it.
- Ask which way mail should leave before changing anything: through a relay the company already has (Google Workspace's SMTP relay, Microsoft 365, a mail provider), or through the organization's own native mail engine (`open-workspace-mail`), which needs the Mail app set up first (`admin-mail-providers`).

## Steps

1. **A verified domain.** The sender is `no-reply@<the primary domain>`, the domain verified first, unless a sender is set. Where `domains` is empty: `capability:organization.domain.add` with the domain answers the TXT record; the administrator publishes it (Outside the workspace, 1); then `capability:organization.domain.verify`. DNS can take a while: a verify that does not find the record yet is tried again later, not worked around.
2. **The route**, `setting:outbound.route`:
   - `smtp`: set `setting:outbound.smtp.host`, `setting:outbound.smtp.port` (587 with `starttls`, 465 with `tls`), `setting:outbound.smtp.security` and `setting:outbound.smtp.user` with what the relay's provider gives. The password is `setting:outbound.smtp.password`: the administrator types it into Admin › Apps › Workspace mail, field **SMTP relay's password**. Go on when `capability:outbound.sender.get` says `smtp.password` is true. `none` as the security is taken only for a relay on the workspace's own machine.
   - `server`: the organization's own mail server, which the Mail app offers through `open-workspace-mail`. `server.offered` false means no app offers one; `server.ready` false comes with Mail's `reason`, such as that the organization has no mail server or the instance does not answer. Set `open-workspace-mail` up first with `admin-mail-providers`. The sender's address must be at a domain held by `open-workspace-mail`; a shared mailbox's address cannot be the sender.
   - `off` sends nothing.
3. **The sender**, only when the default is not wanted: `setting:outbound.from.address` and `setting:outbound.from.name`. An address outside the verified domains works but is shown as unverified, and receiving servers may take its mail for spam: say so.
4. **The DNS records.** Read `records` from `capability:outbound.sender.get` and give the administrator each one exactly as answered: its purpose, type, host (`name`) and `value`. A record without a `value` is one only the sending server's operator knows, such as a relay's DKIM key: the relay's provider gives it (Outside, 2).
5. **The test message**: `capability:outbound.message.test` with `to`, usually the administrator's own address. It is queued like any message and tried once; then read `capability:outbound.sender.get` again.

## Outside the workspace

1. **At the domain's DNS host**, the TXT record that verifies the domain: host and value exactly as `capability:organization.domain.add` or `capability:organization.domain.list` answered them.
2. **At the same DNS host**, the records of step 4, in this order:
   - SPF, a TXT record at the domain. A domain has one SPF record: where one exists, the new mechanism is added to it, not published beside it. Through a relay, the value is what its provider says to include, such as `v=spf1 include:_spf.google.com ~all` for Google Workspace.
   - DKIM, a TXT record at `<selector>._domainkey.<domain>`: the key the sending server signs with. `open-workspace-mail` names its selector and key; a relay's provider shows them in its own console.
   - DMARC, a TXT record at `_dmarc.<domain>`, to start `v=DMARC1; p=none; rua=mailto:dmarc-reports@<domain>`: read the reports for a few weeks, then move to `quarantine`, later `reject`.
   DNS changes can take up to 48 hours.
3. **At the relay's provider**, where a relay is used: allow the workspace to relay (by the account in `setting:outbound.smtp.user`, or by the server's address where the relay takes mail without signing in), and make the password or app password the administrator then types into Admin.

## Verify

- `capability:outbound.sender.get`: `state` `ready`, `verified` true, and after the test a `lastSent` newer than the test with no newer `lastFailure`.
- The test message in the inbox it was sent to. Only the administrator can see that: ask, and say if nobody confirmed it.
- You cannot read DNS from here. Whether SPF, DKIM and DMARC are published and pass is shown by the headers of the received test message (`spf=pass`, `dkim=pass`, `dmarc=pass`), which the administrator reads in their mail program; say that you did not verify them yourself.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| `capability:outbound.message.test` refused with `not_configured` | No route is set up, or the route's needs are missing. `reason` of `capability:outbound.sender.get` names which |
| `state` `failing` | The last message could not be handed over. `lastFailure.reason` holds what the server said: a wrong password or user (the administrator sets them again in Admin), a refused sender (use an address the relay or `open-workspace-mail` sends from), a refused recipient |
| `server.ready` false | `open-workspace-mail` is not configured for the organization or does not answer: `admin-mail-providers` |
| `verified` false | The sender's address is at no verified domain: verify its domain, or set a sender at one that is |
| The domain does not verify | The TXT record is not visible yet or was published at the wrong host. Compare with `capability:organization.domain.list`; try again later |
| A setting is refused as locked or the deployment's | The deployment set it for every organization by its `WORKSPACE_OUTBOUND_` variables: only the server's administrator changes it |

A busy relay or a broken connection is tried again by itself, up to eight attempts; a refusal another attempt cannot change is given up at once. Every attempt is in the audit log under `outbound.message.send`, without a word of the message.

## Undo

- `setting:outbound.route` back to `off`: nothing is sent from then on.
- A setting changed with no `value` gives up the organization's own and takes the default again.
- `capability:organization.domain.remove` gives a domain up. Ask first: nobody joins through it from then on, and a sender at it becomes unverified. The DNS records are removed at the DNS host by the administrator.
