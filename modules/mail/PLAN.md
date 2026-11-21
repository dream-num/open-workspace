# Mail: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md) and the [requirements](../../docs/requirements-mail.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## E1: The contract, Stalwart and the local test

Needs: W4, W5, W6, W14; N0 for `open-workspace add`.

1. The contract: `MailProvider` with its declared abilities, bindings, sends, delivery records; the capability and event definitions
2. The Stalwart provider over JMAP; accounts and domains through its management interface; one instance per organization
3. Settings and secrets: whether self-hosted mail is available, its mode, the JMAP address and credentials (MAIL-003)
4. `open-workspace add mail --test`: a pinned upstream release checked by its checksum, SQLite, Alice and Bob, the machine only, the demonstration domain only, a retry that keeps what is there; macOS ARM64 first
5. Admin › Apps › Mail: not configured, start the test, connect an instance, its state and domains, test the connection
6. How a workspace account signs in to Stalwart (the design's open question), settled and written down

Proves: MAT-01.

## E2: Web Mail and shared mailboxes

Needs: E1.

1. Capture and measure Gmail's screens that [docs/ui/mail.md](../../docs/ui/mail.md) left out, as [docs/ui/references.md](../../docs/ui/references.md) says
2. The inbox, reading, writing, replying, forwarding, attachments, sent mail, search
3. Sending once: an id per send, its outcome checked after a timeout, no second delivery
4. The menu of mailboxes from the avatar; each mailbox's data apart; late responses kept to their mailbox; a draft's sending address
5. Shared mailboxes on Stalwart: create, members with reading, sending as and managing, sent mail kept in the shared mailbox, the real sender in the audit, removal

Proves: MAT-02; MAT-04's switching.

## E3: Gmail, Microsoft 365, IMAP with SMTP

Needs: E2.

1. The organization's applications with Google and Microsoft, set up from Admin with sealed secrets
2. Binding a mailbox by OAuth; Gmail's delegated and Microsoft 365's shared mailboxes in the menu with the provider's rights
3. IMAP with SMTP: servers the organization allows, OAuth or a password for applications, the reconnect state
4. Contract tests run against Stalwart and an IMAP with SMTP server alike

Proves: MAT-06, MAT-07, MAT-08.

## E4: Delivery, original messages, sheet cards, privacy

Needs: E2.

1. Delivery records from JMAP submission status and Stalwart's delivery log, per recipient, kept as long as the administrators set; "unavailable" where there is no source; the Admin search
2. `.eml` download and attaching a message; previewing `.eml`; passing `.msg` on
3. Sheet cards: the title and link in the message; in Web Mail the latest thumbnail drawn for each reader, restricted for one without access, opening the sheet in a new tab; who cannot open it, and sharing through Drive
4. Cleaning HTML, remote content blocked and fetched through the workspace on request, the audit without content, what protects a message said plainly

Proves: MAT-03, MAT-04, MAT-09, MAT-10.

## E5: A company's deployment

Needs: E1 to E4.

1. Stalwart on PostgreSQL beside the workspace's own database; the official container
2. Mail on the internet: the DNS records checked from Admin, port 25 or a relay, management networks, no open relay
3. Watching health, the queue, delays, bounces and storage errors; backing up and restoring both sides together on a separate instance

Proves: MAT-05.

## E6 and E7: later

E6 hands a leaver's mailbox over and manages members in bulk (MAT-20, MAT-21). E7 brings end-to-end encrypted mail, password-protected mail, privacy aliases and encrypted file sharing (MAT-22), once its standard is chosen.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
