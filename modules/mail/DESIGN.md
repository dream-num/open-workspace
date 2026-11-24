# Mail: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md); what it must do is in [the Mail requirements](../../docs/requirements-mail.md), and the choices of providers and of Stalwart in [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, `MailProvider`, capability and event definitions), `server/` (the service and `providers/stalwart`, `providers/gmail`, `providers/microsoft`, `providers/imap`), `client/` (Web Mail and the Admin page).

## Contracts

The sketch below was the shape before E1. What E1 settled is in [contracts/index.ts](contracts/index.ts): `MailProvider` names the organization and the mailbox in each call, since whether the caller may use a mailbox is the module's to check before it asks; it declares its `abilities`; `Mailbox`, `Binding`, `OutgoingMessage` with the send's id and its Message-ID, `SendOutcome` per recipient and `DeliveryRecord` are the shapes the later steps fill. The event `mail.connection.tested` is the first of `mailEvents`.

```ts
interface MailProvider {
  supports: { sharedMailboxes: boolean; sendAs: boolean; deliveryStatus: boolean; serverSearch: boolean; push: boolean;
              original: boolean; manageAccounts: boolean };
  mailboxes(binding: Binding): Promise<Mailbox[]>;                       // personal, shared or delegated, with the rights the provider gives
  list(context: ExecutionContext, mailbox: MailboxRef, query: MailQuery): Promise<Page<MailThread>>;
  read(context: ExecutionContext, message: MessageRef): Promise<Message>;
  original(context: ExecutionContext, message: MessageRef): Promise<ReadableStream>;   // .eml
  send(context: ExecutionContext, send: Send): Promise<SendOutcome>;     // the send's id makes a retry find the first
  delivery?(context: ExecutionContext, send: SendRef): Promise<DeliveryRecord[]>;
}
interface Binding { user: Id<"user">; provider: "stalwart" | "gmail" | "microsoft" | "imap"; address: string; secret: SecretRef }
```

## E1 as built

