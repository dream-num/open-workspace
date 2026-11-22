# Mail

Company mail: a self-hosted Stalwart instance for each organization, and the mailboxes people already have at Gmail, Microsoft 365 or any server reached by IMAP and SMTP, in one Mail app that follows Gmail.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | E1 to E8, G7, in the [roadmap](../../docs/roadmap.md#mail); `services/mail-import` for E8 |
| Requirements | [Mail](../../docs/requirements-mail.md): MAIL-001 to MAIL-094, scenarios MAT-01 to MAT-22; COM-02, COM-05, COM-08, CON-01 to CON-04, GLB-025, GLB-049 |
| Read first | [The Mail requirements](../../docs/requirements-mail.md), [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md), [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Gmail, measured](../../docs/ui/mail.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/organization`; `modules/drive` and `modules/office` for sheet cards |
| Today | E1 to E4 and E8 are built. `contracts/` (`@open-workspace/mail-contracts`) holds what page and server agree on. `server/` serves one contract (`providers/provider.ts`) with four providers: Stalwart over JMAP and its `x:` management objects (`providers/stalwart.ts`, `jmap.ts`), Gmail (`gmail.ts`), Microsoft 365 with its shared mailboxes (`microsoft.ts`), and IMAP with SMTP (`imap.ts`), each declaring its abilities. `instance.ts` connects an organization's instance or starts the local test (`local.ts`: the pinned release checked by its checksum, SQLite, loopback listeners, Alice and Bob); `bindings.ts` binds people's own mailboxes with sealed credentials; `service.ts` checks every call against the mailbox and its rights, sends once and reads each recipient's delivery; `clean.ts` cleans HTML; `importer.ts` brings an IMAP mailbox in as a task. Everything is a `mail.*` capability with `mail.*` events; `routes.ts` carries bytes, originals, remote pictures and the providers' sign-in callback. `client/` is Web Mail following Gmail and Admin › Apps › Mail with Setup, Mailboxes, Delivery, Providers and Bring mail in. Tested against the stand-ins `tests/support/stalwart-standin.mjs`, `imap-standin.mjs` and `mail-apis-standin.mjs`: no run against Stalwart's release, Google or Microsoft yet ([decisions 0047](../../docs/decisions/0047-mail-accounts-kept-by-the-workspace.md) and [0048](../../docs/decisions/0048-old-mail-by-the-workspace-importer.md)). |

## Owns

- The mail contract and its four providers: Stalwart over JMAP, Gmail, Microsoft 365, IMAP with SMTP
- Bindings of mailboxes to people, with sealed credentials; the state of sends; delivery records' metadata
- Shared mailboxes' membership and rights, carried over to Stalwart
- Web Mail, the menu of mailboxes, sheet cards in mail, Admin › Apps › Mail
- The command that sets up a local test instance

## Offers to others

- `mail.*` capabilities: `mail.mailbox.list`, `mail.folder.list`, `mail.thread.list`, `.get`, `mail.message.get`, `.update`, `.send`, `.original`, `mail.draft.save`, `.remove`, `mail.send.get`, `.list`, `mail.attachment.get`, `.upload`, `.message`, `mail.binding.start`, `.imap`, `.shared`, `.remove`, `mail.member.set`, `.remove`; administrative `mail.instance.get`, `.connect`, `.test`, `.disconnect`, `mail.test.start`, `mail.account.list`, `.create`, `.remove`, `mail.provider.list`, `.set`, `mail.binding.end`, `mail.delivery.search`, `mail.import.create`, `.start`, `.stop`, `.end`, `.get`, `.list`
- Events: `mail.instance.changed`, `mail.mailbox.changed`, `mail.message.sent`, `mail.message.changed`, `mail.binding.changed`, `mail.import.changed`
- Sending as a person or a shared mailbox, checked as the caller

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| E1 | The contract; Stalwart over JMAP; Admin › Apps › Mail; the local test (MAT-01) | done |
| E2 | Web Mail, sending once, the menu of mailboxes, shared mailboxes on Stalwart (MAT-02, MAT-04 in part) | done |
| E3 | Gmail, Microsoft 365, IMAP with SMTP (MAT-06 to MAT-08) | done |
| E4 | Delivery tracking, messages as attachments, sheet cards, privacy (MAT-03, MAT-04, MAT-09, MAT-10) | done |
| E5 | A company's deployment: PostgreSQL, the container, mail on the internet, operations, backup and restore (MAT-05) | planned |
| E6 | Handing a leaver's mailbox over, bulk management (MAT-20, MAT-21) | planned |
| E7 | End-to-end encrypted and password-protected mail, privacy aliases, encrypted file sharing (MAT-22) | planned |
| E8 | Bringing old mail in, with Vandelay run apart (MAT-11 to MAT-15, [decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md)) | done |
| G7 | A message's own date and language kept; sent and received told apart; templates per recipient (GAT-12, GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No mail server is built here: Stalwart is upstream's release, run apart and reached only over its protocols
- The provider holds the mail; the workspace keeps no copy of a mail store
- Credentials are sealed on the server and never reach the browser or a log
- Mail keeps its own meaning of access, checked on the server for each call
