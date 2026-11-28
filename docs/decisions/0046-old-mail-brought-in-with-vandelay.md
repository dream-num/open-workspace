# 0046 Old mail is brought in with Vandelay, run apart beside Stalwart, behind a task of the mail module that owns its access, progress and checks

Date: 2026-11-22. Status: accepted, by the owner's supplement on Mail of that day; it holds once E8's first step has proved Vandelay's behavior on its pinned release.

## Context

A company that moves to the workspace's mail wants its old mail in its new mailboxes, under its own domain ([requirements-mail.md](../requirements-mail.md), section 9.1). The owner proposed Stalwart's own migration tool, Vandelay, for reading IMAP and writing over JMAP, with the workspace owning access, the task's state, recovery and acceptance.

Vandelay is Stalwart Labs' account migration tool, in its own 1.x release series (1.0.8 on 2026-08-15). It copies one account at a time in two steps that meet in a local SQLite file, the archive: an import reads a source (IMAP, JMAP, Maildir, Google Takeout, Exchange through EWS or Graph, and the calendar and contact protocols) into the archive, and an export writes the archive to a JMAP server. Bodies are stored once by a hash of their content. A repeated import reads only what changed by each folder's IMAP UID and reads a folder again when its `UIDVALIDITY` changes; a repeated export creates only what matches nothing in the target, changes nothing existing and deletes nothing by default. Special-use folders get their JMAP roles; flags become JMAP keywords. Its documentation does not say whether it opens the source read-only, keeps the date of arrival, makes one message of a message that a source shows in several folders, or reports progress in a form a program reads; nor its license on that page.

The alternatives:

| Way | For | Against |
| --- | --- | --- |
| Vandelay | Made for Stalwart, tested against it; resumable and incremental by design; reads IMAP, Takeout and Exchange; dedupes bodies | A Rust tool of its own release series; an archive on disk with a full copy of the mail; progress and some behavior unverified; license to check |
| imapsync | Widely used IMAP to IMAP copy | Writes over IMAP, not JMAP, so one message in several folders is copied several times; Perl, a runtime of its own |
| The workspace's own importer: ImapFlow (MIT) reading IMAP, JMAP `Email/import` writing to Stalwart | Every behavior in the workspace's hands: read-only `EXAMINE`, `BODY.PEEK`, `INTERNALDATE` as `receivedAt`, several `mailboxIds`, progress per message, no archive on disk | Work to write and keep: Gmail's quirks, `UIDVALIDITY`, throttling, large messages |

## Decision

1. **Vandelay first, verified.** E8's first step pins a Vandelay release and proves, against a test IMAP server, the open questions of MAIL-102 to MAIL-104: read-only access and no marks set, the date of arrival kept, one message for several folders, progress a program can read, and its behavior when stopped and run again; and checks its license against [decision 0019](0019-licenses.md). What it fails, the workspace's own importer does, for that part alone, behind the same task.
2. **Run apart, like Stalwart.** Vandelay runs beside the organization's Stalwart instance, in a small optional service under `services/mail-import` reached by URL ([decision 0016](0016-heavy-work-optional-and-queued.md)): it starts a run with the credential it is handed for that run, reports its state, and keeps the archive on its own volume. It is never part of the workspace's package, as Stalwart is not ([decision 0027](0027-mail-providers-and-stalwart.md)).
3. **The mail module owns the import.** Admin's page, the capabilities `mail.import.*` and their events, the credential sealed and erased at the end, the task on W14 that drives the runs, the counts per folder read from the source (`STATUS`) and the target (`Email/query`), the person told, the audit without content, the hold on what may be retried, and the end that erases the archive.
4. **Calendars and contacts are not brought in through Stalwart.** They live in the workspace's own database (decision 0029, the contacts module) and get their own imports.

## Qualification on 2026-11-28

The official 1.0.8 macOS ARM64 binary, under MIT or Apache-2.0, passed the read-only source, MIME integrity, arrival date, mark retention and incremental copy checks against an actual Stalwart 1.2.0 IMAP source and JMAP target. A single source email in two folders produced two target email IDs with stock export. The [optional copy engine and repeatable qualification](../../services/mail-import/README.md) use each source's stable IMAP identity to assemble its target folders. A real kill after the first target commit resumed without a duplicate. The workspace worker reports a source and target count for each folder and verifies a candidate against original MIME bytes, arrival time, its exact folders and marks, and previously claimed target identities before it adopts an earlier delivery.

## Consequences

- The roadmap gets package E8, after E2 for the target mailboxes and Web Mail; its switch-over scenario runs on E5's deployment with mail on the internet.
- `services/mail-import` is a new optional service with its container; the installation guide says where its volume goes and that it is left out of the workspace's backups.
- If Vandelay's license is not one decision 0019 allows to run beside the workspace, the workspace's own importer is built instead, and this decision is amended.
