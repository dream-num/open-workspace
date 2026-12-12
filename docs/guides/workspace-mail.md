# The workspace's own mail

To move existing mailboxes and switch incoming delivery for their domain, follow [the mail cutover guide](mail-cutover.md).

How the mail the workspace sends of its own accord leaves, and how an organization's administrators set it up: invitations with their single-use links, notification mail such as calendar invitations, and the notices administrators send. It describes the code as it is today (K3, the owner's decision of 2026-11-25, updated for [decision 0105](../decisions/0105-native-rust-mail-engine.md)). The parts are [modules/notifications](../../modules/notifications/README.md), which sends it, [modules/admin](../../modules/admin/README.md), whose pages set it up, and [modules/mail](../../modules/mail/README.md), which offers the organization's native mail server (`open-workspace-mail`) as its own mail server (E1).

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
| `server` | The organization's own mail server, where an app offers it: the Mail app's native `open-workspace-mail` engine | `open-workspace-mail` for the organization in Admin › Apps › Mail (see below) |
| `smtp` | An outside SMTP relay | `outbound.smtp.host`, `.port` (587), `.security` (`starttls`, `tls` or `none`), `.user`, `.password` |

For a relay, use what its provider gives: `smtp-relay.gmail.com` for Google Workspace's SMTP relay service, `smtp.office365.com` for Microsoft 365, port 587 with STARTTLS for both. `none` is taken only for a relay on the workspace's own machine, since the password would travel in the clear. The password is a secret setting: kept sealed, never shown again.

`outbound.from.address` and `outbound.from.name` replace the default sender. An address outside the organization's verified domains is shown as such: receiving servers may take its mail for spam.

A deployment sets any of these for every organization by its variables, `WORKSPACE_OUTBOUND_ROUTE`, `WORKSPACE_OUTBOUND_SMTP_HOST` and the others; an organization changes what it may.

### Through the organization's native mail engine (`open-workspace-mail`)

The Mail app offers the organization's native `open-workspace-mail` engine as its own mail server whenever Mail is installed. The route is ready once `open-workspace-mail` is configured for the organization in Admin › Apps › Mail (the local test from `ows add mail --test`, or a connected instance with its internal URL and shared secret) and answers. Until then Admin › Apps › Workspace mail shows the route as not configured with Mail's reason, such as "The organization has no mail server", or that the instance does not answer. Without the Mail app it says that no app offers the organization's own mail server.

- Each message is submitted through `open-workspace-mail`'s private internal protocol on behalf of the sender's address. The sender's address must belong to a domain the organization holds in `open-workspace-mail`: `no-reply@<the primary domain>` works once that domain is verified and enabled, or set `outbound.from.address` to one of the organization's domains, such as `no-reply@openworkspace.test` for the local test. A shared mailbox's address cannot be the sender.
- Each submission carries a stable `send_id` and random envelope id (ENVID, RFC 3461), as Mail's own sends do. System messages are queued directly for outbound delivery without storing a copy in any user's mailbox, so no mailbox keeps a single-use link.
- A recipient refused immediately (a 5xx answer, such as the local test refusing non-`.test` domains) and an unauthorized sender address are final: the page shows the failure with the server's answer. A server that does not answer, or answers with a temporary error, is tried again later. A recipient refused temporarily waits in `open-workspace-mail`'s outbound delivery queue (`mail_outbox`).
- The host in the SPF record is the mail hostname configured in Admin › Apps › Mail; a loopback or raw IP address names none. The DKIM record is the active signing key managed by `open-workspace-mail`, at its selector.

## 3. Publish SPF, DKIM and DMARC

The page lists the records the sender's domain needs, with the values the chosen route knows. As Google Workspace's admin help puts it, in this order:

| Record | Host | Value |
| --- | --- | --- |
| SPF, TXT | the domain | Through the organization's own server, `v=spf1 a:<its host> ~all`, or what the server names. Through a relay, what its provider says to include, such as `v=spf1 include:_spf.google.com ~all` for Google Workspace. A domain has one SPF record: add to an existing one |
| DKIM, TXT | `<selector>._domainkey.<domain>` | The key the sending server makes. `open-workspace-mail` names its active selector and public key for each domain; a relay's provider gives them |
| DMARC, TXT | `_dmarc.<domain>` | `v=DMARC1; p=none; rua=mailto:dmarc-reports@<domain>` to start: read the reports for a few weeks, then move to `quarantine`, later `reject` |