- **Settings** ([server/settings.ts](server/settings.ts)): `mail.selfHosted` is the deployment's (whether self-hosted mail is offered); `mail.stalwart.mode` (`off`, `test`, `connected`), `mail.stalwart.url`, `mail.stalwart.user` and the secret `mail.stalwart.secret` are each organization's, set by the deployment's `WORKSPACE_MAIL_STALWART_…` or in Admin › Apps › Mail. A test instance's address must be on the machine; a connected one on another machine must be HTTPS (MAIL-063). Connecting an instance is changing these settings through Admin's own capability, with its history and audit.
- **Provider** ([server/providers/stalwart.ts](server/providers/stalwart.ts)): JMAP over the platform's `fetch`. Accounts and domains are Stalwart 1.x's management objects (`x:Domain`, `x:Account`, capability `urn:stalwart:jmap`), which it serves over JMAP; its REST management API of the 0.x line is gone. A person's mailbox is reached with Stalwart's master login, `<address>%<administrator>` with the administrator's secret, so the workspace keeps one credential per instance (see "Open"). The session's `apiUrl` names Stalwart's public address, of which only the path is used.
- **Capabilities** ([server/capabilities.ts](server/capabilities.ts)): `mail.status.get` and `mail.mailbox.list` for everyone, on every channel; `mail.admin.overview.get` and `mail.admin.connection.test` for the organization's administrators, over HTTP and the command line and over MCP where the organization opens administration. In test mode the connection test sends from Alice to Bob, waits for it in Bob's inbox (MAIL-091's five seconds) and sends to `check@outside.invalid`, which must be refused.
- **Mailboxes until E2**: no bindings are stored yet. In test mode the organization's administrators have Alice and Bob, Alice first (MAIL-011); everyone else has none. E2 stores `mail_bindings` and replaces this; migration id 195 was set aside for it in E1 and not used.
- **The local test** ([apps/server/bin/mail.mjs](../../apps/server/bin/mail.mjs)): `open-workspace add mail --test` fetches Stalwart 1.2.0's archive for macOS ARM64 from upstream's release, checks its SHA-256, unpacks it under `<data>/mail`, writes `config.json` for SQLite, keeps the administrator's secret and Alice's and Bob's passwords in `<data>/mail/connection.json` (mode 600) before it touches the instance, then starts Stalwart once in recovery mode on `127.0.0.1:<port>` to make one HTTP listener on the loopback address (and remove any beyond it), set the RCPT stage's `allowRelaying` to `false`, and make `openworkspace.test`, Alice and Bob unless they exist. It then starts it normally, has Alice write to Bob and checks that mail to another domain is refused. `open-workspace start` runs the instance beside the server with its log in `<data>/mail/stalwart.log`, and gives the server its address and secret as the deployment's settings unless the deployment names a mail server of its own. Only HTTP listens: other mail programs (IMAP, SMTP submission) are not turned on in test mode.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `mail_instances` (organization, JMAP address, mode, secret reference): one Stalwart instance per organization
- `mail_bindings` (user, provider, address, secret reference, state)
- `mail_shared_members` (shared mailbox, user, can read, can send as, can manage): what the workspace says; Stalwart is brought in line with it
- `mail_sends` (id, user, mailbox, address sent as, message id, state, the provider's submission id)
- `mail_delivery` (send, recipient, status, reason, attempts, times), kept as long as the organization's administrators set (90 days by default), without content

The mail itself stays with its provider.

## How it works

- **Stalwart** is reached over JMAP for mailboxes, search and submission (RFC 8621), and through its management interface for accounts, domains and group mailboxes. The workspace's server holds the credentials; the page never talks to Stalwart.
- **Sending once.** A send is written with its id and the message id the workspace made before it is submitted. After a timeout, the provider is asked for a submission or a sent message with that message id before anything is submitted again.
- **Shared mailboxes** are Stalwart's group mailboxes with access control; members' rights are the workspace's and are carried over. Sending as a shared address is checked by the workspace and by Stalwart's check of the sending address, so mail programs are held to it too.
- **Gmail and Microsoft 365** go through the organization's own application at each, with a person's consent; their shared and delegated mailboxes come with the provider's rights.
- **IMAP with SMTP** binds a mailbox by its addresses and OAuth or a password for applications, sealed.
- **Sheet cards.** The message carries the sheet's title and link, marked so that Web Mail knows it is a card. Web Mail draws the card when it shows the message, asking Drive for the sheet's current cover as the reader; a reader without access gets a restricted card. Nothing of the sheet is in the message.
- **Remote content** in a message is replaced by placeholders; shown on request, it is fetched by the workspace and served from its own address.
- **The local test** is started by `open-workspace add mail --test`, which fetches the pinned release, checks its checksum, starts it on the loopback address with SQLite under the data directory, limits it to `openworkspace.test`, and creates Alice and Bob unless they exist.

## Interface

Follows Gmail: the side column of labels, the list of conversations, the reading pane, the composer, and the account menu at the top right, which here lists the mailboxes a person may use.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- How a workspace account signs in to Stalwart, for the owner to settle (E1's step 6). Built in E1, as a proposal: the workspace's server never holds a credential per person; it acts in a person's mailbox with Stalwart's master login (`<address>%<administrator>`), one sealed credential per instance, and checks the person's right to the mailbox itself before it asks (MAIL-004). People's own mail programs, where an organization turns IMAP or SMTP submission on, would sign in to Stalwart by OpenID Connect against the workspace, which Stalwart's Community edition supports as an external directory; that part is not built. The alternatives were a password per person kept sealed by the workspace (more secrets, each to rotate) and OpenID Connect for the workspace's own calls too (a token per person per call). In production the master login asks for an administrator with Stalwart's impersonation permission rather than its recovery administrator.
- Which delivery history the pinned Community release keeps.
- Which platforms the local test supports after macOS ARM64. Only `darwin-arm64` is pinned; Stalwart publishes the same archive for Linux and Intel macOS, each needing its own checksum here.
- The pinned checksum of Stalwart 1.2.0 for macOS ARM64 was computed from the archive as downloaded on 2026-11-25, not compared with a digest upstream publishes (its releases carry Sigstore bundles and build attestations, which the command does not check yet).
