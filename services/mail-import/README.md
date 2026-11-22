# Mail import service

An optional service, run apart from the workspace like Stalwart itself, that brings old mail into an organization's
Stalwart mailboxes with [Vandelay](https://github.com/stalwartlabs/vandelay), Stalwart Labs' account migration tool
([decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md), [decision 0048](../../docs/decisions/0048-old-mail-by-the-workspace-importer.md)).
It is never part of the workspace's package or images.

| | |
| --- | --- |
| Work package | E8, in the [roadmap](../../docs/roadmap.md#mail) |
| Requirements | MAIL-100 to MAIL-107, MAT-11 to MAT-15 ([requirements](../../docs/requirements-mail.md#91-bringing-old-mail-in)) |
| Today | A standard IMAP mailbox is brought in by the workspace's own importer (`modules/mail/server/importer.ts`), because Vandelay 1.1.0 fails two of the checks below. This service holds Vandelay for the sources the workspace's importer does not read (Google Takeout, Exchange through EWS or Graph, Maildir), behind the same task, when a package takes them on. |

## Vandelay, pinned and checked

The pinned release is **1.1.0** (tag `v1.1.0`, commit `08ccf5ddfe9bcdd973df6cab8f89374e454af091`, 2026-11-16), under
Apache-2.0 OR MIT, which [decision 0019](../../docs/decisions/0019-licenses.md) allows to run beside the workspace.
The machine E8 was built on could not fetch GitHub's release files, so the checks of the requirements' section 13 were
made on the release's source, and `checks.test.ts` runs them on a binary when one is given
(`VANDELAY_BINARY=/path/to/vandelay node --experimental-strip-types --test services/mail-import/checks.test.ts`):

| Check (MAIL-101 to MAIL-104) | Vandelay 1.1.0 | Where it shows |
| --- | --- | --- |
| The source opened read-only | **Fails**: it opens each folder with `SELECT`, not `EXAMINE` | `src/import/imap/pool.rs`, `src/import/imap/control.rs` |
| Fetched without setting a mark | Holds: `BODY.PEEK[]` | `FETCH_ITEMS` in `src/import/imap/pool.rs` |
| The date of arrival kept | Holds: `INTERNALDATE` becomes `receivedAt` | `src/import/imap/internaldate.rs`, `src/export/email.rs` |
| One message in several folders is one message | Holds: one archived email with several mailboxes, imported with several `mailboxIds` | `mailbox_ids` in `src/export/email.rs` |
| Progress per folder and message, read by a program | **Fails**: progress is written for a person's terminal; there is no machine-readable form | `src/logging.rs`, `src/console` |
| Stopped and run again | Holds: imports only what changed per folder by UID, exports only what the target lacks | its README |

What fails is done by the workspace's own importer, which does the whole of a standard IMAP mailbox, since the two
failing checks are about reading the source, which is Vandelay's import half, and its export half reads only the
archive its import writes.

## Running it

`Dockerfile` builds the pinned release from its tagged source and runs `runner.ts`, a small HTTP service: `POST /runs`
starts an import into its archive and an export to the target with the credentials it is handed for that run alone,
`GET /runs/<id>` says how it stands, and `DELETE /runs/<id>` stops it and erases its archive. The archive, a full copy
of the mail, lives on the service's own volume, never in the workspace's backups, and is erased when the run ends.

## Rules here

- Vandelay is upstream's unmodified release, pinned by its tag and commit; a new version is a change here, checked again
- A credential reaches a run only for that run, and is never written to disk or a log
- The archive is erased when a run ends or is stopped
