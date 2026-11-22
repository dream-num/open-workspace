# 0048 A standard IMAP mailbox is brought in by the workspace's own importer; Vandelay stays for other sources

Date: 2026-11-22. Status: accepted, amending [0046](0046-old-mail-brought-in-with-vandelay.md) as its first item foresaw.

## Context

Decision 0046 chose Vandelay to bring old mail in, once E8's first step had proved its behavior on a pinned release, and the workspace's own importer for what it failed. Vandelay 1.1.0 (tag `v1.1.0`, commit `08ccf5dd`) is under Apache-2.0 OR MIT, which [decision 0019](0019-licenses.md) allows. The machine E8 was built on reaches GitHub's repositories but not their release files, so the checks of the requirements' section 13 were made on the release's source, and are written as tests that run on a binary when one is given (`services/mail-import/checks.test.ts`):

- It opens each source folder with `SELECT`, not `EXAMINE`: the source is not opened read-only (MAIL-102), though it fetches with `BODY.PEEK[]` and sets no `\Seen`.
- Its progress is written for a terminal; there is no form a program reads per folder and per message (MAIL-103).
- It keeps the date of arrival (`INTERNALDATE` as `receivedAt`), makes one message of one shown in several folders, and runs again copying only what changed.

Both failures are in reading the source, which is Vandelay's import half, and its export half reads only the archive the import writes, so the two cannot be split at the archive.

## Decision

1. **The workspace's own importer brings a standard IMAP mailbox in.** It opens the source with `EXAMINE`, fetches with `BODY.PEEK[]`, writes each message whole with JMAP's `Email/import` with its `INTERNALDATE` and marks, adds a message it has seen in another folder to that folder instead of copying it again, remembers what it copied by folder, `UIDVALIDITY` and UID and what the target holds by Message-ID, and reports each folder's counts and each failure without content. It keeps no working copy: messages pass one at a time.
2. **Vandelay stays, run apart, for the sources the importer does not read**: Google Takeout, Exchange through EWS or Graph, Maildir. `services/mail-import` holds it, built from its pinned tag, behind a runner that starts a run with the credentials it is handed and erases the archive at the end. A package that takes on those sources runs its checks on the binary first.

## Consequences

- `modules/mail/server/importer.ts` is the import's engine; `ImportView.engine` says which engine ran an import.
- The archive on disk that 0046 accepted does not exist for IMAP imports; MAIL-106's working copy is Vandelay's alone.
- When a Vandelay release opens IMAP sources read-only and reports progress for programs, the two engines can be compared again.