DNS changes can take up to 48 hours.

### Gmail and Microsoft 365 inbox-placement checklist (BP42)

Open **Admin › Apps › Mail › Deliverability & DNS** (or run `mail.deliverability.records` and `mail.deliverability.check` over HTTP, CLI, or MCP) to inspect copy-paste DNS records and run live verification before sending to external recipients:

1. **Forward-confirmed reverse DNS (PTR / FCrDNS).** Request your hosting provider or ISP to set the PTR record of your outbound static public IP to your mail server's HELO hostname (e.g. `mail.example.com`), and confirm the hostname's `A` / `AAAA` record resolves back to that exact IP. Both Gmail and Microsoft 365 routinely reject or spam-folder mail from IPs without matching PTR.
2. **Single SPF record within 10 DNS lookups (RFC 7208).** Publish **only one** `v=spf1` TXT record on the domain (multiple SPF records cause `PermError`). Authorize your mail server or outgoing SMTP relay (`mx`, `a:mail.example.com`, `ip4:...`, or `include:...`), keep total recursive DNS lookups at or below **10**, avoid the deprecated `ptr` mechanism, never use `+all`, and end with `~all` (or `-all` once all senders are confirmed).
3. **Active DKIM key match (RFC 6376).** Publish `<selector>._domainkey.<domain>` with `v=DKIM1; k=rsa; p=<public-key>` (2048-bit RSA or Ed25519) matching the active signing key reported by `open-workspace-mail`. Do not leave `p=` empty (which revokes the key).
4. **DMARC with alignment and reporting (RFC 7489).** Publish a single `_dmarc.<domain>` TXT record starting with `v=DMARC1; p=none; rua=mailto:dmarc-reports@<domain>`, review aggregate reports for 1–2 weeks to verify aligned SPF/DKIM passes, then step up to `p=quarantine` and finally `p=reject` (`pct=100`).
5. **MTA-STS and TLS-RPT (RFC 8461 / RFC 8460).** Publish `_mta-sts.<domain>` (`v=STSv1; id=...`), serve `https://mta-sts.<domain>/.well-known/mta-sts.txt` (`mode: testing` then `mode: enforce`), and publish `_smtp._tls.<domain>` (`v=TLSRPTv1; rua=mailto:tls-reports@<domain>`) to catch TLS negotiation failures early. Optional BIMI (`default._bimi.<domain>`) displays a verified SVG logo once DMARC is enforcing.
6. **IP and domain warm-up.** On a new public IP or domain, ramp outbound volume gradually over 2–4 weeks (starting with engaged conversational mail), monitor Gmail Postmaster Tools and Microsoft SNDS, and keep spam complaint rates under 0.1%.
7. **Outside diagnostic test send.** Use **Admin › Apps › Mail › Deliverability & DNS › Diagnostic test send** (or `mail.deliverability.test`) to deliver a test message to an external Gmail and Microsoft 365 mailbox and inspect `Authentication-Results` (`spf=pass`, `dkim=pass`, `dmarc=pass`).

> **Owner public-domain acceptance (`#1155`, `#1156`):** Automated CI verifies live DNS checks, copy-paste records, and diagnostic sends deterministically against an injectable DNS resolver and local mail stand-ins. Live internet inbox-placement acceptance against real Gmail and Microsoft 365 mailboxes awaits the owner's public domain and server (`#1155`, `#1156`).

## 4. Send a test message

On the same page, send a test message to an address. It is queued like any message and tried once. The page then shows when the last message was handed over, or the last failure with what the server said. `outbound.message.test` and `outbound.sender.get` do the same for a program, over HTTP, the command line, and MCP where the organization opened administration to apps.

## How a message leaves

- `send` seals the message among the secrets and queues the task `outbound.message.send` in the queue `outbound.mail`. Nothing is sent in the request that asks.
- The task hands it over, then forgets the sealed copy. A busy relay or a broken connection is tried again later, up to eight attempts; a refusal another attempt cannot change is given up at once.
- Every attempt is in the audit log under `outbound.message.send`, with the route, and is told as the event `outbound.message.sent` or `outbound.message.failed`. Neither carries a word of the message.
- The message is plain UTF-8 text, with the recipient's language as `Content-Language`, an invitation's iCalendar part beside it where there is one, and `Auto-Submitted: auto-generated`, so that auto-replies leave it alone.

