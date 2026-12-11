# Mail: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md) and the [requirements](../../docs/requirements-mail.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## E1: The contract, Stalwart and the local test

Needs: W4, W5, W6, W14; N0 for `openworkspace add`.

1. The contract: `MailProvider` with its declared abilities, bindings, sends, delivery records; the capability and event definitions
2. The Stalwart provider over JMAP; accounts and domains through its management interface; one instance per organization
3. Settings and secrets: whether self-hosted mail is available, its mode, the JMAP address and credentials (MAIL-003)
4. `openworkspace add mail --test`: a pinned upstream release checked by its checksum, SQLite, Alice and Bob, the machine only, the demonstration domain only, a retry that keeps what is there; macOS ARM64 first
5. Admin › Apps › Mail: not configured, start the test, connect an instance, its state and domains, test the connection
6. How a workspace account signs in to Stalwart (the design's open question), settled and written down

The pinned Stalwart 1.2.0 release passed the macOS ARM64 installation, internal delivery, external refusal and restart cases in [the installer acceptance](../../apps/server/mail.test.ts). Set `WORKSPACE_TEST_STALWART=1` to repeat them. A local copy of the official archive can be supplied with `WORKSPACE_TEST_STALWART_ARCHIVE` and is verified against the same pinned SHA-256. The JMAP creation response contains a submission ID even for a refused recipient. The provider reads the per-recipient SMTP replies from that ID in the same JMAP request.

Proves: MAT-01's local installation and mail exchange.

## E2: Web Mail and shared mailboxes

Needs: E1.

1. Capture and measure Gmail's screens that [docs/ui/mail.md](../../docs/ui/mail.md) left out, as [docs/ui/references.md](../../docs/ui/references.md) says
2. The inbox, reading, writing, replying, forwarding, attachments, sent mail
3. Search through `Email/query`: sender, recipient, subject, body, dates and attachments together, within a folder or the mailbox, by the mailbox in use and its rights; other providers' conditions, the rest disabled with the reason (MAIL-027)
4. Sending once: an id per send, its outcome checked after a timeout, no second delivery
5. The menu of mailboxes from the avatar; each mailbox's data apart; late responses kept to their mailbox; a draft's sending address
6. Shared mailboxes on Stalwart: create, members with reading, sending as and managing, sent mail kept in the shared mailbox, the real sender in the audit, removal

Proves: MAT-02; MAT-04's switching. The [shared mailbox scenario](../../apps/api/src/testing-mail-shared.ts) runs over HTTP and MCP against both the stand-in and the pinned native Stalwart on SQLite and PostgreSQL. It verifies delivery, the shared Sent copy, attribution, send-once and revocation.

As built: steps 2 to 6, with the search of step 3 for Stalwart (other providers declare what they cannot answer, E3). Step 1 was not done: Gmail's screens could not be captured where E2 was built, so Web Mail follows the measures already in docs/ui/mail.md, and the comparison side by side is left to review. Drafts are kept in the page per mailbox, not in the provider's Drafts (DESIGN.md, "Open").

Then, what the first part left: drafts kept in the provider's Drafts (`mail.draft.*`), each folder's and label's counts, Gmail's labels, Archive, Delete to the Trash and Move to Inbox, and new mail shown in an open Web Mail through the live channel (`mail.mailbox.watch`, `mail.message.arrived`), on Stalwart and Gmail, with Microsoft 365 and IMAP short of Gmail labels (DESIGN.md, "E2's second part as built"). The [production browser scenario](../../tests/mail-folders.spec.ts) checks live delivery, labels, archived and deleted conversations, restoring from Trash and reopening a saved draft against the JMAP stand-in. It withholds the live notification for Delete and follows a direct link from a refused mailbox to a readable conversation. SQLite and PostgreSQL also run the [native Stalwart check](../../apps/api/src/testing-mail-shared.ts) that a labelled message keeps its identity, leaves All Mail and its label in Trash, and returns when restored. For an IMAP address connected before discovery was introduced, choose **Add another mailbox → Other mail (IMAP)** and reconnect the same address. Mail continues reading, sending and polling while its optional features await discovery. The [Mail watch scenarios](server/folders.test.ts) also check Stalwart JMAP push, account filtering and the transition to polling after a disconnect, with an [independent native recipient](../../tests/support/mail-vacation-native.ts) on both databases. The [IMAP provider scenarios](server/providers.test.ts) cover folder counts, retaining attachments on draft edits, targeted moves, live arrival and the fallback when the server lacks IDLE. The [native IMAP check](../../tests/support/connected-imap-native.ts) reads updated drafts through JMAP. Gmail reference captures remain open.

**Phase B follow-up on [E2](https://github.com/dream-num/open-workspace/issues/72).** MAIL-028 and MAT-16 let the owner of a bound Stalwart mailbox set a vacation reply in Web Mail and through programs. Both databases passed a real two-mailbox exchange, a concurrent filter change and production Chrome on desktop and phone. See the [mail interface measurements](../../docs/ui/mail.md#vacation-responder-mail-028). Gmail and Microsoft 365 responder management, rich-text editing and limiting automatic replies to contacts remain outside this Stalwart step.

**MAIL-029 / MAT-17.** Built in [Mail settings](../../docs/ui/mail.md#sender-signature-mail-029). A matching personal Stalwart identity stores the plain-text signature. Programs use the same state-guarded operations. An independent native mailbox received the edited message, and a saved draft reopens with its original text. Multiple named choices and rich editing remain outside this step.

**COP-03, COP-04, MAIL-023.** An open conversation contributes its mailbox and selected message to the assistant. The [browser case](../../tests/mail-conversation.spec.ts) reads the thread on request, reopens an unsent reply in the provider’s Drafts, and checks withdrawal of shared mailbox access.

**Writing a new message.** The [desktop composer scenario](../../tests/mail-writing.spec.ts) covers disabled writing, the program entry point, the exact prompt sent to the model, editing during review, and saving the reviewed draft without sending. The [shared-mailbox test](../../apps/api/src/testing-mail-writing.ts) withdraws sending and delegated model permissions while a request is running or waiting. The [proofreading case](../../tests/mail-proofreading.spec.ts) exercises dismissal, draft changes during review, mailbox navigation, keyboard selection of individual changes to repeated words and punctuation across paragraphs, explicit application of the selected corrections, and normal saving. The shared-mailbox fixture covers both writing queries.

For the private proofreading rehearsal, start the [optional local model](../../services/llm/README.md) with its catalog Qwen2.5 0.5B Instruct weight and an ephemeral service secret. Set `WORKSPACE_TEST_PROOFREAD_NATIVE=1`, `WORKSPACE_TEST_PROOFREAD_PORT` to its loopback port and `WORKSPACE_LLM_SECRET` to that same secret. Set `WORKSPACE_TEST_STALWART=1` and `WORKSPACE_TEST_STALWART_ARCHIVE` to the release archive for this host. Run `pnpm exec playwright test tests/mail-proofreading.spec.ts --workers=1` against the production build. Repeat with `WORKSPACE_DATABASE=postgres` and `WORKSPACE_TEST_DATABASE_URL` pointing at a disposable PostgreSQL service. The fixture checks the native provider’s saved draft and unchanged Sent mailbox.

For selected-thread summaries, the [private desktop scenario](../../tests/verification/mail/README.md) exercises the approved shared-mailbox read, private Qwen, and ordinary access withdrawal. Longer threads use one private call per 16,000-unit part and a final selection of verified source excerpts. The chronological digest retains an opening and closing passage from every part even when the model favors repeated text. Each passage holds up to 256 UTF-16 units and preserves complete graphemes. The existing Copilot turn limit governs the whole run. The scenario checks a revised pickup at the end of a larger thread, refusal before disclosure when the run lacks enough turns, and withdrawal while the first part is being read.

**MAIL-090.** The [large inbox experiment](../../tests/verification/mail/README.md#large-inbox-timing) measures the first page after opening Mail and after changing mailboxes. It uses native Stalwart and the regular production page on SQLite and PostgreSQL.

**Undo Send (MAIL-021, MAIL-023, carry out).** The server fixes the cancellation window when a message is queued. Its initial default is 15 seconds. Administrators and members can choose a different period, and members can return to the organization default. The [browser regression](../../tests/mail.spec.ts) covers reopening the original editor, retaining an attachment, dismissing the action by navigating, and closing the sending tab. [Worker tests](server/undo.test.ts) exercise cancellation, ownership and replay at the deadline.

The E2 message list shows attachment previews and authorized workspace cards. Row actions and selection use the existing mark, move and star capabilities. Desktop, keyboard and narrow layouts are covered in `tests/mail.spec.ts`.

## E3: Gmail, Microsoft 365, IMAP with SMTP

Needs: E2.

1. The organization's applications with Google and Microsoft, set up from Admin with sealed secrets
2. Binding a mailbox by OAuth; Gmail's delegated and Microsoft 365's shared mailboxes in the menu with the provider's rights
3. IMAP with SMTP: servers the organization allows, OAuth or a password for applications, the reconnect state
4. Contract tests run against Stalwart and an IMAP with SMTP server alike

Proves: MAT-06, MAT-07, MAT-08.

As built: steps 1 to 3. Its second part (DESIGN.md, "E3's second part as built"): Gmail's delegated mailboxes through the organization's service account with domain-wide delegation, once Google says the delegation is accepted; Microsoft 365's shared mailboxes found for a person among those administrators name, by asking Microsoft with the person's sign-in, since no published call lists them; IMAP and SMTP by OAuth (OAUTHBEARER or XOAUTH2) through the organization's sign-in service for its servers, beside the password for applications. Step 4 has service tests against the JMAP and IMAP/SMTP stand-ins, plus a [private native MAT-08 scenario](../../tests/support/connected-imap-native.ts). SQLite and PostgreSQL use the same pinned Stalwart server for certificate-verified IMAP and authenticated SMTP submission. A member adds a real application password in desktop Web Mail, opens an incoming message and replies. The recipient signs in independently and reads the original addresses, reply and quoted text from their own inbox. A scoped MCP client searches the connected mailbox. The scenario also checks an incorrect and a revoked password, an unrelated member, the separate incoming and outgoing host policies, and the sealed reference in the binding. Public responses, audit entries and debug logs are checked for either password. Live Gmail and Microsoft 365 qualification remains open.

The existing native Mail CI job runs the HTTP/MCP exchange on each database. For the production desktop variant, set `WORKSPACE_TEST_IMAP_WEB_ROOT` to the built Web Mail assets when running `node --test --test-concurrency=1 tests/support/mail-vacation-native.ts`. The scenario uses `WORKSPACE_TEST_STALWART_ARCHIVE` for the pinned upstream executable and `WORKSPACE_TEST_DATABASE_URL` for a disposable PostgreSQL database. Its temporary certificate is trusted only within the test process (Node.js 24.5 or later); OpenSSL creates it for the loopback listeners.

## E4: Delivery, original messages, sheet cards, privacy

Needs: E2.

1. Delivery records from JMAP submission status and Stalwart's delivery log, per recipient, kept as long as the administrators set; "unavailable" where there is no source; the Admin search
2. `.eml` download and attaching a message; previewing `.eml` and `.msg`; passing `.msg` on
3. Sheet cards: the title and link in the message; in Web Mail the latest thumbnail drawn for each reader, restricted for one without access, opening the sheet in a new tab; who cannot open it, and sharing through Drive
4. Cleaning HTML, remote content blocked and fetched through the workspace on request, the audit without content, what protects a message said plainly

Proves: MAT-03, MAT-04, MAT-09, MAT-10. The [public delivery scenario](../../apps/api/src/testing-mail-shared.ts) also runs on native Stalwart with SQLite and PostgreSQL. A shared sender, an authorized reader and Admin trace three recipients from one submission. Bob receives one Inbox copy, a loopback SMTP peer returns a temporary 451 and an unknown local recipient gets a permanent 550. The queue supplies the temporary failure’s attempt count, next attempt, host and queue name. In production Chrome the workspace commits a send whose reply is lost; replay through MCP returns the same send and Admin shows all three outcomes. Removing the shared reader blocks their next lookup.

The same native fixture qualifies received originals and sheet cards (MAT-04 and MAT-09). The shared sender attaches a received message with its original file and a second `.eml` with a CID picture. The recipient opens both in desktop Chrome. The attachment bytes and inline image survive delivery. A sheet card opens in a new tab after Drive grants access and returns to restricted after revocation while the message stays open. The [desktop Mail case](../../tests/mail.spec.ts) checks a changed sheet cover, a renamed sheet and a grant in the same open message. A fresh restricted thread response immediately hides an older Drive preview, even if an earlier successful Drive request finishes later. The sent message carries the sheet's title and link. The cells stay in Drive.

As built: steps 1 to 4, with these limits. The initial delivery records came from the JMAP submission's delivery status alone; Stalwart's delivery log is not read, since which history the pinned Community release keeps is not known here (DESIGN.md, "Open"). `.msg` is passed on as it is and, with `@kenjiuno/msgreader` added with the owner's approval, previewed as an `.eml` is, read in a worker thread that refuses a damaged, oversized or slow file with why; a body kept only as RTF is not read (DESIGN.md, "Open"). The first implementation offered cards for sheets; other files (MAIL-051, P1) are drawn the same way when a message links to them, but the composer's picker lists sheets only. Gmail's screens were not captured: Web Mail follows the measures already in docs/ui/mail.md, and the comparison side by side is left to review. Checked against the JMAP stand-in; the browser test is written and not run where it was built.

Then, what E4 left: a `.msg` whose only body is compressed RTF is decompressed and read in the same worker (MS-OXRTFCP, MS-OXRTFEX); Stalwart's queue (`x:QueuedMessage`, Community) adds its tries, next try and answer to each recipient's record while a message waits in it (migration 224), its history (`x:Trace`) being Enterprise only (DESIGN.md, "Open"), and since the owner's choice of 2026-11-25 joined to its send by the envelope id each submission gives (ENVID, DESIGN.md, "Settled by the owner"); Insert files using Drive puts any Drive file in as a card. Checked against the JMAP stand-in; the browser test is written and not run where it was built.

## E5: A company's deployment

Needs: E1 to E4.

1. Stalwart on PostgreSQL beside the workspace's own database; the official container
2. Mail on the internet: the DNS records checked from Admin, port 25 or a relay, management networks, no open relay
3. Watching health, the queue, delays, bounces and storage errors; backing up and restoring both sides together on a separate instance

Proves: MAT-05.

The private recovery drill uses the installed Stalwart test server, an encrypted workspace backup and a separate empty restore target. On SQLite and PostgreSQL workspaces it verifies an independent recipient login, an old message, original attachment bytes, the sender’s signature and a shared mailbox’s read-only membership after the original installation is removed. The managed mail store is SQLite in both cases. The connected-server drill uses separate PostgreSQL databases for Stalwart and the workspace. After taking a provider dump and encrypted workspace backup from the stopped services, it restores both into fresh databases, blocks connections to both originals and checks recipient login, attachment bytes, signature and shared mailbox permissions through the normal service. Repeat it with `WORKSPACE_TEST_STALWART_ARCHIVE`, a loopback `WORKSPACE_TEST_DATABASE_URL` and `node --test tests/support/mail-recovery-native.ts`. The [official Linux x64 container drill](../../tests/support/stalwart-oci-rehearsal.ts) recreates the pinned Stalwart 1.2.0 container, including removing its disposable volumes. The same recipient reopens the original message from PostgreSQL 16. Independent non-superuser logins can each reach only their own database. Public exchanges with Gmail and Outlook remain open. See [the operations guide](../../docs/guides/operations.md).

## E8: Bringing old mail in

Needs: E2, W14; E5 for the switch on the internet. [Decision 0046](../../docs/decisions/0046-old-mail-brought-in-with-vandelay.md).

1. Prove Vandelay on a pinned release against a test IMAP server: the source left unmarked, dates kept, one message for several folders, progress a program reads, stopped and run again; check its license; write what fails into the decision and build that part in the module
2. `services/mail-import`: a container with Vandelay and a small runner that starts a run with the credential it is handed, reports its state, keeps the archive on its own volume and erases it at the end
3. The import's capabilities and events, the credential sealed and erased, the task on W14, counts per folder from the source's `STATUS` and the target's `Email/query`, failures without content, running again or retrying the failed only, the person told, the audit
4. Admin › Apps › Mail › Bring mail in, and the guide for switching MX over

[The native qualification](../../services/mail-import/README.md) verifies the original bytes, folders, arrival, marks, interrupted export and a later incremental pass on Stalwart and Vandelay. A separate Dovecot source also passes the two-member administrator import, incremental copy and recipient access checks on both databases. The optional engine resolves identical folder entries by their stable IMAP object IDs. The administrative task now verifies an existing source and target, queues a native worker, reports per-folder source and target counts, retries selected failures, and erases the working archive on end or retention. An administrator may also test and submit a sign-in just for this import. The optional worker seals it on its private volume and erases it when ended or expired. Admin and the [cutover guide](../../docs/guides/mail-cutover.md) cover independent public SMTP checks and the MX switch. Web Mail settings let a member enroll their own source when the organization allows it. Admin and Web Mail open the configured tenant’s OAuth consent for Gmail or Microsoft 365 IMAP. The worker renews authorization during a copy, resumes its checkpoint and requests another sign-in after revocation. Each tenant verifies its own live transfer. The task checks the current binding, membership and program grant. An independently hosted two-way delivery drill remains open.

Proves: MAT-11 to MAT-15 as the package is completed.

## E6 and E7

E6 now keeps a suspended member's original Stalwart mailbox available read-only to a named successor through the avatar menu. An operator configures native access and verifies the old connections separately. The remaining MAT-20 and MAT-21 steps cover credential and connection revocation, receiving and sending policy controls, and bulk management. E7 brings end-to-end encrypted mail, password-protected mail, privacy aliases and encrypted file sharing (MAT-22), once its standard is chosen.

## BP22: Mail core on Stalwart (D1 parity)

Completed all 14 D1 Business Plus parity rows on the Stalwart path:
1. Domain-bound Stalwart mailbox provisioning (`mail.admin.mailbox.create`) with verified-domain status in Admin › Apps › Mail, ad-free inbox (`adFree: true`), and inline iCalendar invitation RSVP cards (`CalendarInviteCard` calling `calendar.event.respond`).
2. Mailbox aliases (`mail_aliases`, migration 455; `mail.alias.{list,add,remove}`, Stalwart JMAP routing, Admin & Mail settings UI).
3. External POP/IMAP client setup & admin access controls (`mail.imapEnabled`, `mail.popEnabled`, `mail.access.policy.{get,set}`, enforced on IMAP/POP access checks and external IMAP additions).
4. Spam and infected mail filtering (`mail.security.policy.{get,set}`, deterministic EICAR malware + executable attachment blocking, GTUBE spam scoring & Spam folder routing).
5. Organization mail filtering rules (`mail_org_rules`, migration 455; `mail.org.rule.{list,create,update,delete}`, evaluated before send/delivery for reject, quarantine, route, tag).
6. Organization-wide outgoing SMTP mail gateway (`mail.gateway.{get,set,test}` + external SMTP relay routing).
7. Mandatory legal signatures in outgoing mail (`mail.legalSignature`, read-only preview in Composer, server-enforced idempotent text + HTML footer).
8. Personal sender blocking (`mail_blocked_senders`, migration 455; `mail.sender.{list,block,unblock}`, message-header Block action and Blocked senders dialog).
9. Personalized bulk email / mail merge (`mail.bulk.send`, Composer Mail merge mode with `{{field}}` templates, CSV import, live preview, isolated individual sends).
10. 25 MB outbound / 50 MB inbound attachment limits (`ATTACHMENT_TOO_LARGE` enforcement on both paths).

Verified on SQLite and PostgreSQL over HTTP and MCP (`apps/api/src/mail-core-bp22.test.ts`) and in production Chrome (`tests/mail-core.spec.ts`).

## BP23: Mail import (D2 parity)

Built and verified bulk organization mail migration and member self-service mail import (migration 530: `mail_import_jobs` and `mail_import_items`):
1. Admin `<100`-person bulk IMAP migration wizard (`MailImportWizard.tsx` in Admin › Apps › Mail; `mail.import.job.{create,list,get,cancel,retry}`) with Gmail/Microsoft 365/custom IMAP presets, CSV and interactive mailbox mapping, folder/label preservation, partial per-message error reporting, idempotent resume/retry, and cancellation with sealed-credential erasure.
2. Member self-service personal mail import (`PersonalImportJobs.tsx` in Web Mail › Mail settings › Import old mail; `mail.import.personal.job.{start,list,get,cancel}`) supporting IMAP, MBOX, and EML with organization policy enforcement (`mail.import.personal`), disabled-with-reason UI when off, folder preservation, deduplication, and cross-user isolation.
3. Security guardrails: SSRF and DNS-rebinding IP pinning (blocking RFC 1918, link-local, cloud metadata `169.254.169.254`, IPv6 private/link-local, IPv4-mapped IPv6, and non-test loopback/plaintext), sealed credentials via `SECRETS` never returned or audited, 100-mailbox job cap, 25 MB archive limit, 50 MB message limit, and concurrent active job cap.

Verified via unit tests (`modules/mail/server/import-jobs.test.ts`), dual-DB HTTP & MCP API tests (`apps/api/src/mail-import-bp23.test.ts`), `platform/database/src/tools/move.test.ts`, and production Chrome E2E (`tests/mail-import.spec.ts`). Live external webmail provider qualification (Gmail, Microsoft 365, third-party IMAP) stays `partial` awaiting the owner's acceptance.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
