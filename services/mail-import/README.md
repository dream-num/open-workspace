# Bringing old mail into Stalwart

E8 copies a single source IMAP account to a previously provisioned target account. [Decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md) keeps the migration tools and their private working volume separate from the workspace server.

## The upstream release

[Vandelay 1.0.8](https://github.com/stalwartlabs/vandelay/releases/tag/v1.0.8) reads IMAP into a local SQLite archive and exports the archive over JMAP. Upstream offers a choice of the MIT or Apache-2.0 license in its [package manifest](https://github.com/stalwartlabs/vandelay/blob/v1.0.8/Cargo.toml). The macOS ARM64 release archive is 6,252,312 bytes, SHA-256 `239da7b19d3c1b92c7e8d27556f45870c1c29826015dfcc009e5f1e80c8240a0`. The executable is installed separately. The workspace's npm install does not download it.

On 2026-11-28 a real Stalwart 1.2.0 IMAP account contained one flagged, unread email with an arrival date of 2021-03-08 in two nested folders. The stock import and export created two different JMAP email IDs in the target, each with the right arrival time, flags, and one of the folders. Counts from upstream describe folder appearances. The copy engine now checks source message identity by Gmail’s X-GM-MSGID, IMAP OBJECTID or Stalwart’s OBJECTID+. Only one source identity can be folded into one target email. Independent deliveries with identical original bytes and the same Message-ID remain distinct when first exported. For an ambiguous cross-folder match on a server without stable IDs the engine stops and keeps its checkpoint. It does not select which message to discard.

Use only disposable loopback IMAP/JMAP accounts for the qualification. Credentials are handed to the child through its environment. Never enable verbose request logging or export with `--prune`. The archive contains original mail bytes and belongs on a private working volume.


## Running the qualification

Install the optional local dependency with `pnpm --dir services/mail-import install --ignore-workspace --frozen-lockfile`. On macOS ARM64 with Node 24, set `WORKSPACE_TEST_STALWART_ARCHIVE` and `WORKSPACE_TEST_VANDELAY_ARCHIVE` to the two official archives. Run `node --experimental-strip-types --test services/mail-import/qualification.test.ts`. The test verifies both release digests before execution, uses fresh loopback accounts, and erases the work directory. It uses no existing account or organization.

The test compares the source and target MIME bytes, folder membership, arrival dates, read and flagged states. It terminates the export process after the first actual target email, resumes from the same archive, repeats an unchanged run and copies a later arrival once. It separately checks two independent source IDs carrying identical bytes. The target remains reachable during the copy.

The internal `copyMailbox` entry point expects a server-selected Vandelay executable, a dedicated archive on a private volume, a source account and a target account. Export creates a temporary snapshot beside the read-only checkpoint and removes it in a finally block. Reserve disk space for both. A hard kill of the supervising Node process requires cleanup of its abandoned snapshot before retry or erasure. Neither account secret goes in process arguments. Only numeric object totals from the child are returned.

## Remaining acceptance

The workspace task, administrator permissions and page, sealed job credentials, continuous per-folder progress, retrying failed messages individually, and final erasure are still open. The stock exporter indexes existing target messages by Message-ID, or by a fallback when the ID is missing. It cannot safely establish whether a later different delivery with a reused Message-ID is already present. Reconciliation against actual target email identities is required before enabling migrations on ordinary company mailboxes. A real internet MX switch requires the configured deployment in E5.
