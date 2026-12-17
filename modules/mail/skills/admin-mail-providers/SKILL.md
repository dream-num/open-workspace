---
name: admin-mail-providers
description: Setting up people's mail for an organization - its own native mail server (`open-workspace-mail`: the local test or a connected instance, mailboxes for people, shared mailboxes), and the mailboxes people connect at Gmail, Microsoft 365 or by IMAP, with the organization's own applications there and the region each provider keeps mail in. For an administrator's agent; read it before changing a mail.* setting.
metadata:
  version: "{{version}}"
  audience: administrators
---

# People's mail

Open Workspace {{version}}. Use this when an administrator wants Web Mail to work: on the organization's own native Apache-2.0 Rust mail engine (`open-workspace-mail`, reached only by the workspace's server over its internal protocol), or on the mailboxes people already have at Gmail, Microsoft 365 or an IMAP server, or both. External mail stays where it is: the workspace keeps no copy of external mail stores. The mail the workspace sends itself (invitations, notices) is the skill `admin-workspace-mail`.

## Rules

1. **Never ask for a secret, and never repeat one.** Do not ask the administrator to type a password, a token, a key or a client secret into this conversation, and never pass one to a capability yourself. Send them to the Admin field that takes it, named below, and go on once the state says it is set. A capability whose answer shows a secret once is the administrator's to run, in Admin or in their own terminal; if one reaches you anyway, do not repeat it.
2. **Ask before anything that changes how people sign in, or deletes, restores or moves data.** Say what will change and for whom, and wait for a yes.
3. **Say what you could not verify.** A check you could not run, a state you could not read, a step outside the workspace that you only have the administrator's word for: name each in your answer.
4. **Read, then change.** Read the state first, and change a setting from the version it was read at: `capability:admin.setting.list` with scope `organization` answers each setting's value in effect, where it comes from and its version (a secret only as set or not), and `capability:admin.setting.change` takes the key, the value and that `expectedVersion`. A setting of the deployment alone is not changed there: it is a `WORKSPACE_` variable of the server, set on its machine and read at the next start.
5. **This skill opens nothing.** Every capability here is checked for the caller like any other call. Where a tool named here is not among yours, or is refused as not offered, the organization has not opened administration to programs (`setting:workspace.mcpAdministration`, in Admin › Account › Server, off by default): say so, and walk the administrator through the same steps in Admin instead.

## Check first

- `capability:mail.status.get` says whether Mail works for the organization: whether the deployment offers self-hosted mail, the mode (`off`, the local test, a connected instance), whether the instance answers now, and what to do when it does not.
- `capability:mail.admin.overview.get` is the administrators' view, as Admin › Apps › Mail shows it: the mode, the instance's address (never its credentials), its domains, how many accounts it holds, and the command that sets the local test up.
- `capability:admin.setting.list` with scope `organization` shows the `mail.` settings and, for each secret, only whether it is set.
- Where a residency policy limits where mail is kept, read `capability:region.assignment.get` first: a provider whose region is not declared is then refused to people (see Regions below).

## Steps

### The organization's own mail server (`open-workspace-mail`)

