# Mail

Company mail: a self-hosted Stalwart instance for each organization, and the mailboxes people already have at Gmail, Microsoft 365 or any server reached by IMAP and SMTP, in one Mail app that follows Gmail.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | E1 to E8, G7, in the [roadmap](../../docs/roadmap.md#mail) |
| Requirements | [Mail](../../docs/requirements-mail.md): MAIL-001 to MAIL-094, scenarios MAT-01 to MAT-22; COM-02, COM-05, COM-08, CON-01 to CON-04, GLB-025, GLB-049 |
| Read first | [The Mail requirements](../../docs/requirements-mail.md), [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md), [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Gmail, measured](../../docs/ui/mail.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/organization`; `modules/drive` and `modules/office` for sheet cards |
| Today | E1 in progress: the contract (`contracts/`: the provider with its declared abilities, mailboxes, bindings, sends, delivery records and the event `mail.connection.tested`); Stalwart over JMAP with the management objects of its 1.x line, reaching each organization's instance by its settings and acting in a person's mailbox by Stalwart's master login; the settings and secret of MAIL-003; the capabilities `mail.status.get`, `mail.mailbox.list`, `mail.admin.overview.get` and `mail.admin.connection.test`; Admin › Apps › Mail (not configured with the three ways on, the state, address, domains and test mailboxes, the connection test); `open-workspace add mail --test` (apps/server/bin/mail.mjs) with Stalwart 1.2.0 for macOS ARM64 pinned by its checksum, run by `open-workspace start`. Checked against the JMAP stand-in of tests/support, not a running Stalwart. `client/`'s app is still greyed in the launcher until Web Mail (E2). |

## Owns

- The mail contract and its four providers: Stalwart over JMAP, Gmail, Microsoft 365, IMAP with SMTP
- Bindings of mailboxes to people, with sealed credentials; the state of sends; delivery records' metadata
- Shared mailboxes' membership and rights, carried over to Stalwart
- Web Mail, the menu of mailboxes, sheet cards in mail, Admin › Apps › Mail
- The command that sets up a local test instance

## Offers to others

- `mail.*` capabilities and events for flows
- Sending as a person or a shared mailbox, checked as the caller

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| E1 | The contract; Stalwart over JMAP; Admin › Apps › Mail; the local test (MAT-01) | in progress |
| E2 | Web Mail, sending once, the menu of mailboxes, shared mailboxes on Stalwart (MAT-02, MAT-04 in part) | planned |
| E3 | Gmail, Microsoft 365, IMAP with SMTP (MAT-06 to MAT-08) | planned |
| E4 | Delivery tracking, messages as attachments, sheet cards, privacy (MAT-03, MAT-04, MAT-09, MAT-10) | planned |
| E5 | A company's deployment: PostgreSQL, the container, mail on the internet, operations, backup and restore (MAT-05) | planned |
| E6 | Handing a leaver's mailbox over, bulk management (MAT-20, MAT-21) | planned |
| E7 | End-to-end encrypted and password-protected mail, privacy aliases, encrypted file sharing (MAT-22) | planned |
| E8 | Bringing old mail in, with Vandelay run apart (MAT-11 to MAT-15, [decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md)) | planned |
| G7 | A message's own date and language kept; sent and received told apart; templates per recipient (GAT-12, GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No mail server is built here: Stalwart is upstream's release, run apart and reached only over its protocols
- The provider holds the mail; the workspace keeps no copy of a mail store
- Credentials are sealed on the server and never reach the browser or a log
- Mail keeps its own meaning of access, checked on the server for each call
