# 0046 Old mail is brought in beside the native mail server, behind a task of the mail module that owns its access, progress and checks

Date: 2026-11-22 (updated for [0105](0105-native-rust-mail-engine.md)). Status: accepted, by the owner's supplement on Mail of that day.

## Context

A company that moves to the workspace's mail wants its old mail in its new mailboxes, under its own domain ([requirements-mail.md](../requirements-mail.md), section 9.1). The workspace needs a resumable, incremental mail import service that reads source mailboxes (IMAP, Maildir, Google Takeout, Exchange) and writes into the workspace's native mail server (`open-workspace-mail`, [decision 0105](0105-native-rust-mail-engine.md)), with the workspace owning access, the task's state, recovery and acceptance.

The optional `services/mail-import` runner supports copying one account at a time with resumable checkpoints and verified deduplication (originally evaluated with the MIT/Apache-2.0 Vandelay 1.x archive tool and paired with the workspace's own verified IMAP copy engine). Bodies are stored once by a hash of their content. A repeated import reads only what changed by each folder's IMAP UID and reads a folder again when its `UIDVALIDITY` changes; a repeated export creates only what matches nothing in the target, changes nothing existing and deletes nothing by default. Special-use folders get their canonical roles and flags are preserved.

The alternatives:

| Way | For | Against |
| --- | --- | --- |
| Vandelay archive runner + verified copy engine | Resumable and incremental by design; reads IMAP, Takeout and Exchange; dedupes bodies | Separate tool binary and local staging archive on disk |
| imapsync | Widely used IMAP to IMAP copy | Writes over IMAP so one message in several folders can be duplicated; Perl runtime of its own |
| The workspace's own importer: ImapFlow (MIT) reading IMAP and writing directly into `open-workspace-mail` | Every behavior in the workspace's hands: read-only `EXAMINE`, `BODY.PEEK`, `INTERNALDATE` as `receivedAt`, multi-folder assignment, progress per message, no archive on disk | Work to write and maintain: Gmail's quirks, `UIDVALIDITY`, throttling, large messages |

## Decision

1. **Verified import runner.** E8's first step qualifies the import runner against a test IMAP server for MAIL-102 to MAIL-104: read-only access and no marks set, the date of arrival kept, one message for several folders, progress a program can read, and resumability when stopped and run again; and verifies its license against [decision 0019](0019-licenses.md). Where an external archive tool falls short (such as multi-folder deduplication), the workspace's own verified copy engine handles it behind the same task.
2. **Run apart, beside `open-workspace-mail`.** Mail import runs beside the native mail service (`open-workspace-mail`), in a small optional service under `services/mail-import` reached by URL ([decision 0016](0016-heavy-work-optional-and-queued.md)): it starts a run with the credential it is handed for that run, reports its state, and keeps any staging archive on its own volume. It stays separate from the main workspace server, just like the optional native mail service ([decision 0105](0105-native-rust-mail-engine.md)).
3. **The mail module owns the import.** Admin's page, the capabilities `mail.import.*` and their events, the credential sealed and erased at the end, the task on W14 that drives the runs, the counts per folder read from the source (`STATUS`) and the target native mail store, the person told, the audit without content, the hold on what may be retried, and the end that erases the archive.
4. **Calendars and contacts are not brought in through the mail server.** They live in the workspace's own database (decision 0029, the contacts module) and get their own imports.

## Qualification on 2026-11-28

The verified import pipeline (including the MIT/Apache-2.0 Vandelay 1.0.8 binary and the workspace's own copy engine) passed the read-only source, MIME integrity, arrival date, mark retention and incremental copy checks against an actual IMAP source and target. A single source email in two folders produced two target email IDs with stock archive export, so the [optional copy engine and repeatable qualification](../../services/mail-import/README.md) use each source's stable IMAP identity to assemble its target folders into one native message. A real kill after the first target commit resumed without a duplicate. The workspace worker reports a source and target count for each folder and verifies a candidate against original MIME bytes, arrival time, its exact folders and marks, and previously claimed target identities before it adopts an earlier delivery.

## Consequences

- The roadmap gets package E8, after E2 for the target mailboxes and Web Mail; its switch-over scenario runs on E5's deployment with mail on the internet.
- `services/mail-import` is a new optional service with its container; the installation guide says where its volume goes and that it is left out of the workspace's backups.
- Target mailboxes live in the native Apache-2.0 Rust mail engine (`open-workspace-mail`, [decision 0105](0105-native-rust-mail-engine.md)).