1. `setting:mail.selfHosted` is the deployment's: off, the deployment offers no self-hosted mail, and only its administrator turns it on (`WORKSPACE_MAIL_SELF_HOSTED`).
2. For the native Apache-2.0 Rust mail engine (`open-workspace-mail`, `setting:workspace.nativeMail.engine` = `native`), choose `setting:mail.native.mode`:
   - `test`: mail on the workspace's own machine for the demonstration domain `openworkspace.test`, with the mailboxes Alice and Bob, reaching nothing on the internet. The administrator of the server runs `ows add mail --test` in a terminal on that machine and starts the workspace again; `capability:mail.admin.overview.get` answers the exact command.
   - `connected`: an `open-workspace-mail` service reached at `setting:mail.native.url` (`unix:///...` socket, loopback `http://`, or cluster mTLS `https://`), authenticated with the shared bearer secret `setting:mail.native.secret` entered in Admin › Apps › Mail › Settings, field **Mail server shared secret**. Go on when the setting is reported as set. Deployment-level native mail settings read at startup include `setting:workspace.nativeMail.endpoint`, `setting:workspace.nativeMail.internalSecret`, `setting:workspace.nativeMail.gatewayUrl`, `setting:workspace.nativeMail.smtpBind`, `setting:workspace.nativeMail.submissionBind`, `setting:workspace.nativeMail.imapBind`, `setting:workspace.nativeMail.proxyProtocol`, `setting:workspace.nativeMail.tlsCert`, `setting:workspace.nativeMail.tlsKey`, `setting:workspace.nativeMail.rspamdUrl`, `setting:workspace.nativeMail.rspamdFailMode`, `setting:workspace.nativeMail.clamavAddr`, and `setting:workspace.nativeMail.testPeerAddr`.
