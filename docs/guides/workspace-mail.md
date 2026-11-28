# The workspace's own mail

To move existing mailboxes and switch incoming delivery for their domain, follow [the mail cutover guide](mail-cutover.md).

How the mail the workspace sends of its own accord leaves, and how an organization's administrators set it up: invitations with their single-use links, notification mail such as calendar invitations, and the notices administrators send. It describes the code as it is today (K3, the owner's decision of 2026-11-25). The parts are [modules/notifications](../../modules/notifications/README.md), which sends it, [modules/admin](../../modules/admin/README.md), whose pages set it up, and [modules/mail](../../modules/mail/README.md), which offers the organization's Stalwart as its own mail server (E1).

## What happens without set-up

Nothing is sent. An invitation made without asking for its link waits for its address to sign in, a test message is refused with `not_configured`, and notification mail stays in people's lists and on their phones. Admin › Apps › Workspace mail says so, and why.

Mail that belongs to no organization, such as a link to get back into an account, is not sent by this way yet.

## 1. Verify a domain

The workspace's mail is from `no-reply@<the primary domain>` under the organization's name, unless an administrator sets another address and name. The primary domain is the one the organization verified first.

1. Open Admin › Account › Domains (`#/admin/p/organization.domains`) and add the domain.
2. Add the TXT record the page shows at the domain's DNS host.
3. Choose Verify. DNS can take a while to change; try again later if it is not found.

## 2. Choose how mail leaves

In Admin › Apps › Workspace mail, under the page, set **How the workspace sends mail** (`outbound.route`):

| Value | Sends through | Also set |
| --- | --- | --- |
| `off` | Nothing; the default | |
| `server` | The organization's own mail server, where an app offers it: the Mail app's Stalwart | Stalwart for the organization in Admin › Apps › Mail (see below) |
| `smtp` | An outside SMTP relay | `outbound.smtp.host`, `.port` (587), `.security` (`starttls`, `tls` or `none`), `.user`, `.password` |

For a relay, use what its provider gives: `smtp-relay.gmail.com` for Google Workspace's SMTP relay service, `smtp.office365.com` for Microsoft 365, port 587 with STARTTLS for both. `none` is taken only for a relay on the workspace's own machine, since the password would travel in the clear. The password is a secret setting: kept sealed, never shown again.

`outbound.from.address` and `outbound.from.name` replace the default sender. An address outside the organization's verified domains is shown as such: receiving servers may take its mail for spam.

A deployment sets any of these for every organization by its variables, `WORKSPACE_OUTBOUND_ROUTE`, `WORKSPACE_OUTBOUND_SMTP_HOST` and the others; an organization changes what it may.

### Through the organization's Stalwart

The Mail app offers the organization's Stalwart as its own mail server whenever Mail is installed. The route is ready once Stalwart is configured for the organization in Admin › Apps › Mail (the local test from `open-workspace add mail --test`, or a connected instance with its address and its administrator's secret) and answers. Until then Admin › Apps › Workspace mail shows the route as not configured with Mail's reason, such as "The organization has no mail server", or that the instance does not answer. Without the Mail app it says that no app offers the organization's own mail server.

- Each message is submitted over JMAP (an `EmailSubmission`, RFC 8621) from the account at the sender's address, which the workspace reaches with Stalwart's master login as it reaches people's mailboxes. Where Stalwart holds the sender's domain and no account at that address, the workspace makes one, with no password of its own, so that nobody signs in to it. The sender's address must be at a domain Stalwart holds: `no-reply@<the primary domain>` works once that domain is added to Stalwart, or set `outbound.from.address` to one of Stalwart's domains, such as `no-reply@openworkspace.test` for the local test. A shared mailbox's address cannot be the sender.
- The submission's envelope carries an envelope id (ENVID, RFC 3461), a random UUID, as Mail's own sends do. The message is destroyed in the sending account once submitted, so that no mailbox keeps a single-use link.
- A recipient Stalwart refuses at once (a 5xx answer, such as the local test refusing other domains) and an address Stalwart will not send from are final: the page shows the failure with Stalwart's answer. A Stalwart that does not answer, or answers for now with an error of its own, is tried again later. A recipient refused for now waits in Stalwart's own queue.
- The host in the SPF record is the name in the instance's address in Admin › Apps › Mail; an address on this machine or an IP address names none. The DKIM record is the key Stalwart signs the domain with (its active DKIM1 `x:DkimSignature`), at its selector.

## 3. Publish SPF, DKIM and DMARC

The page lists the records the sender's domain needs, with the values the chosen route knows. As Google Workspace's admin help puts it, in this order:

| Record | Host | Value |
| --- | --- | --- |
| SPF, TXT | the domain | Through the organization's own server, `v=spf1 a:<its host> ~all`, or what the server names. Through a relay, what its provider says to include, such as `v=spf1 include:_spf.google.com ~all` for Google Workspace. A domain has one SPF record: add to an existing one |
| DKIM, TXT | `<selector>._domainkey.<domain>` | The key the sending server makes. The organization's Stalwart names its selector and key where it signs the domain; a relay's provider gives them |
| DMARC, TXT | `_dmarc.<domain>` | `v=DMARC1; p=none; rua=mailto:dmarc-reports@<domain>` to start: read the reports for a few weeks, then move to `quarantine`, later `reject` |

DNS changes can take up to 48 hours.

## 4. Send a test message

On the same page, send a test message to an address. It is queued like any message and tried once. The page then shows when the last message was handed over, or the last failure with what the server said. `outbound.message.test` and `outbound.sender.get` do the same for a program, over HTTP, the command line, and MCP where the organization opened administration to apps.

## How a message leaves

- `send` seals the message among the secrets and queues the task `outbound.message.send` in the queue `outbound.mail`. Nothing is sent in the request that asks.
- The task hands it over, then forgets the sealed copy. A busy relay or a broken connection is tried again later, up to eight attempts; a refusal another attempt cannot change is given up at once.
- Every attempt is in the audit log under `outbound.message.send`, with the route, and is told as the event `outbound.message.sent` or `outbound.message.failed`. Neither carries a word of the message.
- The message is plain UTF-8 text, with the recipient's language as `Content-Language`, an invitation's iCalendar part beside it where there is one, and `Auto-Submitted: auto-generated`, so that auto-replies leave it alone.

## Notices

Admin › Directory › Notices sends a notice to everyone in the organization (its members, not its guests), a group with the groups it holds, or one person, in their notifications, on their phones and by mail, as chosen. It is written once, in one language; each person gets the organization's name, the app and the mail around it in their own language. Programs use `notifications.notice.send` and `notifications.notice.list`, on every channel; both are refused to anyone but the organization's administrators, and an app acts as one only with the `administer` scope. A notice's mail leaves as the organization's other mail does.
