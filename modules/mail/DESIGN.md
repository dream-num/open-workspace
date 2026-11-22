# Mail: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md); what it must do is in [the Mail requirements](../../docs/requirements-mail.md), and the choices of providers and of Stalwart in [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (the models page and server share, and the routes of what is not JSON), `server/` (the service, `instance.ts`, `bindings.ts`, `importer.ts`, and `providers/stalwart`, `providers/gmail`, `providers/microsoft`, `providers/imap` behind `providers/provider.ts`), `client/` (Web Mail and the Admin page). Its records are JSON beside their keys in both databases (`platform/database/src/schema/mail.ts`, migration 100): `mail_instances`, `mail_mailboxes`, `mail_access`, `mail_sends` with each recipient's delivery inside, `mail_providers`, `mail_imports`, `mail_import_items`, `mail_pending`.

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
- **A credential the provider refuses** is the mailbox's, not the caller's: the refusal is `precondition_failed` (HTTP 412, the command line's exit 7) with what to do, never `unauthenticated`, which would tell the page, a program or the command line that its own sign-in is gone. A bound mailbox is then marked for connecting again, and the menu of mailboxes says so.
- **Sheet cards.** The message carries the sheet's title and link, marked so that Web Mail knows it is a card. Web Mail draws the card when it shows the message, asking Drive for the sheet's current cover as the reader; a reader without access gets a restricted card. Nothing of the sheet is in the message.
- **Remote content** in a message is replaced by placeholders; shown on request, it is fetched by the workspace and served from its own address.
- **The local test** is started by `open-workspace add mail --test`, which fetches the pinned release, checks its checksum, starts it on the loopback address with SQLite under the data directory, limits it to `openworkspace.test`, and creates Alice and Bob unless they exist.

## Interface

Follows Gmail: the side column of labels, the list of conversations, the reading pane, the composer, and the account menu at the top right, which here lists the mailboxes a person may use.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **How a workspace account signs in to Stalwart.** Taken for E1: the workspace makes each account with a long random secret it seals and signs in with it; a shared mailbox is an account the workspace holds, its members' rights the workspace's, carried over to Stalwart by JMAP sharing ([decision 0047](../../docs/decisions/0047-mail-accounts-kept-by-the-workspace.md)). Signing in through the workspace by OpenID Connect comes with E5, for mail programs.
- **Stalwart's management calls and configuration** (`x:Domain`, `x:Account`, `x:NetworkListener`, a `config.json` naming the SQLite store, `STALWART_RECOVERY_ADMIN` and a first start in recovery mode) were written from the 1.1.1 sources and schema: the machine E1 was built on could not fetch the release. Recovery mode listens on every interface for the moments of the first setup; the listeners made then are on the loopback address. To check on the release before E5, with its checksums recorded in `server/local.ts`.
- **Mail outside the demonstration domain in test mode** is refused by the workspace before submission; Stalwart's own refusal (an MTA rule) is to be added once checked on the release.
- **Which delivery history the pinned Community release keeps.** E4 reads JMAP's submission status per recipient; Stalwart's delivery log is not read yet.
- **Sending once on providers without submissions.** Gmail and SMTP have no submission to find again; a retry looks for the Message-ID in Sent, and a submission that timed out before the copy reached Sent can still go twice. Microsoft 365 finds it by `internetMessageId` in Sent Items.
- **The page's address for the providers' sign-in** is `WORKSPACE_URL`, or the page's own origin where the deployment has none; the organization registers `<that address>/workspace-api/mail/oauth/<gmail|microsoft>/callback` with Google and Microsoft.
- **Numbers taken:** a send waits 30 seconds for its submission (RFC 5321 lets a server take minutes; a person does not wait that long), delivery records are kept 90 days (MAIL-031), an attachment is up to 25 MB (Gmail's limit), files waiting to be attached are kept a day, a remote picture is up to 10 MB and 10 seconds; each is a setting where an administrator would change it.
- **Which platforms the local test supports after macOS ARM64.** Linux x64 and ARM64 and macOS x64 are in the release table; Windows is not.
