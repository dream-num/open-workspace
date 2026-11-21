# 0027 Mail: Stalwart, Gmail, Microsoft 365 and IMAP with SMTP behind one contract; Stalwart as a named exception to the license rule; one instance per organization

Date: 2026-11-21. Status: accepted, by the owner's answers of that day. Amends item 4 of [0019](0019-licenses.md) for Stalwart, and for mail item 1 of [0006](0006-chat-and-meet-built-here.md) and the phases of COM-02 and COM-05.

## Context

The owner's supplementary requirements on Mail ([requirements-mail.md](../requirements-mail.md)) make self-hosted company mail part of the first phase, on Stalwart's Community edition over JMAP, with a local test mailbox the workspace sets up. Three things stood against or beside it:

- [Decision 0019](0019-licenses.md), item 4, keeps copyleft out of the workspace and lets a copyleft server be only a company's own choice, which the project never makes its default, ships or tests against alone. Stalwart's Community edition is under AGPL-3.0; its other edition is commercial.
- The main requirements put connecting the customer's own mailbox first (COM-02, P1) and self-hosted mail last (COM-05, P2), and decision 0006 left mail as "contracts first, the customer's services first".
- Stalwart keeps tenants apart only in its Enterprise edition, while a deployment of the workspace can hold several organizations.

## Decision

1. **One contract, four providers, together.** Mail is a module with one contract and, in its first phase, four providers: Stalwart over JMAP, Gmail through its API, Microsoft 365 through Microsoft Graph, and any server through IMAP and SMTP. Each declares what it can do, and what one cannot do is shown unavailable (COM-08). Self-hosted mail and a company's existing mailboxes come in the same phase; this overtakes the phases of COM-02 and COM-05 and, for mail, the order of decision 0006.
2. **Stalwart is a named exception to item 4 of decision 0019**, under these conditions:
   - only the official, unmodified Community release, pinned by version and checked by its checksum;
   - run as a program of its own, never linked into or loaded by the workspace's code, and reached only over JMAP, SMTP, IMAP and its management interface;
   - taken from upstream by the deployer's own command (`open-workspace add mail`) or the official container; the workspace's packages, page and images never contain it;
   - its license and notices shown with the workspace's other notices; wherever the project does pass the binary on, in an npm or offline package, the corresponding source offered as section 6 of the AGPL allows;
   - the Mail contract's tests run against it and against an IMAP and SMTP server, so that the workspace never depends on Stalwart alone.

   The rest of decision 0019 stands. AGPL obligations fall mainly on changing and passing on the program; the owner may have this reading confirmed by counsel.
3. **One Stalwart instance per organization.** As with Chat's homeserver, an installation for one company runs one; a deployment of several organizations runs one per organization. Stalwart's Enterprise multi-tenancy is not required.
4. **Mail stays with its provider.** The workspace keeps bindings with sealed credentials, the state of sends, delivery metadata and audit events, never a copy of the mail store. Office files are shared as cards and stay in the workspace.

## Consequences

- The roadmap gets Mail packages E1 to E7; the line for mail under Phase P1 and "self-hosted mail" under Phase P2 move there.
- [licenses.md](../licenses.md) lists Stalwart with this exception.
- `services/` gets no mail server of its own: the command fetches upstream's release, and a production instance is upstream's container or the company's own.
- Gmail and Microsoft 365 need an application each organization registers with them; the Admin page guides it.
- A second organization on the same deployment means a second instance to run and back up.