## Notices

Admin › Directory › Notices sends a notice to everyone in the organization (its members, not its guests), a group with the groups it holds, or one person, in their notifications, on their phones and by mail, as chosen. It is written once, in one language; each person gets the organization's name, the app and the mail around it in their own language. Programs use `notifications.notice.send` and `notifications.notice.list`, on every channel; both are refused to anyone but the organization's administrators, and an app acts as one only with the `administer` scope. A notice's mail leaves as the organization's other mail does.

## Connecting external Gmail and Microsoft 365 accounts

Alongside self-hosted `open-workspace-mail` mailboxes, organization administrators can allow members to connect personal **Gmail** (Google Workspace) and **Microsoft 365 / Outlook** mailboxes directly in Web Mail using OAuth 2.0 with PKCE (`S256`). Access and refresh tokens are sealed on the server (`SECRETS`) and are never returned to browsers, logs, events, or database rows.

### Organization policy

In **Admin › Apps › Mail › Mailboxes people connect** (or via `mail.external.policy.set`):

- Toggle **Allow external mail accounts** (`mail.externalAccounts.allowed`, enabled by default). Turning it off immediately refuses new external mailbox connections as well as reads, syncs, and sends on already connected external mailboxes, while allowing members and administrators to inspect and disconnect existing bindings.
- Choose which external providers are permitted (`mail.connect.providers`: `gmail`, `microsoft`, `imap`).
- Copy the **Redirect URI** shown on the page: `<WORKSPACE_URL>/workspace-api/mail/oauth/callback`.

### Google / Gmail OAuth 2.0 setup

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select or create a project in your Google Workspace organization.
2. Enable the **Gmail API** under **APIs & Services › Library**.
3. Configure the **OAuth consent screen** as **Internal** (so the restricted `gmail.modify` scope requires no external Google app verification) and add scope `https://www.googleapis.com/auth/gmail.modify` (plus `https://mail.google.com/` only if you also use Gmail IMAP import).
4. Create an **OAuth client ID** of type **Web application** and register `<WORKSPACE_URL>/workspace-api/mail/oauth/callback` under **Authorized redirect URIs**.
5. In **Admin › Apps › Mail**, set `mail.google.clientId` and the sealed secret `mail.google.clientSecret`.
6. Optional (delegated Gmail mailboxes): create a Google service account, grant it domain-wide delegation for `https://www.googleapis.com/auth/gmail.modify` in Google Admin Console › Security › API controls, and store its JSON key in the sealed secret `mail.google.serviceAccount`.

### Microsoft 365 / Outlook OAuth 2.0 setup

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com/) › **App registrations** › **New registration**.
2. Set the **Redirect URI** (Web platform) to `<WORKSPACE_URL>/workspace-api/mail/oauth/callback`.
3. Under **API permissions**, add **Microsoft Graph** delegated permissions: `Mail.ReadWrite`, `Mail.Send`, `Mail.ReadWrite.Shared`, `Mail.Send.Shared`, `User.Read`, and `offline_access` (plus `https://outlook.office.com/IMAP.AccessAsUser.All` if using IMAP import), and grant admin consent for your tenant.
4. Under **Certificates & secrets**, create a client secret.
5. In **Admin › Apps › Mail**, set `mail.microsoft.clientId`, `mail.microsoft.tenant` (your tenant ID/domain, or `organizations`), and the sealed secret `mail.microsoft.clientSecret`.
6. Optional (shared Microsoft 365 mailboxes): list shared mailbox addresses in `mail.microsoft.sharedMailboxes` so members can discover mailboxes they have permission to open.

### Endpoint pinning and security

In production, Open Workspace pins all Google and Microsoft OAuth and API calls strictly to official HTTPS Google (`accounts.google.com`, `oauth2.googleapis.com`, `gmail.googleapis.com`) and Microsoft (`login.microsoftonline.*`, `graph.microsoft.*`) hosts. Loopback test endpoints are accepted only when running automated test suites with `WORKSPACE_TESTING=1`. Disconnecting an account sends a best-effort revocation request to Google (`oauth2.googleapis.com/revoke`), overwrites the sealed token in `SECRETS`, removes the binding, and purges local sync metadata (`mail_external_sync`).
