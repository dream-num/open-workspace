# Bringing old mail into Stalwart

E8 copies a single source IMAP account to a previously provisioned target account. [Decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md) keeps the migration tools and their private working volume separate from the workspace server.

## The upstream release

[Vandelay 1.0.8](https://github.com/stalwartlabs/vandelay/releases/tag/v1.0.8) reads IMAP into a local SQLite archive and exports the archive over JMAP. Upstream offers a choice of the MIT or Apache-2.0 license in its [package manifest](https://github.com/stalwartlabs/vandelay/blob/v1.0.8/Cargo.toml). The macOS ARM64 release archive is 6,252,312 bytes, SHA-256 `239da7b19d3c1b92c7e8d27556f45870c1c29826015dfcc009e5f1e80c8240a0`. The executable is installed separately. The workspace's npm install does not download it.

On 2026-11-28 a real Stalwart 1.2.0 IMAP account contained one flagged, unread email with an arrival date of 2021-03-08 in two nested folders. The stock import and export created two different JMAP email IDs in the target, each with the right arrival time, flags, and one of the folders. Counts from upstream describe folder appearances. The workspace must reconcile the original identities before announcing a successful migration.

Use only disposable loopback IMAP/JMAP accounts for the qualification. Credentials are handed to the child through its environment. Never enable verbose request logging or export with `--prune`. The archive contains original mail bytes and belongs on a private working volume.
