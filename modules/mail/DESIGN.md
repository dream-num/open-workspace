# Mail: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md); what it must do is in [the Mail requirements](../../docs/requirements-mail.md), and the choices of providers and of Stalwart in [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, `MailProvider`, capability and event definitions), `server/` (the service and `providers/stalwart`, `providers/gmail`, `providers/microsoft`, `providers/imap`), `client/` (Web Mail and the Admin page).

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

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

- How a workspace account signs in to Stalwart: Stalwart signing people in through the workspace by OpenID Connect, which its Community edition supports, or the workspace keeping a credential per person. To settle in E1.
- Which delivery history the pinned Community release keeps.
- Which platforms the local test supports after macOS ARM64.
