# Open Workspace supplementary requirements: Mail

Version: 1.2
Date: 2026-11-22
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, front end and back end, the Mail module, Drive and Office, identity and organizations, operations, testing

Written in English from the owner's draft of 2026-11-21, which was in Chinese, and updated for [decision 0105](decisions/0105-native-rust-mail-engine.md): Open Workspace's native, multi-tenant, Apache-2.0 Rust mail engine (`open-workspace-mail` in `services/mail`) is the self-hosted mail server; Gmail, Microsoft 365 and any server reached by IMAP and SMTP are supported together with it. Version 1.1 adds the owner's later answers: how long delivery records are kept is the administrators' choice, a sheet card shows the sheet's latest thumbnail and opens it in a new tab, and administrators choose OpenPGP or S/MIME. What the draft left open is filled in here and marked as a proposal where the owner has not decided. The module's plan is [modules/mail](../modules/mail/README.md); the interface follows Gmail ([ui/mail.md](ui/mail.md)).

Version 1.2, of 2026-11-22, adds the owner's supplement of that day: bringing a company's old mail into its native `open-workspace-mail` mailboxes, keeping its domain, and switching mail over with it (section 9.1, MAIL-100 to MAIL-107), and what searching a mailbox must find (MAIL-027); the choice of the tool is [decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. Goal and order

Open Workspace offers self-hostable company mail. An administrator connects a mail service on the workspace's own server, manages personal and shared mailboxes, and investigates delivery. People send and receive mail, switch mailboxes from the avatar menu in one step, and share Univer sheets in mail. Mailboxes a company already has at Google or Microsoft, or on any server reached by IMAP and SMTP, work in the same Mail app.

| Phase | Delivers |
| --- | --- |
| First | Managing self-hosted mail, a local test mailbox, Web Mail, Gmail, Microsoft 365 and IMAP with SMTP, switching mailboxes, shared mailboxes, delivery tracking, original messages as attachments, sheet cards, basic privacy |
| Later | Handing a leaver's mailbox over, bulk management, end-to-end encrypted mail, password-protected mail, privacy aliases, encrypted file sharing |

Not in scope here: encryption of online collaboration (the Collaboration SDK's changes, comments, attachments and history), which is accepted on its own; a team password vault, encrypted meetings and a VPN, which are projects of their own.

| Term | Meaning |
| --- | --- |
| Mailbox | A personal mailbox, or a shared one (`support@`) that members open with their own accounts |
| Provider | What a mailbox lives in: the native self-hosted `open-workspace-mail` engine, Gmail, Microsoft 365, or a server reached by IMAP and SMTP |
| Binding | The workspace's record that a person may use a mailbox, with the credential the server keeps for it |
| Send | One attempt to send a message, with an id the workspace keeps until its outcome is known |
| Delivery record | What happened to a sent message for each recipient: queued, retrying, delivered, accepted, bounced |
| Sheet card | A link to a sheet in a message, drawn in Web Mail with the sheet's latest thumbnail for each reader |
| Test mode | A local `open-workspace-mail` instance on the same machine, for the demonstration domain `openworkspace.test` only |

## 2. Providers and the parts

**MAIL-001 P0 One contract, several providers**
The Mail module reads and sends through one contract with four providers in the first phase: **native (`open-workspace-mail`)** (self-hosted, Apache-2.0 Rust mail engine over its private internal protocol), **Gmail** (the Gmail API), **Microsoft 365** (Microsoft Graph) and **any server by IMAP and SMTP**. Each provider declares what it can do: shared mailboxes, delivery status, search on the server, new mail pushed, the original message, managing accounts (CON-01, COM-08). What a provider cannot do is shown unavailable with the reason, never imitated.

**MAIL-002 P0 Native Rust mail engine (`open-workspace-mail`), run apart, reached by its protocols**
The self-hosted server is Open Workspace's clean-room Apache-2.0 Rust mail engine (`open-workspace-mail` in `services/mail`), run as an optional service of its own ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md), [decision 0105](decisions/0105-native-rust-mail-engine.md)). It shares the workspace database (`mail_native` tables) and blob store (`mail/v1/sha256/...`), handles inbound SMTP, outbound MTA delivery queue, DKIM/SPF/DMARC/ARC signing and verification, full-text search, and built-in/optional spam filtering. The workspace's server reads and changes mailboxes and submits mail over the private internal protocol (Unix socket, loopback HTTP, or cluster mTLS HTTP/2) and enforces tenant isolation natively across all organizations in the deployment. Mail to and from the internet goes over SMTP; IMAP4rev1 and authenticated SMTP submission for other mail programs are turned on where the organization wants them.

**MAIL-003 P0 Deployed apart, configured on the server**
Web and Admin, the workspace's server and `open-workspace-mail` are deployed apart and work together through their interfaces. The deployment gives the workspace's server whether self-hosted mail is available, its mode (off, test, connected), the internal service address and the shared secret, as settings and secrets (CFG-05). The page reads the switches, the state of the connection and the settings that may be shown from the server; credentials stay on the server.

**MAIL-004 P0 Who may do what is checked on the server**
For each call the server checks the person and the mailbox: listing, reading, attachments, downloading the original, and sending, with the address it is sent as. Managing mailboxes is an authorization of its own. The provider holds the mail; the workspace keeps bindings, the state of sends, delivery metadata and audit events.

**MAIL-005 P0 Office files stay in the workspace**
A sheet, document or presentation is shared in mail as a card (MAIL-050), not copied into the mail store, so that it stays on the collaboration service with its review, history and sharing controls.

**MAIL-006 P0 The workspace's own mail apart**
Notices the workspace sends, such as invitations, go through a sending account the deployment configures, never through a person's mailbox (COM-02).

**MAIL-007 P0 Connected mailboxes**
A person binds a Gmail or Microsoft 365 mailbox by signing in there, through the application the organization registered with Google or Microsoft; a mailbox on another server by its IMAP and SMTP addresses, the kind of security, and either OAuth where the server offers it or a password made for applications. The server seals every credential (NFR-02); none reaches the browser or a log. A person can unbind a mailbox; an administrator can end all of a person's bindings; a binding that stops working says "reconnect". The organization decides which providers its people may bind and, for IMAP and SMTP, which servers.

## 3. Administration, first installation and deployment

**MAIL-010 P0 Admin › Apps › Mail**
Admin has a Mail page. Before `open-workspace-mail` is connected it says "Not configured" and offers to start a local test, connect an existing `open-workspace-mail` instance, or set up a production instance by the deployment guide. Once connected it shows the state of the connection and the domains, tests the connection, manages personal and shared mailboxes, and searches delivery. The same page sets up Gmail, Microsoft 365 and IMAP with SMTP for the organization. The deployment's administrators connect an instance; the organization's administrators manage its mailboxes and providers; the server checks both (ADM).

**MAIL-011 P0 A local test without any mail setup**
With no production mail configured, a first installation can go straight to a local test. An optional command (`openworkspace add mail --test`) starts the native `open-workspace-mail` binary on local storage, initializes SQLite, and creates `alice@openworkspace.test` and `bob@openworkspace.test` (`.test` is reserved and never reaches the internet). The first platform accepted is macOS on ARM64, followed by Linux x64 and ARM64. The Admin page shows the test addresses and the way into Web Mail; the administrator who ran it has both mailboxes bound, with Alice's inbox opened by default. Setting up and running listen only on the machine itself, and `open-workspace-mail` accepts and delivers mail only within the demonstration domain. A restart, or a retry after a failed setup, keeps the accounts and mail already there.

**MAIL-012 P0 Production instances**
A company connects an existing `open-workspace-mail` instance or runs a production instance alongside `apps/api` (or as a dedicated `--role mail` cluster node under [decision 0017](decisions/0017-several-machines.md)). The first phase verifies SQLite and PostgreSQL storage. `open-workspace-mail` shares the workspace database (`mail_native` tables) and blob store (`connectors/storage`), so backup, restore and `db:move` cover mail data together with the rest of the workspace.

**MAIL-013 P0 Native mail engine license**
`open-workspace-mail` is Apache-2.0 and clean-room implemented in `services/mail`, using only permissive crates (`Apache-2.0`, `MIT`, `BSD`, `ISC`, `Zlib`) enforced in CI by `cargo-deny` (`services/mail/deny.toml`) under [decision 0019](decisions/0019-licenses.md) and [decision 0105](decisions/0105-native-rust-mail-engine.md). No copyleft mail exception is required.

## 4. Web Mail, switching and shared mailboxes

**MAIL-020 P0 Web Mail**
The inbox, reading a conversation, writing, replying and replying to all, forwarding, uploading and downloading attachments, and the sent mail, following Gmail. Search within the mailbox, on the server where the provider can, as MAIL-027 says. Folders or labels as the provider has them.

**MAIL-021 P0 Sending once**
Each send has an id the workspace keeps. When submitting it times out, its outcome can be checked; trying the same send again never delivers it twice. The workspace looks for the submission it already made before making another.

**MAIL-022 P0 Switching mailboxes in one step**
Clicking the avatar or the current mailbox address at the top right opens a menu of the mailboxes the person may use, personal and shared, each with its name and full address and the current one marked. Switching needs no new sign-in while the authorization holds. Another personal mailbox is bound when first chosen (MAIL-007); a shared one comes from the membership an administrator gives. The menu of mailboxes is apart from changing organization in the workspace's account menu.

**MAIL-023 P0 Each mailbox apart**
Each mailbox has its own list, unread counts, search results, attachments and drafts. After switching, only the current mailbox's data shows; a response that arrives late belongs to the mailbox that asked for it and never shows in another. A draft keeps the address it was started from. Writing and replying always show the address the message will be sent from.

**MAIL-024 P0 Shared mailboxes on `open-workspace-mail`**
An administrator creates shared mailboxes such as `support@` and `finance@` and grants, separately, **reading the mail, sending as the shared address, and managing members**. Members use their own accounts. Mail sent as the shared address is kept in the shared mailbox's sent mail, and the audit records who actually sent it. Removing a member ends their later reading and sending. `modules/authorization` and `open-workspace-mail` enforce these rights uniformly across Web Mail, MCP, Flows, IMAP and SMTP Submission.

**MAIL-025 P0 Shared and delegated mailboxes elsewhere**
Mailboxes that Gmail's delegation or Microsoft 365's shared mailboxes give a person appear in the same menu, with the rights the provider grants. They are managed at the provider; the workspace shows and enforces what the provider allows.

**MAIL-027 P0 Finding mail**
In a native `open-workspace-mail` mailbox a person finds mail by sender, recipient, subject, words in the body, a range of dates and whether it has attachments, any of them together, within the current folder or label or the whole mailbox; the search runs natively against the workspace full-text index (SQLite FTS5 / PostgreSQL `tsvector` GIN / optional Tantivy), and gives results only from the mailbox in use and only what the person may read there (MAIL-023, MAIL-024). Switching mailboxes from the avatar menu changes the list and the results with it, and a late answer for the previous mailbox is dropped. Gmail, Microsoft 365 and IMAP mailboxes offer the conditions their service answers on the server (Gmail's and Microsoft Graph's search, IMAP `SEARCH`); a condition a service cannot answer, such as attachments over IMAP, is shown disabled with the reason. Mail brought in (section 9.1) is found the same way once `open-workspace-mail` has indexed it, and the import's report says when indexing is done.

**MAIL-026 P1 New mail**
New mail in any bound mailbox is announced in the page and on a phone (K2, K3), and counted in the launcher.

**MAIL-028 Personal vacation replies**
In Web Mail, a person can read, schedule and end an automatic reply for their own native `open-workspace-mail` mailbox. Programs with a grant for that mailbox can carry out the same actions. A reply can start now or at a future instant, with an optional end, subject and plain-text message. A concurrent settings change requires a fresh read. An existing personal filter continues to run.

**MAIL-029 Personal sender signature**
A person who owns a bound native `open-workspace-mail` mailbox can set or clear a plain-text signature on its sending identity. Web Mail inserts it once into a fresh message, reply or forward. The person can edit or remove the text before sending. An existing or reopened draft keeps what the writer left in it. A program granted that mailbox can read or change the signature and compose its own signed message. A stale update is refused, and an independently configured HTML signature stays intact.

## 5. Delivery tracking

**MAIL-030 P0 Per recipient**
An administrator searches sent mail by sender, recipient, time or message id and sees, for each recipient, "queued", "retrying", "delivered to a local mailbox", "accepted by the receiving server" or "bounced", with the reason of a failure and the times of attempts where they are known. A person sees the delivery of mail they sent, and of a shared mailbox's sent mail they may read.

**MAIL-031 P0 Its sources**
The first phase uses the native `open-workspace-mail` outbound queue and permanent delivery trace (`mail_delivery_events`), joined to the send by stable `send_id` and message id. Where a source is missing, the page says "Delivery information unavailable". A delivery record keeps the metadata a diagnosis needs and never the body, attachments or a service's credentials, for as long as the organization's administrators set: 90 days by default, from 7 days to 2 years.

**MAIL-032 P0 Other providers**
Gmail, Microsoft 365 and IMAP with SMTP show "Delivery information unavailable" unless the provider declares delivery status.

## 6. Original messages and sheet cards

**MAIL-040 P0 A message as a file**
A message can be downloaded as `.eml`, and a message from the mailbox attached while writing. A recipient opens or downloads it and sees its body, its inline pictures and its attachments, under the same cleaning as any message (MAIL-060). `.eml` and `.msg` files saved from Outlook can be uploaded and sent as files. The first phase accepts previewing `.eml` and passing `.msg` on unchanged.

**MAIL-050 P0 Sheet cards**
A sheet in a message is a card: its title, its link and its latest thumbnail, the same cover Drive shows. In the workspace's Web Mail the card is drawn when the message is read, for the person reading it: someone who may open the sheet sees its current thumbnail, someone who may not sees a restricted card with nothing of the sheet. Clicking the card opens the sheet in a new tab; nothing of the sheet opens inside the message. Opening it goes through the workspace's sharing, so taking sharing away ends access and turns the card restricted.
- The message itself holds only the title and the link: no picture and no data of the sheet go out with it, so other mail programs show the title and the link, and nothing is left behind in anyone's mailbox when access ends.
- The composer says which recipients cannot open the sheet, and a sender who may share it can grant access through Drive; recipients outside the organization follow its policy for sharing outside, with a warning.

**MAIL-051 P1 Other files**
Documents, presentations and other Drive files as cards in the same way, each with its latest thumbnail.

## 7. Privacy, first phase

**MAIL-060 P0 Cleaning and remote content**
A message's HTML is cleaned: scripts, forms, handlers and outside style sheets removed. Remote pictures and tracking pixels are blocked by default; shown on request, they are fetched through the workspace, so that the sender does not learn the reader's address or when they read. Always showing a sender's pictures is P1.

**MAIL-061 P0 Checked on each access**
Inline pictures are read under the message's authorization; attachments and sheet links are checked each time they are opened.

**MAIL-062 P0 Audit without content**
The audit log records who, what, when and the outcome for bindings, sending as a shared address, membership of shared mailboxes, administration and delivery searches, and never the body, sheet content or keys.

**MAIL-063 P0 Protected connections**
The connection between the workspace and `open-workspace-mail` is protected: mTLS HTTP/2 in a cluster, or Unix domain socket / loopback on the same machine. Credentials are sealed.

**MAIL-064 P0 What protects a message, said plainly**
The interface tells apart ordinary mail (encrypted in transit only where the other server supports it), mail encrypted where it is stored (where the server does so), and end-to-end encrypted mail (later), and never claims more than holds.

## 8. Later

**MAIL-070 P1 Handing a leaver's mailbox over**
An administrator names the person leaving and the one taking over. The leaver's sign-in, open sessions and the credentials of mail programs they enabled are ended; their mailbox is kept by the organization's policy. The one taking over can read it, by default only read, and opens it from the avatar menu. Whether the old address still receives mail, and whether the successor may reply from it, are granted separately. Every change is audited. End-to-end encrypted mail keeps its keys and recovery policy.

**MAIL-071 P1 Bulk management**
Exporting the list of mailboxes and members; adding and removing members of shared mailboxes in bulk, with a preview of what changes before and a result per item after, audited, and retrying only what failed.

**MAIL-072 P2 End-to-end encrypted mail**
OpenPGP and S/MIME are both supported; once the mail server is installed, the organization's administrators choose which their people use. Bodies and attachments are encrypted in the client, with checking recipients' public keys, several devices, and backing up and recovering keys. Without a trusted key, the draft is kept and the person chooses how to send.

**MAIL-073 P2 Password-protected mail**
For recipients outside, a protected link to read a message, with an expiry and a way to end later access.

**MAIL-074 P2 Encrypted file sharing**
Content and file names encrypted before upload, shared by recipient, password and expiry.

**MAIL-075 P1 Privacy aliases**
A separate receiving address for each service, delivered to the person's mailbox and turned on and off one by one, on `open-workspace-mail` masked email aliases where supported. Replying from an alias uses an authorized sending identity, and the headers of what is delivered are checked to hold no trace of the main address.

## 9. Mail on the internet, and operations

**MAIL-080 P0 Sending and receiving on the internet**
A production instance uses a real domain or subdomain the company controls in DNS, a fixed public address, a host name, and MX, PTR, SPF, DKIM, DMARC and TLS. Connecting straight to other mail servers needs TCP port 25 reachable both ways; where outgoing mail is blocked, an authenticated SMTP relay sends it, and receiving is checked on its own. The Admin page checks the records and says what is missing. Management is reachable only from the networks named for it, and the server relays nothing it should not.

**MAIL-081 P0 Operations**
Health, the queue, delays, bounces and storage errors are watched. Backups take the configuration, accounts, the mail store, attachments, the workspace's bindings and permissions together, and restoring is checked on a separate instance. Where mail is encrypted where it is stored, restoring checks that the keys it needs are there too.

### 9.1 Bringing old mail in

A company that moves its mail to the workspace keeps its domain: its people's mail, attachments and folders are copied from the old service into their native `open-workspace-mail` mailboxes, and mail is switched over as MAIL-080 says. [Decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md) has the choice of the tool and why.

**MAIL-100 P0 Admin › Apps › Mail › Bring mail in**
An administrator picks a source mailbox and a target mailbox the organization has made, tests both, sees the full addresses of both, and starts. A source is a mailbox bound to its person (MAIL-007), whose sealed credential is used, or one the administrator gives for this import alone: IMAP address and security, and a password for applications, an OAuth token, or the old server's administrative login where it has one. A credential given for an import is sealed, used only by it, and erased when the import ends. The person whose mailbox is brought in is told that it is being copied, by whom, and when it ends. The first phase accepts one standard IMAP mailbox into one `open-workspace-mail` mailbox; several pairs at once are MAIL-071's bulk management.

**MAIL-101 P0 What is copied**
Each message whole, as it was received: body, attachments, inline pictures, its date of arrival, read, flagged, answered and draft marks, and the folders it was in. Inbox, sent, drafts, trash, junk and archive go to the target's folders of the same role, recognized by the source's special-use marks or, where it has none, by their usual names; other folders keep their names and nesting. A message the source shows in several folders, as Gmail shows labels, is one message in several folders of the target, stored once; Gmail's "All Mail", "Important" and "Starred" are not made folders of their own. Mail deleted on the source after it was copied stays in the target. Calendars and contacts are not brought in this way: they live in the workspace (L1, the contacts module), and come with their own imports.

**MAIL-102 P0 The source is only read**
The import opens the source read-only and fetches without setting any mark: after an import the source has the same messages, folders and marks as before, which the acceptance checks.

**MAIL-103 P0 In the background, with its progress**
An import is a task (W14) that keeps going when the administrator leaves. Its page shows the folder being copied, how many messages each folder has on the source and in the target, and how many were copied, skipped as already there, and failed, each failure with its folder, the message's position on the source, its size and the reason, never its subject, sender or content. A connection lost, an expired credential, a full target or a full disk stops the import with that reason and keeps what it has done.

**MAIL-104 P0 Run again without copying twice**
An import stopped, failed or finished can be run again, as a whole or for its failed messages only. A message already in the target is never written again; only what is new on the source, or failed before, is copied. Marks changed on the source after a message was copied are not copied again. The target mailbox stays usable throughout, and mail arriving in it meanwhile is untouched.

**MAIL-105 P0 Switching over**
The guide and the page lead the switch: bring mail in and check samples; lower the MX record's time to live; when MAIL-080's checks pass, switch MX to the workspace; run the import again to copy what the old service still received; repeat until it copies nothing; check mail both ways on the internet and the counts on both sides; then end the import, which erases its credential and its working copy.

**MAIL-106 P0 Private while it works**
The import's working copy of the mail, if its tool keeps one, is on the mail service's side, readable only by the import, never in the workspace's backups, and erased when the import ends or after a set number of days if it was left. Progress, errors and the audit record who started, ran again or ended which import between which addresses, with counts and outcomes, and no body, attachment, subject, password or token (MAIL-062). No response to the browser carries a credential.

**MAIL-107 P1 A person brings their own**
A person brings their own old mailbox into their own native `open-workspace-mail` mailbox from Web Mail's settings, with their own credential, where the organization allows it.

## 10. Non-functional requirements

Figures are proposals for the owner to confirm, measured on one machine.

| Id | Requirement |
| --- | --- |
| MAIL-090 | A mailbox of 10,000 messages shows its first page within 1 second; switching mailboxes shows the new one within 1 second |
| MAIL-091 | A message sent to a local mailbox arrives within 5 seconds |
| MAIL-092 | The Mail app loads only when opened; the first script keeps its budget |
| MAIL-093 | Every interface text is a message in every interface language; times follow G7 |
| MAIL-094 | The list, the reading pane and the composer are usable from the keyboard |
| MAIL-095 | An import copies at least 20 messages a second from a local IMAP server into a local `open-workspace-mail` server, and stops within 10 seconds when asked |
| MAIL-096 | A search over a native `open-workspace-mail` mailbox of 100,000 messages answers within 2 seconds; mail brought in is found within 10 minutes of being copied |

## 11. Acceptance scenarios

### First phase

| Id | Scenario | What must be observed |
| --- | --- | --- |
| MAT-01 | Entry and first installation | With mail not yet connected, a deployment's administrator sees Mail in Admin, not configured. A person who is not an administrator cannot reach its interface. On a clean macOS ARM64 machine, the local test starts and creates Alice and Bob, who can mail each other. After a restart the accounts and mail are still there; mail to a domain other than the demonstration one is refused |
| MAT-02 | Switching to a shared mailbox | An administrator creates `support@openworkspace.test`, lets Alice read and send, and Bob only read. Both open the shared mailbox from the avatar menu in one step. After Alice replies as `support@`, Bob sees it in the shared sent mail and the audit names Alice as the sender. Bob's attempt to send is refused by the server. Once Bob's access is taken away, the menu no longer lists the mailbox after a refresh, and opening it directly is refused |
| MAT-03 | Delivery tracking and retrying | One message to several recipients, with success, a temporary failure and a permanent failure simulated, shows each recipient's outcome on the Admin page. After a simulated timeout of submitting, trying again leaves each recipient who got it with one copy |
| MAT-04 | Attachments, sheets and keeping mailboxes apart | Alice sends a message with an `.eml` and a sheet card; Bob reads the attached message's body, its inline pictures and its attachments, sees the sheet's thumbnail and opens it in a new tab by clicking. An account without access to the sheet sees a restricted card and is refused at its link. The message's source holds no sheet data. Switching quickly between personal and shared mailboxes, the list, drafts and the sending address always belong to the mailbox in use |
| MAT-05 | A company's deployment and restoring | The sending, shared mailbox and tracking scenarios are repeated on PostgreSQL. With mail on the internet, one exchange each way with Gmail and with Outlook. Restored on a separate instance, accounts, old mail, original attachments, shared mailbox members and the workspace's permissions are checked |
| MAT-06 | A Gmail mailbox | A person binds their Gmail mailbox through the organization's application, reads and sends from Web Mail, and switches to it from the menu; its delivery shows "unavailable". The binding revoked at Google shows "reconnect" |
| MAT-07 | A Microsoft 365 mailbox | A person binds their mailbox and sees a shared mailbox Microsoft 365 gives them, sends as it where they have the right, and is refused where they do not |
| MAT-08 | A mailbox by IMAP and SMTP | A person adds a mailbox on an allowed server with a password for applications, reads and sends; a wrong password says so; no response or log holds the password; a server the organization does not allow is refused |
| MAT-09 | A sheet card that follows the sheet | After the sheet changes, the card shows its new thumbnail; after the reader's access is taken away, the card turns restricted; sending to someone outside the organization warns; the same message in another mail program shows only the title and the link |
| MAT-10 | Remote content | A message with remote pictures and a tracking pixel shows neither until asked; when shown, the sender's server sees the workspace's address, not the reader's |
| MAT-11 | Bringing mail in and checking it | From a standard IMAP mailbox with several nested folders, read and unread mail, inline pictures and attachments, and one message in two folders: each message arrives once with its body, attachments, date, marks and folders; the message in two folders is one message in both; the source's messages, folders and marks are as before |
| MAT-12 | Stopped and run again | The import is stopped by restarting the server in the middle; it is resumed: copied, skipped and failed add up to the source's count, nothing is in the target twice, the source is untouched; a forced failure is retried alone |
| MAT-13 | Copying what came later | After the first import a message is delivered to the old mailbox; the import is run again: the new message arrives, every earlier one is still there once |
| MAT-14 | Who may, and what is kept | A person who is not an administrator cannot start an import or reach another's mailbox; an expired source credential stops the import with "reconnect the source"; no response, log or audit record holds a password, a token, a subject or a body; after the import ends its credential and working copy are gone |
| MAT-15 | Finding the old mail | Once indexing is done, a message brought in is found by its sender, a range of dates and having attachments together; after switching to a shared mailbox, only that mailbox's messages the person may read are found |

### Later

| Id | Scenario | What must be observed |
| --- | --- | --- |
| MAT-16 | Vacation reply in a personal mailbox | Read the provider settings, enable a dated reply and receive it in an independent local mailbox. End the reply and check the saved state. A different person, an app granted another mailbox and a stale change cannot update it. A custom active filter survives an attempted change. |
| MAT-17 | Personal sender signature | Set the sender’s plain-text signature, compose and send a message, and read the signed text exactly once at a second real local mailbox. A saved draft preserves edits, another mailbox gets its own signature, and simultaneous edits fail on a stale state. |
| MAT-20 | Handing a mailbox over | A leaver with a web session and a mail program's credentials loses both when the handover is done; the successor opens the kept mailbox from the avatar menu and reads its history; read-only by default and the old address's receiving follow the settings; the handover is audited |
| MAT-21 | Bulk management | A previewed bulk change of members with some items failing shows each result exactly; retrying acts only on the failed items; what succeeded stays; the exported list matches the members' actual rights |
| MAT-22 | Privacy features | Encrypted in transit and where stored; keys recovered on a new device; a password-protected message to someone outside expires and is withdrawn; replying from an alias leaves the main address out of the delivered headers |

## 12. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| MAIL-001, MAIL-025, MAIL-032 | COM-08, CON-01 to CON-04 |
| MAIL-002, MAIL-011 to MAIL-013 | COM-05, brought into the first phase; [decision 0016](decisions/0016-heavy-work-optional-and-queued.md); [decision 0019](decisions/0019-licenses.md); [decision 0105](decisions/0105-native-rust-mail-engine.md) |
| MAIL-003, MAIL-007, MAIL-063 | CFG-05, NFR-02, ENV |
| MAIL-004, MAIL-024, MAIL-061 | AUTH-13; mail keeps its own meaning of access |
| MAIL-005, MAIL-050, MAIL-051 | MOD-05, COM-03's rule that receiving a message grants nothing; [design/permissions.md](design/permissions.md) for copying and sharing outside |
| MAIL-006 | COM-02 |
| MAIL-062 | The audit log ([decision 0021](decisions/0021-tasks-events-and-audit.md)) |
| MAIL-081 | NFR-04 |
| MAIL-027 | COM-08's search by module; AUTH-09 |
| MAIL-100 to MAIL-107 | MAIL-007, MAIL-012, MAIL-062, MAIL-080; the tasks of W14; [decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md) |

## 13. Open

For the owner. Each has a proposal that the documents follow until answered.

- **Workspace accounts and native mailboxes.** Resolved in [decision 0105](decisions/0105-native-rust-mail-engine.md): `modules/organization` and `modules/authorization` are the sole source of truth for accounts, shared mailboxes, retained leaver mailboxes, and app-password/OAuth2 client grants; `open-workspace-mail` authenticates and authorizes against `apps/api` in real time.
- **Delivery logs.** Resolved in [decision 0105](decisions/0105-native-rust-mail-engine.md): `open-workspace-mail` writes permanent delivery traces (`mail_delivery_events`) directly into the workspace database, joined by stable `send_id`.
- **Google and Microsoft applications.** Each organization registers its own application with Google (an internal one, so that Gmail's restricted scopes need no review) and with Microsoft (with an administrator's consent). Proposed: the Admin page guides it and stores the secrets.
- **Test mode on other platforms.** Linux on x64 and ARM64 next, then Windows.
- **What Vandelay does, to be proved on its pinned release** before the import is built on it: whether it opens the source read-only and fetches without marking; whether it keeps the date of arrival; whether a message in several source folders becomes one message in several target mailboxes; whether it reports progress per folder and per message in a form a program reads; its license, and where it may run under [decision 0019](decisions/0019-licenses.md). Proposed: each is a test of E8's first step, and what fails it is done by the workspace's own importer (decision 0046).
- Settled by the owner on 2026-11-21: the figures of section 10; delivery records kept as long as administrators set (90 days by default); sheet cards with the latest thumbnail instead of a picture made at sending; OpenPGP and S/MIME both, chosen by administrators.
