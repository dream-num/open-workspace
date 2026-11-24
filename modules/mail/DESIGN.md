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
- **Mailboxes until E2**: no bindings were stored. In test mode the organization's administrators have Alice and Bob, Alice first (MAIL-011); E2 keeps that and adds the stored bindings after them. Migration id 195 was set aside in E1 and not used; E2's is 200.
- **The local test** ([apps/server/bin/mail.mjs](../../apps/server/bin/mail.mjs)): `open-workspace add mail --test` fetches Stalwart 1.2.0's archive for macOS ARM64 from upstream's release, checks its SHA-256, unpacks it under `<data>/mail`, writes `config.json` for SQLite, keeps the administrator's secret and Alice's and Bob's passwords in `<data>/mail/connection.json` (mode 600) before it touches the instance, then starts Stalwart once in recovery mode on `127.0.0.1:<port>` to make one HTTP listener on the loopback address (and remove any beyond it), set the RCPT stage's `allowRelaying` to `false`, and make `openworkspace.test`, Alice and Bob unless they exist. It then starts it normally, has Alice write to Bob and checks that mail to another domain is refused. `open-workspace start` runs the instance beside the server with its log in `<data>/mail/stalwart.log`, and gives the server its address and secret as the deployment's settings unless the deployment names a mail server of its own. Only HTTP listens: other mail programs (IMAP, SMTP submission) are not turned on in test mode.

## E2 as built

- **Contract** ([contracts/index.ts](contracts/index.ts)), by addition: `MailboxAccess` (a mailbox and, for a shared one, the member's own through which the provider reaches it), `MailSearch` with every condition of MAIL-027 and a folder (`inbox`, `sent`, `drafts`, `all`), `MailMessage` and `MailThread`, `MailAttachment`, `SharedMailbox`; the provider's `search`, `thread`, `mark`, `download`, `createShared`, `setSharedMember`, `removeShared`, `hasMailbox`, `unsupportedConditions` and `send(…, { retry })`; the events `mail.message.sent`, `mail.message.marked`, `mail.binding.changed`, `mail.shared.created`, `mail.shared.member.changed` and `mail.shared.removed`, none carrying a subject or text.
- **Capabilities** ([server/capabilities.ts](server/capabilities.ts)): `mail.message.search`, `mail.thread.get`, `mail.message.mark`, `mail.attachment.get`, `mail.message.send`, `.reply`, `.forward`, `mail.shared.list` and `mail.shared.member.set` on every channel; `mail.shared.create`, `mail.shared.remove` and `mail.admin.binding.set` for administrators, over HTTP and the command line and over MCP where administration is opened. The names are the ones the Workspace Agent's rules already speak of (`mail.message.send`, `.reply`, `.forward`) and MCP's `core` toolset lists (`mail.message.search`).
- **Who may use a mailbox** ([server/service.ts](server/service.ts), `use`) is checked on the server for every call (MAIL-004): one's own (in test mode the administrators' Alice and Bob; then the bindings an administrator made), or a shared one one is a member of, with reading and sending as checked apart. A mailbox one may not use is refused with `forbidden` whether it exists or not.
- **Shared mailboxes on Stalwart.** A shared mailbox is a group account of Stalwart 1.x (`x:Account` of type `Group`), which cannot sign in, not even through the master login. Its members are user accounts whose `memberGroupIds` name it; they see it in their own JMAP session as an account shared with them. So the workspace reaches a shared mailbox through the member's own mailbox on the instance (`via`, their first binding there), and a member who may read or send needs one: `mail.shared.member.set` refuses with `precondition_failed` until an administrator binds one. Mail sent as a shared address is submitted from the member's account with an identity for the group's address, which Stalwart lets members use, and then moved into the group's Sent with `Email/copy` and `onSuccessDestroyOriginal`, since Stalwart keeps it only in the submitting member's Sent. One more audit record of the send names the shared mailbox as its resource and `onBehalfOf`, beside the pipeline's record of who called.
- **Sending once** (MAIL-021): `mail_sends` keeps each send by the caller's id with the Message-ID the workspace made, a fingerprint of the message and its outcome. The same id and message again answers the first outcome; the same id for another message is `conflict`. A submission not answered in time leaves the send `pending` and answers `unavailable` with `retryable`; tried again, the provider looks for the Message-ID first: found submitted, it is answered as `found` and not sent again (and, for a shared mailbox, filed in its Sent if it is not yet); found as an unsent draft, the draft is destroyed and the message sent.
- **Search** runs on Stalwart as one `Email/query` FilterCondition with every condition given, `inMailbox` for a folder and none for the whole mailbox, sorted by arrival, with `calculateTotal`. A provider declares the conditions it cannot answer; the page shows them disabled with the reason and the server refuses them with `unsupported`.
- **Reading** gives a message's text; one with HTML only has its text taken out without markup ([server/text.ts](server/text.ts)), until E4 cleans HTML and shows it. Files are read with `mail.attachment.get`, which checks that the file is one of the message's each time.
- **Web Mail** ([client/WebMail.tsx](client/WebMail.tsx)): `#/mail/<mailbox>/<inbox|sent|drafts|all>[/<message>]` and `#/mail/<mailbox>/search/<query>[/<message>]`. The menu of mailboxes sits at the top right before the account, apart from the workspace's account menu (MAIL-022). Answers are kept to the mailbox that asked and the latest question ([client/scope.ts](client/scope.ts)); a draft keeps the mailbox it was started in and each mailbox shows its own ([client/drafts.ts](client/drafts.ts)); the composer always shows the address it sends from. The search box reads Gmail's operators ([client/search.ts](client/search.ts)). The bar is Mail's own, built from the shell's parts, since the product bar has no place for an app's control before the account.
- **Admin › Apps › Mail** gives people mailboxes the instance holds and manages shared mailboxes with each member's three rights.
- **Where the next packages go**: E3's providers implement the same `MailProvider` and declare `unsupportedConditions`; E4's delivery records, originals and sheet cards hang off `mail_sends` and the reading pane; E8's import is found by the same search; WA3's routines call these capabilities.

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
- E2's shared mailboxes rest on what Stalwart 1.x's documentation and support forum say, checked only against the stand-in: that a member's session names the group's account by its address (or its local part, which the provider accepts too), that a member may make an identity for the group's address, and that `memberGroupIds` takes a patch per group. To verify on a running Stalwart 1.2.
- Reading and sending as a shared mailbox are apart in the workspace and in Web Mail, but Stalwart's group membership gives a member both in their own mail programs. Keeping them apart there too needs Stalwart's access lists on the group's folders or a rule on the sending address; which one is for the owner (MAIL-024's "the same rights hold in the mail programs").
- Removing a shared mailbox takes every member out of its group and keeps the group with its mail on the instance; deleting the mail is left to the instance's administrators. The alternative was to delete the group with the mailbox.
- A person's binding taken away does not take them out of the groups they reached through it; their workspace membership of shared mailboxes stays and is refused at use until another mailbox of theirs is bound.
- Drafts are kept in the page, per person and mailbox, for the browser's session. Writing them to the provider's Drafts (and `mail.draft.*`, which the Workspace Agent's rules already name as `mail.draft.send`) is for a later step; until then the Drafts folder lists only what the provider holds there.
- Gmail's screens that docs/ui/mail.md left out (a narrow window, the account switcher with several accounts, a delegated mailbox) were not captured in E2: the machine it was built on had no access to Google's products.