3. Test it: `capability:mail.admin.connection.test` checks connectivity and reads the domains; in test mode it also sends from Alice to Bob, waits for the message, and checks that mail to other domains is refused. Each check answers how it went.
4. Give people mailboxes the server holds: `capability:mail.admin.binding.set` with the person's id (from `capability:organization.member.list`), the address and `bound` true. They then open it in Web Mail as their own.
5. Shared mailboxes such as `support@`: `capability:mail.shared.create` with an address in one of the server's domains, then `capability:mail.shared.member.set` for each member with `read`, `sendAs` and `manage`, each apart. `capability:mail.shared.list` reads them back.
6. Provision a domain-bound personal mailbox directly in `open-workspace-mail`: `capability:mail.admin.mailbox.create` with the member's `user` id, company `address`, and `requireVerifiedDomain` true when restricting to verified company domains.
7. Mailbox aliases: `capability:mail.alias.list` reads aliases; `capability:mail.alias.add` points an alias address on a held domain to a primary mailbox; `capability:mail.alias.remove` removes an alias.
8. POP and IMAP client access controls: read with `capability:mail.access.policy.get` and toggle `setting:mail.imapEnabled` and `setting:mail.popEnabled` with `capability:mail.access.policy.set` (or `capability:admin.setting.change`).
9. Spam, malware, attachment limits, and mandatory legal signature: read with `capability:mail.security.policy.get` and update with `capability:mail.security.policy.set`, governing `setting:mail.security.spamFilterEnabled`, `setting:mail.security.spamThreshold`, `setting:mail.security.spamAction`, `setting:mail.security.virusScanEnabled`, `setting:mail.security.blockExecutableAttachments`, `setting:mail.attachments.maxOutboundBytes` (25 MB default), `setting:mail.attachments.maxInboundBytes` (50 MB default), and `setting:mail.legalSignature`. Inbound delivery hooks use `capability:mail.inbound.receive` to enforce all inbound limits, scanning, spam routing, organization rules, aliases, and personal sender blocks.
10. Organization mail filtering rules: list with `capability:mail.org.rule.list`, create with `capability:mail.org.rule.create`, update with `capability:mail.org.rule.update`, and delete with `capability:mail.org.rule.delete`.
11. Organization-wide outgoing SMTP mail gateway: read with `capability:mail.gateway.get`, configure with `capability:mail.gateway.set` (`setting:mail.gateway.enabled`, `setting:mail.gateway.host`, `setting:mail.gateway.port`, `setting:mail.gateway.security`, `setting:mail.gateway.user`, `setting:mail.gateway.from`, `setting:mail.gateway.fromName`; the administrator enters `setting:mail.gateway.secret` directly in Admin › Apps › Mail and never into chat), and verify connectivity with `capability:mail.gateway.test`.
12. Domain deliverability and live DNS verification: generate copy-paste DNS records (MX, SPF, DKIM with `open-workspace-mail`'s active signing key, DMARC, PTR, MTA-STS, and TLS-RPT) with `capability:mail.deliverability.records`, run live DNS checks and inspect spam/refusal risk warnings with `capability:mail.deliverability.check`, and send a diagnostic outbound test email to a chosen recipient with `capability:mail.deliverability.test`.

### External delivery and group mail

For the step-by-step procedure, use the admin-group-mail skill. Read `capability:mail.external.get` for the organization, department, group members, user, or group address. Check the effective values and sources first. Change only the requested target using `capability:mail.external.set` with its current version and complete local overrides. Omitted rules inherit. The settings are `setting:mail.external.inbound`, `setting:mail.external.domains` and `setting:mail.external.outbound`. A group address requires a verified domain, explicit activation, a sender role and a reply destination. Its settings do not change member mailboxes. Check the person's effective send identities with `capability:mail.group.identities` when acting as that person. Test delivery with controlled recipients only.

### Mailboxes people connect themselves

1. Control external mail accounts organization-wide with `capability:mail.external.policy.get` and `capability:mail.external.policy.set` (or `capability:admin.setting.change`), which govern `setting:mail.externalAccounts.allowed` (enabled by default; turning it off refuses new external connections as well as external reads, syncs, and sends) and `setting:mail.connect.providers` (`gmail`, `microsoft`, `imap`). Take out what the organization does not want.
2. **Gmail**: `setting:mail.google.clientId`, and the client secret, `setting:mail.google.clientSecret`, which the administrator types into Admin › Apps › Mail › Settings, field **Google application's client secret**.
3. **Microsoft 365**: `setting:mail.microsoft.clientId`, `setting:mail.microsoft.tenant` (the tenant's id or domain; `organizations` takes any work account), and the secret, `setting:mail.microsoft.clientSecret`, in the field **Microsoft application's client secret**. Shared mailboxes people may look for are named in `setting:mail.microsoft.sharedMailboxes`, since Microsoft Graph lists none.
4. **IMAP and SMTP**: `setting:mail.imap.servers` names the hosts allowed, such as `imap.example.com` or `*.example.com`; none by default, and a server not listed is refused. People then connect with a password made for applications, which they type into Mail themselves, never to you. Where the servers sign in by OAuth instead: `setting:mail.imap.oauth.authorizeEndpoint`, `setting:mail.imap.oauth.tokenEndpoint`, `setting:mail.imap.oauth.clientId`, `setting:mail.imap.oauth.scope`, and the secret, `setting:mail.imap.oauth.clientSecret`, in the field **IMAP servers' OAuth client secret**.
5. **National clouds and endpoint pinning**, the deployment's alone: `setting:mail.google.authorizeEndpoint`, `setting:mail.google.tokenEndpoint`, `setting:mail.google.revokeEndpoint`, `setting:mail.google.apiEndpoint`, `setting:mail.microsoft.loginEndpoint` and `setting:mail.microsoft.graphEndpoint` are strictly pinned to official Google and Microsoft HTTPS hosts in production. Change them only for an official Microsoft national cloud; loopback test fakes are permitted solely under `WORKSPACE_TESTING=1`.
6. **Delegated Gmail mailboxes**, only if wanted: the Google service account's JSON key is `setting:mail.google.serviceAccount`, typed by the administrator into the field **Google service account's key, for delegated mailboxes**.
7. People connect their own mailbox in Mail (`capability:mail.account.connect` answers the address they open in their browser). You never connect a mailbox for someone else.

### Bring an existing IMAP mailbox into `open-workspace-mail`

**Admin › Apps › Mail › Undo Send period** controls the default wait for individual sends (`setting:mail.undoSendSeconds`). Choose 5, 10, 15, 20 or 30 seconds. Members can use **Mail settings › Undo Send** to pick a personal period or follow the organization. Changes apply when a message is queued.

To allow members to use **Mail settings › Import old mail** for their own assigned native mailbox, enable `setting:mail.import.personal`. Personal enrollment starts disabled.

1. The deployment operator configures the optional private import worker with `setting:mail.import.url` and `setting:mail.import.secret`. The shared secret is set directly on the deployment and its worker. Do not request or pass a password through an agent.
2. Confirm the person, their already-connected IMAP source address, and the destination mailbox on this organization's `open-workspace-mail` server. Read existing jobs with `capability:mail.import.list`. With the administrator's approval, `capability:mail.import.create` tests both mailboxes and returns a ready import. Retry a lost response with the same client-generated UUID and the same pair. A source that has no existing connection can instead be selected by its allowed IMAP host and a current member. Its import waits for the administrator to enter a password or OAuth token personally in **Bring mail in**. Never request or pass that value.
3. Show both addresses to the administrator. On confirmation, call `capability:mail.import.run` with the import id and latest revision. Read `capability:mail.import.get` for per-folder source, target, copied, already copied and failed counts. The source owner receives a notice.
4. `capability:mail.import.stop` interrupts this copy and retains the working archive. A later run copies newly arrived mail. `capability:mail.import.retry` retries just the reported failures. Every change needs the latest revision.
5. After checking the result, ask the administrator before calling `capability:mail.import.end`. This permanently erases the private working copy. Mail already delivered to the target and the original personal connection remain available.
6. For streamlined small-team bulk IMAP migrations (up to 100 mailboxes without a separate Vandelay worker), use `capability:mail.import.job.create` (with structured mailbox mappings or CSV, folder mapping, and SSRF-checked IMAP host), list jobs with `capability:mail.import.job.list`, inspect per-mailbox progress and partial errors with `capability:mail.import.job.get`, resume or retry failed items idempotently with `capability:mail.import.job.retry`, and cancel active jobs while erasing sealed credentials with `capability:mail.import.job.cancel`. Never ask for or repeat source passwords or OAuth tokens in chat; direct the administrator to Admin › Apps › Mail › Bring mail in.

### Regions

Where the organization's residency policy limits where mail is kept, declare where each provider keeps it, by a region's id as `capability:region.region.list` names it: `setting:mail.google.region`, `setting:mail.microsoft.region`, `setting:mail.imap.region`. Left empty, a region is not declared, and such a policy does not let people connect mailboxes there. Declare only what the provider's own console says; do not guess a region.

## Outside the workspace

- **`open-workspace-mail`, connected.** The `open-workspace-mail` service runs on the same machine (`unix:///...` or loopback `http://`) or as a cluster `--role mail` node over mTLS `https://`. The shared bearer secret goes into `setting:mail.native.secret` in Admin › Apps › Mail › Settings, and `open-workspace-mail` authorizes every request against `apps/api`.
- **Google.** In the Google Cloud console, for a project of the organization's Google Workspace: an OAuth client of the type web application, of an internal application (so that Gmail's restricted scope needs no review), with the redirect URI that Admin › Apps › Mail shows under **Redirect URI to register at Google and Microsoft**. The client id is not a secret and may be given here; the client secret goes into Admin only. For delegated mailboxes: a service account given domain-wide delegation for the scope `https://www.googleapis.com/auth/gmail.modify` in the Google Admin console › Security › API controls.
- **Microsoft.** In Microsoft Entra, an app registration with the same redirect URI and the delegated permissions `Mail.ReadWrite`, `Mail.Send`, `Mail.ReadWrite.Shared`, `Mail.Send.Shared` and `User.Read`, consented for the organization. The application (client) id may be given here; a client secret is made under Certificates & secrets and goes into Admin only.
- **IMAP by OAuth.** At the servers' authorization server, an application with the same redirect URI.

## Verify

- `capability:mail.status.get` and `capability:mail.admin.overview.get`: the mode chosen, the instance answering, its domains.
- `capability:mail.admin.connection.test`: every check passed.
- For connected providers there is no test an administrator's agent can run for others: a person connects a mailbox and `capability:mail.account.list` shows theirs as working. Say that this was not verified until someone did.
- Sent mail on the organization's server: `capability:mail.admin.delivery.search` finds sends by sender, recipient, time or Message-ID with each recipient's delivery. The search itself is audited; records are kept `setting:mail.delivery.retentionDays` days.

## When it fails

| What you see | What it means, and what to do |
| --- | --- |
| Admin says the deployment does not offer self-hosted mail | `setting:mail.selfHosted` is off for the deployment: its administrator's to change |
| The instance is "Not answering", or the session check fails | The address is wrong or unreachable from the server, or the administrator's name or secret is: the administrator sets them again in Admin › Apps › Mail › Settings |
| "Not completely set" | The mode is `connected` and the address, administrator or secret is missing |
| `capability:mail.account.connect` is refused for people | The organization does not allow the provider (`setting:mail.connect.providers`), has not set its application, or a residency policy refuses a provider without a declared region |
| The provider refuses the sign-in with a redirect mismatch | The redirect URI registered there is not exactly the one Admin shows |
| An IMAP server is refused with `forbidden` | Its host is not in `setting:mail.imap.servers` |
| A delegated Gmail mailbox answers `not_configured` | No service account key is set |

## Undo

- `setting:mail.native.mode` to `off` disconnects the instance; its mail stays stored in the workspace database and blob store.
- Take a provider out of `setting:mail.connect.providers`: nobody connects there any more. Mailboxes already connected are ended per person with `capability:mail.admin.account.end`, which forgets their sealed credentials; their mail stays at its provider. Ask first.
- `capability:mail.admin.binding.set` with `bound` false takes a mailbox away from a person. `capability:mail.shared.remove` removes a shared mailbox from the workspace: its members lose it at once, and its mail stays governed by retention policy. Ask first.

## Retain a departing member's original mailbox

1. Identify the two personal mailbox bindings. Suspend the departing member in this organization. This ends that member's access here. A person who belongs to another organization can still use it.
2. `open-workspace-mail` enforces authentication and send denial for the suspended account automatically through `modules/authorization` and grants the successor read-only access on every mailbox folder, including Inbox and custom folders. Check the account's receiving policy separately.
3. In Admin › Apps › Mail › People's mailboxes select **Retain a mailbox**, the old personal mailbox and the successor's own mailbox. Programs use `capability:mail.admin.mailbox.retain` with the former and successor member IDs, original address and successor's address (`via`). Open Web Mail's avatar menu as the successor. Reading and downloading use the successor's native read-only grants. The retained mailbox's address, account ID and contents remain preserved.
4. The administrator sees the action in the audit log. The operation records the original address, two members and native mailbox ID in the event. Repeat the same selection to verify it. An organization administrator can take away the retained binding at any time.

### Authorizing an old-mail import

In Admin › Apps › Mail, register the displayed redirect URI on the organization's existing Google or Microsoft mail application. Allow the source IMAP hostname and the provider's delegated mail scope. Google requires `https://mail.google.com/`; Microsoft requires `https://outlook.office.com/IMAP.AccessAsUser.All` and offline access. The person selects **Authorize this import** on their prepared import. They can give consent again on the same job after revocation. Never ask the person to paste a code, access token or refresh token into Chat.

### Credentials and existing connections

| Where the credential is used | What the operator checks |
| --- | --- |
| Workspace session or program credential | Verify the original person cannot access this organization after suspension. Other memberships and the identity provider's sessions are governed separately. |
| Native mail app passwords and OAuth2 client grants | Verify that the former member's issued app passwords and OAuth2 client grants are revoked in `open-workspace-mail` and `modules/authorization`. |
| Already open IMAP or SMTP submission connection | `open-workspace-mail` broadcasts revocation disconnect signals over the internal event stream / Valkey `workspace.mail.*` bus to drop active IMAP and SMTP connections without restarting the service. |
| External IMAP, Gmail, Microsoft 365 or federated identity | Remove workspace-held credentials with `capability:mail.admin.account.end` and request provider-side revocation from the issuing administrator. Retained mailbox access here covers a native `open-workspace-mail` account only. |
