# Mail

Company mail: a self-hosted Stalwart instance for each organization, and the mailboxes people already have at Gmail, Microsoft 365 or any server reached by IMAP and SMTP, in one Mail app that follows Gmail.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | E1 to E8, G7, in the [roadmap](../../docs/roadmap.md#mail) |
| Requirements | [Mail](../../docs/requirements-mail.md): MAIL-001 to MAIL-094, scenarios MAT-01 to MAT-22; COM-02, COM-05, COM-08, CON-01 to CON-04, GLB-025, GLB-049 |
| Read first | [The Mail requirements](../../docs/requirements-mail.md), [decision 0027](../../docs/decisions/0027-mail-providers-and-stalwart.md), [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Gmail, measured](../../docs/ui/mail.md) |
| Depends on | `platform/*`, `modules/authorization`, `modules/organization`; `modules/drive` and `modules/office` for sheet cards |
| Today | E1 to E4 built. E1: the contract (`contracts/`: the provider with its declared abilities, mailboxes, bindings, sends, delivery records); Stalwart over JMAP with the management objects of its 1.x line, reaching each organization's instance by its settings and acting in a person's mailbox by Stalwart's master login; the settings and secret of MAIL-003; `mail.status.get`, `mail.mailbox.list`, `mail.admin.overview.get` and `mail.admin.connection.test`; Admin › Apps › Mail; `open-workspace add mail --test` (apps/server/bin/mail.mjs) with Stalwart 1.2.0 for macOS ARM64 pinned by its checksum. E2: Web Mail at `#/mail` after Gmail (the inbox, sent mail, drafts and all mail, a conversation, the composer with files, reply, reply all and forward, search with Gmail's operators and its options, the menu of mailboxes at the top right); finding mail by every condition of MAIL-027 together on the server; sending once by a send id kept in `mail_sends` (MAIL-021); people's mailboxes given by administrators (`mail_bindings`) and shared mailboxes as Stalwart's group accounts with each member's reading, sending as and managing kept apart (`mail_shared`, `mail_shared_members`), the shared copy of sent mail filed in the shared mailbox and the real sender in the audit (MAIL-024); Admin › Apps › Mail gives mailboxes and manages shared ones. Migration 200. Checked against the JMAP stand-in of tests/support, not a running Stalwart; the browser test is written and not run here. Its second part: drafts kept in the mailbox's own Drafts at its provider, saved as one types, opened again, sent once and discarded (`mail.draft.*`); each folder's and label's counts (`mail.folder.list`); Gmail's labels (`mail.label.*`, `mail.message.label`); Archive, Delete to the Trash and Move to Inbox (`mail.message.move`); new mail shown in an open Web Mail through the live channel (`mail.mailbox.watch`, `mail.message.arrived`), with `mail.mailbox` registered with the authorization service so that its events reach only those who may read it. Stalwart and Gmail do all of it, Microsoft 365 all but labels, IMAP only new mail, each saying why not. No migration; checked against the stand-ins of tests/support, the browser test written and not run here, Gmail's screens not captured. E3: people connect the mailboxes they already have (MAIL-007, MAIL-025): Gmail through its API and Microsoft 365 through Microsoft Graph, each by OAuth through the organization's own application (`mail.google.*`, `mail.microsoft.*`, the redirect address shown in Admin › Apps › Mail), with PKCE and the grant sealed in the workspace's secrets; any server the organization allows (`mail.imap.servers`) by IMAP and SMTP with a password for applications, sealed, through a small client of the platform's own over node:net and node:tls; a mailbox Microsoft 365 shares with the person, opened through their own; each with its abilities and search conditions, "Delivery information unavailable" in Web Mail, and `reconnect` when the provider stops taking the credential; `mail.account.*` and `mail.admin.account.end`; the callback at `/workspace-api/mail/oauth/callback`. Migration 205. Checked against the stand-in of tests/support/mail-providers.mjs only, not against Google, Microsoft or a mail server of the market; the browser test is written and not run here. E4: each recipient's delivery of mail sent from the organization's mail server (MAIL-030 to MAIL-032), from the JMAP submission's delivery status, recorded at sending, asked again while under way, published as `mail.delivery.changed` and kept as long as `mail.delivery.retentionDays` says (90 days by default; `mail_delivery`, migration 208), shown under a sent message in Web Mail (`mail.delivery.get`) and found by administrators in Admin › Apps › Mail (`mail.admin.delivery.search`, audited); "Delivery information unavailable" with why elsewhere. A message as an `.eml` (`mail.message.original.get`, Download message and Show original), attached whole while writing (Forward as attachment), and an attached `.eml` or Outlook `.msg` opened in place with its inline pictures and files (`mail.attachment.preview`, `mail.attachment.get` with `part`); a `.msg` is passed on as it is and read with `@kenjiuno/msgreader` in a worker thread of its own, with a time, a heap and a size of its own, so that a damaged one is refused with why (MAIL-040). Sheet cards (MAIL-050): Insert a sheet from Drive puts the title and link in the message and nothing else; Web Mail draws the card for each reader through Drive's documents port, with the sheet's current cover or restricted with nothing of it, opening it in a new tab; the composer says who cannot open it or is outside, with Share in Drive (`mail.card.check`). A message's HTML cleaned on the server and drawn in a sandboxed frame without scripts; remote pictures and tracking pixels held back until the reader asks, then fetched by the workspace (`mail.remote.get`), never from this machine or a private network (MAIL-060, MAT-10); each message says what protects it, ordinary mail and never more (MAIL-064). Checked against the JMAP stand-in only, not a running Stalwart, and Stalwart's delivery log is not read (DESIGN.md, "Open"); the browser test is written and not run here. G7: a message carries its own Date as an instant with its sender's offset (`sent`) apart from its arrival (`receivedAt`), and the languages its body declares (`language`), from every provider without rewriting the source; each provider declares what it keeps and where it keeps mail (`regional`: Microsoft 365 gives the sent date in UTC only and no language); Web Mail dates mail on the reader's clock and shows when a message was sent under when it arrived, with the sender's clock where it reads otherwise. Checked against the stand-ins only. |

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
| E2 | Web Mail, sending once, the menu of mailboxes, shared mailboxes on Stalwart (MAT-02, MAT-04 in part) | done |
| E3 | Gmail, Microsoft 365, IMAP with SMTP (MAT-06 to MAT-08) | done |
| E4 | Delivery tracking, messages as attachments, sheet cards, privacy (MAT-03, MAT-04, MAT-09, MAT-10) | done |
| E5 | A company's deployment: PostgreSQL, the container, mail on the internet, operations, backup and restore (MAT-05) | planned |
| E6 | Handing a leaver's mailbox over, bulk management (MAT-20, MAT-21) | planned |
| E7 | End-to-end encrypted and password-protected mail, privacy aliases, encrypted file sharing (MAT-22) | planned |
| E8 | Bringing old mail in, with Vandelay run apart (MAT-11 to MAT-15, [decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md)) | planned |
| G7 | A message's own date and language kept; sent and received told apart; templates per recipient (GAT-12, GAT-27) | in progress: dates, languages and the providers' regional abilities built, checked against the stand-ins of tests/support only (`server/dates.test.ts`, `webmail.test.ts`, `providers.test.ts`, `client/when.test.ts`). Templates per recipient are the notifications module's mail (its G7 step), not built |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No mail server is built here: Stalwart is upstream's release, run apart and reached only over its protocols
- The provider holds the mail; the workspace keeps no copy of a mail store
- Credentials are sealed on the server and never reach the browser or a log
- Mail keeps its own meaning of access, checked on the server for each call
