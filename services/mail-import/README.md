# Bringing old mail into Stalwart

E8 copies a single source IMAP account to a previously provisioned target account. [Decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md) keeps the migration tools and their private working volume separate from the workspace server.

## The upstream release

[Vandelay 1.0.8](https://github.com/stalwartlabs/vandelay/releases/tag/v1.0.8) reads IMAP into a local SQLite archive and exports the archive over JMAP. Upstream offers a choice of the MIT or Apache-2.0 license in its [package manifest](https://github.com/stalwartlabs/vandelay/blob/v1.0.8/Cargo.toml). The macOS ARM64 release archive is 6,252,312 bytes, SHA-256 `239da7b19d3c1b92c7e8d27556f45870c1c29826015dfcc009e5f1e80c8240a0`. The executable is installed separately. The workspace's npm install does not download it.

On 2026-11-28 a real Stalwart 1.2.0 IMAP account contained one flagged, unread email with an arrival date of 2021-03-08 in two nested folders. The stock import and export created two different JMAP email IDs in the target, each with the right arrival time, flags, and one of the folders. Counts from upstream describe folder appearances. The copy engine now checks source message identity by Gmail’s X-GM-MSGID, IMAP OBJECTID or Stalwart’s OBJECTID+. Only one source identity can be folded into one target email. Independent deliveries with identical original bytes and the same Message-ID remain distinct when first exported. For an ambiguous cross-folder match on a server without stable IDs the engine stops and keeps its checkpoint. It does not select which message to discard.

Use only disposable loopback IMAP/JMAP accounts for the qualification. Credentials are handed to the child through its environment. Never enable verbose request logging or export with `--prune`. The archive contains original mail bytes and belongs on a private working volume.


## Running the qualification

Install the optional local dependency with `pnpm --dir services/mail-import install --ignore-workspace --frozen-lockfile`. On Linux x86-64 or macOS ARM64 with Node 24 and OpenSSL, set `WORKSPACE_TEST_STALWART_ARCHIVE` and `WORKSPACE_TEST_VANDELAY_ARCHIVE` to the two official archives for that machine. Linux uses the x86_64-unknown-linux-gnu releases. Run `node --experimental-strip-types --test services/mail-import/qualification.test.ts`. The test verifies both release digests before execution, uses fresh loopback accounts, and erases the work directory. It uses no existing account or organization.

The test compares the source and target MIME bytes, folder membership, arrival dates, read and flagged states. It terminates the export process after the first actual target email, resumes from the same archive, repeats an unchanged run and copies a later arrival once. It separately checks two independent source IDs carrying identical bytes. The target remains reachable during the copy.

The internal `copyMailbox` entry point expects a server-selected Vandelay executable, a dedicated archive on a private volume, a source account and a target account. Export creates a temporary snapshot beside the read-only checkpoint and removes it in a finally block. Reserve disk space for both. A hard kill of the supervising Node process requires cleanup of its abandoned snapshot before retry or erasure. Neither account secret goes in process arguments. Only numeric object totals from the child are returned.

## Connect the private worker

Build the optional Linux image from the repository root with `docker build -f services/mail-import/Dockerfile -t open-workspace-mail-import .`. It bundles the checksum-pinned Vandelay release for x86-64 or ARM64. The workspace server itself gains no native mail binary.

Give the worker a private volume at `/var/lib/open-workspace-mail-import` and set `WORKSPACE_MAIL_IMPORT_SECRET` through the deployment's secret store. Configure the workspace's deployment settings `mail.import.url` and `mail.import.secret` with the worker's address and the same secret. Only the workspace server should reach this endpoint. Use HTTPS outside loopback. The worker needs outbound access to the selected IMAP source and the organization's Stalwart server.

The worker reads the source using the existing personal connection's sealed application password. The native IMAP archive, per-message delivery receipts and temporary export snapshots stay on its private volume. On each verified copy the worker uses Vandelay for reading mail and preparing target folders, and JMAP for email reconciliation. It matches bytes, arrival time, folders and the number of actual deliveries. Independent messages that reuse a Message-ID are retained. A folder's UID validity changing stops reconciliation because its old positions no longer identify the same messages.

The workspace task refreshes a running copy's lease. A stopped worker resumes its original archive. An explicit end drains the child and erases the directory. Unattended complete copies expire after 60 days, and stopped or failed copies after 90 days. The deployment can set `WORKSPACE_MAIL_IMPORT_RETENTION_DAYS` on the worker to use a single shorter or longer period. These defaults follow [Exchange Online migration batch retention](https://learn.microsoft.com/en-us/exchange/mailbox-migration/manage-migration-batches).

## Public acceptance

`mail.import.create` tests a selected personal IMAP connection and an existing Stalwart target. `mail.import.list` and `mail.import.get` return the addresses, state, pending action, task ID and folder counts. `mail.import.run`, `mail.import.retry`, `mail.import.stop` and `mail.import.end` require the current revision. Only the organization's administrators may use them. The standard administration setting must also allow MCP before programs can use them there.

The native qualification also verifies MAT-15. The same member searches the imported personal mailbox and a different native shared group by sender, date range and attachment together. Each mailbox returns just its own matching message. Removal from the shared group takes away those results while the personal match stays accessible. Set `WORKSPACE_TEST_MAIL_IMPORT_WEB_ROOT` to a production web build to exercise both searches, mailbox switching and revoked access in Chrome.

The native qualification uses a temporary workspace to call HTTP and MCP, tests the same task on SQLite and PostgreSQL, reads the delivered bytes at the target, repeats with zero copies, and erases the working directory. Set `WORKSPACE_TEST_DATABASE_URL` to an expendable PostgreSQL host to run its adapter case. The target-quota case refuses one Email/import between real reads and uploads. Retrying its failed position leaves mail received in the meantime for the next full run.

The two-member qualification uses four native accounts. Its sources use the same Message-ID and folder name for different MIME bytes. The administrator runs and ends the two mappings independently. Each member sees their own two messages, including a late arrival. A repeat of the second copy adds zero messages after the first enrollment ends. The native mail server independently verifies bytes, marks, folders and timestamps using each mailbox's own login.

### Independent IMAP source

The two-member scenario also runs with Dovecot as the old server. On 2026-11-29 it read four separate Dovecot 2.3.19.1 Maildir accounts on a Debian 12 machine and delivered to four Stalwart 1.2.0 accounts. SQLite and PostgreSQL each ran the same public administrator HTTP enrollment, private sign-in, MCP copy and scoped search. Readback on both servers verified the original MIME bytes and attachments, nested folder, 2021 arrival times, answered and read marks on the first mail, and starred and unread marks on the later arrival. An unchanged pass reported zero copies.

To repeat this case, provision four empty, disposable Dovecot accounts named `{engine}-old-{member}@legacy.example.test`, with engines `sqlite` and `postgres` and members `ada` and `grace`. Use a slash-delimited inbox namespace. Bind the IMAP listener to loopback, or forward the remote loopback port over SSH. Alongside the two pinned archive paths and `WORKSPACE_TEST_DATABASE_URL`, set `WORKSPACE_TEST_DOVECOT_FIXTURE` to a private JSON file readable only by its owner. Its `port` is the local forwarded port, and its `passwords` object maps the four full addresses to their own disposable IMAP passwords. Use the qualification command above. The fixture verifies the server's IMAP ID and empty inbox before creating its nested folders. Destroy the four fixture accounts and private file afterward. The default qualification continues to use fresh Stalwart accounts for both ends.

For MAIL-095, also set `WORKSPACE_TEST_MAIL_IMPORT_RATE=1`. Seed time is excluded. The timer begins at the administrator’s MCP command and ends when HTTP reports completion of 256 new messages. A second 256-message burst is stopped through HTTP only after the target begins receiving it. Resumption checks the hashes, folders, flags and dates of all 514 messages, including the two earlier deliveries. On the separate Debian 12 Dovecot ARM64 source and local macOS ARM64 Stalwart target, SQLite copied 82.4 messages/s and stopped in 816 ms. PostgreSQL copied 137.4 messages/s and stopped in 1,088 ms. Those measurements use the small multipart fixture messages above.

### Restart the worker during a live copy

Set `WORKSPACE_TEST_MAIL_IMPORT_RESTART=1` with the two native archives and PostgreSQL URL. MAT-12 starts the ordinary private import worker as a separate process, adds 64 messages to a member's source, and kills the process after JMAP confirms a partial delivery. On restart the worker discards the abandoned export snapshot and keeps its IMAP checkpoint and delivery receipts. The public job completes, with a new run requested through HTTP if it reported an interruption. Folder totals, each recipient message’s original hash, date, flags and folder, and an unchanged repeat are checked after recovery. On macOS ARM64 the process was killed after 4 of 64 new messages on SQLite and 2 on PostgreSQL. Both destinations contained exactly 66 messages, including the two delivered earlier.

### Search after importing into a large mailbox

Set `WORKSPACE_TEST_MAIL_SEARCH_SCALE=1` with the native archives and the test PostgreSQL URL to run MAIL-096. The qualifier creates 100,000 distinct messages through Stalwart JMAP in a private folder in the recipient's mailbox. It waits for all 100,000 bodies to appear in the upstream full-text index, then copies additional dated messages through the ordinary workspace import. The recipient searches across their whole mailbox by sender, date range and attachment over HTTP and MCP. A separate body search returns the first result and the exact total of 100,000. The shared mailbox holds a similar message and its access is revoked later in the same case.

Native Stalwart 1.2.0 on macOS ARM64 produced these end-to-end times on a running, indexed mailbox. Time to find the imported message starts at the public copy request.

| Workspace database | Filtered HTTP search | Filtered MCP search | HTTP body search, first page and total | Imported message found |
| --- | ---: | ---: | ---: | ---: |
| SQLite | 6 ms | 7 ms | 5 ms | 1,090 ms |
| PostgreSQL | 6 ms | 8 ms | 5 ms | 1,113 ms |

## Remaining acceptance

Administrators can use an existing personal connection or an import-only sign-in. With personal imports enabled, members can enter their own source in Web Mail settings. The [cutover guide](../../docs/guides/mail-cutover.md) and Admin’s “Switch incoming mail to this server” steps describe a public MX change. Independent inbound and outbound delivery require a deployment-owned domain and internet mail service under E5.

## Import-only credentials

In **Admin › Apps › Mail › Bring mail in**, choose **Use a sign-in for this import only**. Select the member, old address, IMAP host, transport and the destination. The current IMAP provider policy, residency and host allowlist apply. The deployment operator must place the private worker in the organization's approved storage location.

For a company Gmail or Microsoft 365 mailbox, select the service under **Source mail service**. Both presets use port 993 with TLS. The organization must allow IMAP and the selected host. The administrator registers the redirect URI shown in Admin › Apps › Mail, configures that tenant's client ID and secret in OWS, and enables its IMAP permission. Then the person chooses **Authorize this import with Gmail** or **Authorize this import with Microsoft 365**. They consent at the provider, return to the prepared import, and choose **Start import**. For Gmail, use `imap.gmail.com` with `https://mail.google.com/`. For Microsoft 365, use `outlook.office365.com` with `https://outlook.office.com/IMAP.AccessAsUser.All` and enable IMAP on the mailbox. Gmail API read-only and Microsoft Graph Mail.Read grants address different APIs. The worker seals the offline grant with the source and destroys it on erasure or expiry. During long copies OWS renews the delegated access and reopens the native checkpoint with the new token. If the tenant revokes consent, the same import offers authorization again. A manually supplied access token can still be replaced on the private form. [Google's IMAP authorization](https://developers.google.com/workspace/gmail/imap/xoauth2-protocol) · [Microsoft's IMAP authorization](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth)

The native qualification uses a freshly issued local access token to copy mail over IMAP into Stalwart. Browser checks use a local Google and Microsoft authorization stand-in, PKCE callbacks, protocol sign-in and both public database engines. The worker test advances the clock beyond one hour and checks a concurrent renewal, interrupted copy, resumed credential, revocation and erasure. Verify consent, mailbox policy and an actual transfer in each deployment's own provider tenant.

**Continue to private sign-in** reserves the import. The signed-in administrator then supplies the application password or OAuth access token on the dedicated form. Where the old server supports a master login, enter its provider-specific user name and password for the source mailbox. The form tests that actual IMAP login and the Stalwart destination. An agent can prepare the metadata and run or end a confirmed import; the private credential field is only available to a person in their session.

The worker uses its private 0600 key and AES-256-GCM to seal the credential in the import directory. The workspace database stores the allowed host, port, transport, archive id and a random identifier for the selected sign-in. Replacing a sign-in stages a separate encrypted file. Starting an import and replacing its sign-in both check the same workspace revision, so the accepted run keeps the selected credential. Starting the native process passes the password in `VANDELAY_PASSWORD` or the OAuth access token in `VANDELAY_TOKEN`. Ending or expiring the import deletes the directory, including a staged file left by a process interruption before enrollment committed. A token that expires can be replaced in the same import; do not revoke a personal connection to end a separate one-off job.


## A member brings old mail into their own mailbox

An administrator can enable **Members can import their own mail** in the organization's Mail settings and allow the source IMAP host. In Web Mail, select the personal Stalwart destination, then **Mail settings › Import old mail**. Enter the old address and its server, continue to the private sign-in, test the two mailboxes, then select **Start import**. A checked old credential that stops working can be replaced from the same enrollment.

The member sees the working copy’s progress for that mailbox and can erase it with **End import**. An administrator turning personal import off prevents new copies. The member can still end existing imports. The workspace stores the selected private credential version. Only the optional worker holds the encrypted credential itself.
