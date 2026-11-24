# Open Workspace supplementary requirements: the first enterprise release

Version: 1.0
Date: 2026-11-22
Main document: [Open Workspace architecture requirements](requirements.md) v1.2
For: product, identity and organizations, authorization, Drive, the office module, Admin, operations, testing

Written in English from the owner's plan of 2026-11-22, which was in Chinese, reviewed against the code of `main` at `285231d`, and completed with the owner's answers of the same day. The first enterprise customer gets a shared file space a department can use: people sign in with the company's account, upload, find, share and download files by their permissions, and the customer's IT invites people, takes access away, hands files over and restores data on its own. Most of it is built; this release proves it and closes what the plan found missing: the paths where saving and moving fail, revocation reaching every way in, finance sheets that only approved browsers open, and operations the customer's IT runs alone. The choices are in [decision 0044](decisions/0044-protected-files-in-approved-browsers.md) and [decision 0045](decisions/0045-restore-keeps-revocations.md).

What follows are requirements to implement and accept, not a description of code. Ids, names and protocols are proposals and may change as long as their meaning is kept.

## 1. What is there to accept

On `285231d` these are built, and this release accepts them with the customer's identity provider and data rather than building them again:

| Capability | Built by | What the acceptance must show |
| --- | --- | --- |
| The catalog on the server, ids that stay, trash, versions, browser files moved to the server on first contact | Drive, W5, W8 | Section 2's failure paths |
| Sign-in with the company's OpenID Connect provider, kept apart from membership | Accounts, W4 | ENT-010, ENT-011 |
| Organizations, members, groups, invitations, guests, suspension | W4 | ENT-012 |
| Team Drives, owned by the organization | W15 | ENT-012, ENT-014 |
| Sharing through the one authorization service, with explanation | W5 | ENT-012, ENT-045 |
| Files in Admin: settings, locks, removing access, handing a file over | W13 | ENT-014 |
| The audit log, events, tasks | W7, W14 | ENT-015 |
| Collaboration in every editor, people put out within five seconds of losing access | W8 | ENT-012 |
| Apps and programs signing in with OAuth, tokens taken back | K1 | ENT-012 |
| The live channel, outside subscriptions | K2, X1 | ENT-012 |

## 2. Requirements

### 2.1 Saving, uploading and moving

**ENT-001 P0 A conflict keeps the person's work**
When a save is refused because the file moved on, in another tab or by another person, what the person changed is kept as a draft beside the file and offered: compare, keep theirs, keep mine as a copy. Nothing is lost silently. Protected files are excepted (ENT-025).

**ENT-002 P0 A failed save gives the work back to whoever may take it**
When saving keeps failing, the person may take their unsaved work out as a file, if the file's settings let them download it; otherwise they are told why not and the draft stays until saving works again.

**ENT-003 P0 Uploads and moves that break off go on**
An upload broken off goes on from where it stopped (K4). Moving a browser's files to the server, or a batch of files between places, can be run again after a failure: what was moved is not moved twice, and what failed is listed with the reason.

**ENT-004 P0 A move proved, not assumed**
Every original kept by Drive has a SHA-256 of its bytes recorded when it is written. After a move, run once or again, a report compares for each file its id, its place in the tree, the hash of its original and the revision of its Univer snapshot, and lists every difference. Running it a second time changes nothing.

### 2.2 Signing in, taking access away and handing over

**ENT-010 P0 The customer's identity provider**
People sign in with the customer's OpenID Connect provider. Signing in proves who someone is; being a member of the organization is decided in the workspace, by invitation or by the organization's verified domain and its admission rule (ID-03). Both are checked, and an account that signs in without membership sees nothing of the organization.

**ENT-011 P0 Leaving the company reaches the workspace without SCIM**
Until accounts are synchronized (ID-06, later), a person disabled at the identity provider loses the workspace: the identity provider's OpenID Connect Back-Channel Logout ends their sessions where the provider sends it; a session lasts no longer than the organization's maximum (14 days by default, the default length of a Google Workspace web session; administrators set it per organization between one hour and 30 days); and the provider is asked again when a session is renewed. Suspending a member in Admin takes effect at once, as today.

**ENT-012 P0 Three revocations, every way in**
Taking one person off one shared file, removing a member from a Team Drive, and suspending a member are each checked on every way in: lists, search and its snippets, the preview, a direct link, downloading, file covers and thumbnails, an editor already open (put out within five seconds and nothing more accepted from it), the live channel, the person's apps and their tokens, outside subscriptions they own (paused), Copilot and their agent's runs, conversions and exports already waiting in a queue (cancelled), and caches: content and covers are sent with `Cache-Control: private, no-store` or `private` with a revalidation that checks access. What else the person may reach, in this organization and in others, stays as its own rules say.

**ENT-013 P0 What cannot be taken back is said**
A copy already downloaded or printed cannot be taken back. The sharing dialog, Admin and the guide say so, and the audit records every download, so that an administrator knows which copies left.

**ENT-014 P0 A leaver handed over in one step**
An administrator hands everything a leaving member owns to a successor in one operation: their files and folders in My Drive, their place as manager of a Team Drive where they were the last one, their flows and their sites. Ids, and so links, stay the same; shares stay as they were, now from the successor; each file handed over is in the audit. The leaver's agent, apps, tokens and subscriptions end with their membership. Handing over one file stays as W13 built it.

**ENT-015 P0 An audit that answers**
The audit answers, for a period and a person or a file: who took which access away, who handed what to whom, who downloaded, who opened a protected file from which approved browser, and every refusal of protected content. An administrator filters it in Admin and exports it as CSV or JSON.

### 2.3 Protected files: finance sheets opened only in approved browsers

[Decision 0044](decisions/0044-protected-files-in-approved-browsers.md) has the reasons and the protocol.

**ENT-020 P0 An administrator protects a Team Drive, a folder or a file**
An organization's administrator, or a Team Drive's manager for their Drive, turns protection on for a Team Drive, a folder or a file, with: who approves browsers, how often a person verifies again with WebAuthn, whether exporting asks for it again, and how long an approval lasts. Protection only adds restrictions to what sharing allows (AUTH-12): who may read stays the sharing's decision, and protection adds where from.

**ENT-021 P0 A browser asks to be approved**
A person opens protected content in a browser that is not approved and is asked to request approval there. The browser makes a key pair the page cannot read: a Device Bound Session Credentials (DBSC) session, bound to the TPM or the Secure Enclave, where the browser offers it, otherwise a non-extractable WebCrypto key in the browser's storage. One WebAuthn check with user verification ties the person to the key's public part. An approver sees the person, the browser (its name, system, whether its key is hardware-bound, when it asked) and the scope asked, and approves or declines. An approval names the person, the key and the protected places, and lapses at its lifetime (90 days by default, the period Microsoft Entra recommends for remembering verification on a trusted device; administrators set it per organization) or when the person's membership ends.

**ENT-022 P0 Only the approved key opens it**
Protected content is served only to a request carrying a fresh proof by the approved key: a short-lived credential bound to the key, renewed by proving the key (DBSC's own refresh, or a proof of possession after RFC 9449 with the method, address, time, a once-only id and a nonce the server gave). It is checked on every read, download, export and preview, on opening the collaboration connection, and again on that connection at least every five minutes. A proof seen before, too old, or for another address is refused. A session cookie or a credential copied to another browser opens nothing protected.

**ENT-023 P0 Verified again**
A key that is not hardware-bound renews its credential only within the protection's re-verification interval (16 hours by default, Google Cloud's default for signing in again to sensitive services; administrators set it per protection between one and 24 hours); after it, a WebAuthn check is needed, so a whole browser profile copied with its key works at most until then. Exporting asks for WebAuthn every time by default, which a protection may turn off.

**ENT-024 P0 Nothing but an approved browser reaches it, in this release**
Programs (MCP, the command line, apps), the Workspace Agent and Copilot, model calls, the content index, sites bound to sheets, mail cards, notifications with content, file covers and thumbnails, and server-drawn previews of versions refuse protected content, each with the reason "protected: open it in an approved browser". Names and other metadata are shown as the person's access allows.

**ENT-025 P0 Nothing left behind in the browser**
A protected sheet opens with the collaboration client's offline editing and local cache off (its `enableOfflineEditing` and local cache service), and nothing of it is written to the browser's storage, drafts included; its responses are not kept by the browser's cache. When access, the approval or the protection changes while it is open, the page closes it and clears what it holds. Whether the SDK allows this for one document while other documents keep offline editing is to be confirmed (section 6).

**ENT-026 P0 A lost browser revoked from elsewhere**
A person signs in from any other browser, which needs no approval for this, verifies again with the identity provider and WebAuthn, and on the account's security page revokes a lost browser. Its approvals and bound credentials end at once, its collaboration connections are closed within five seconds, and its requests are refused. An administrator revokes a person's browsers, a Team Drive's manager those approved for their Drive only.

**ENT-027 P0 Every approval and access audited**
Requests, approvals, declines, revocations, each opening and export of protected content, and each refusal are in the audit with the person, the browser's key (its thumbprint), the address it came from and the reason.

**ENT-028 P1 Phones later**
The protocol leaves room for an app to register its key with its platform's attestation and to be revoked the same way; nothing of it is built in this release.

### 2.4 Operations the customer's IT runs alone

[Decision 0045](decisions/0045-restore-keeps-revocations.md) has the reasons for ENT-042 and ENT-043.

**ENT-040 P0 Guides that are followed, not read**
Installing, upgrading, backing up, restoring and finding out why someone can or cannot open something each have a guide in `docs/guides/`, written for the customer's IT and tested by following it step by step on a clean machine, for SQLite and for PostgreSQL.

**ENT-041 P0 One backup, consistent and checked**
`open-workspace backup` (and its `pnpm` form until N0) takes, without stopping the server, the database, the originals, the collaboration content (snapshots and log), the deployment's configuration and the secret key, sealed, as one consistent set. It records the hash of every part, can be encrypted with a key the customer holds, and `backup verify` checks a set without restoring it.

**ENT-042 P0 A journal kept outside the machine**
Every revocation, unsharing, removal from a Team Drive, suspension, a browser revoked, an app's grant taken back, and the audit with them, is also written as it happens to a place outside the machine: a directory on another volume, syslog, or an S3-compatible bucket, as the deployment sets.

**ENT-043 P0 A restore that keeps access closed**
A restored installation starts held: outside deliveries, mail and flows wait; every session, app token and browser approval is invalid; revocations in the journal newer than the backup are applied again before anyone can sign in. An administrator sees what was applied, and releases the hold.

**ENT-044 P0 Restored apart, for a drill**
A backup can be restored into a separate environment under another address, held as above, with outside deliveries off until it is released, so a drill touches none of the customer's systems.

**ENT-045 P0 Why someone can or cannot**
Admin and the command line answer, for a person and a file, whether they may open, change, download or share it and why: their role and where it comes from (AUTH-04), the file's settings, the protection, their approved browsers, and the revocations that apply.

## 3. Non-functional requirements

| Id | Requirement |
| --- | --- |
| ENT-050 | A revocation reaches open editors and live connections within five seconds; protected credentials live at most five minutes |
| ENT-051 | Checking a proof adds at most 10 ms at the 95th percentile to a request on the reference machine |
| ENT-052 | A backup of the reference installation (100 GB of originals) takes less than an hour and a restore of it less than two, with the server running during the backup |

## 4. Acceptance scenarios

| Id | Situation | Expected |
| --- | --- | --- |
| EAT-01 | The customer's IT follows the guides: invites Ada and Grace, they sign in with company accounts, Ada uploads and shares, Grace finds and downloads it in another browser, Ada's browser is approved for the Finance Team Drive, the loss of Ada's laptop is played and its browser revoked from another, Ada is suspended and her files handed to Grace, and the backup is restored into a separate environment | Every step works from the guides alone; the evidence below holds |
| EAT-02 | The cookies, local storage and bound credential of Ada's approved browser are copied into another browser profile | The Finance sheet is refused there; with a software key, a copy of the whole profile is refused once the re-verification interval has passed; with DBSC, even a copy of the whole profile is refused |
| EAT-03 | Ada's approved browser has the Finance sheet open when it is revoked from her phone's browser | Its connection closes within five seconds; nothing it sends afterwards is accepted; the audit names the revocation |
| EAT-04 | Each of the three revocations of ENT-012, one after the other | Every way in that ENT-012 lists refuses what is no longer allowed; the person's other files and organizations are unaffected |
| EAT-05 | Over MCP, the command line, Copilot, the agent, search and file covers, someone with access asks for the Finance sheet | Each refuses with "protected: open it in an approved browser"; its name shows in lists |
| EAT-06 | A share taken back after the last backup, then that backup restored | After the restore the share stays revoked, every session asks to sign in, no delivery goes out until an administrator releases the hold |
| EAT-07 | Ada's browser files are moved to the server, the move is broken off and run again, then run a third time | The report shows the same ids, tree, hashes and snapshot revisions as the source; the third run changes nothing |
| EAT-08 | An upload of 2 GB broken off at half | It goes on from there; the hash of the result matches the file |
| EAT-09 | A conflict between two tabs on an ordinary sheet, then on the Finance sheet | On the ordinary sheet the draft is kept and offered; on the Finance sheet nothing is in the browser's storage after the tab closes |
| EAT-10 | Ada is disabled at the identity provider, which sends a back-channel logout | Her sessions end and her apps' tokens are refused within a minute |
| EAT-11 | Ada leaves and everything she owns is handed to Grace | Grace opens Ada's old links; shares are kept; the audit lists each file handed over |
| EAT-12 | The Finance Team Drive's manager revokes an approval | Only approvals for her Drive are offered to her; the browser keeps approvals for other places |

## 5. Relation to the main requirements

| This supplement | Main requirements and others |
| --- | --- |
| ENT-001, ENT-002 | DOC-03, DOC-04, DRV-08 |
| ENT-003, ENT-004 | DRV-09, K4 |
| ENT-010, ENT-011 | ID-01 to ID-05; ID-06 later |
| ENT-012, ENT-013 | AUTH-07, AUTH-08, AUTH-09, AUTH-10 |
| ENT-014, ENT-015 | ADM-03, NFR-07; W13 |
| ENT-020 to ENT-028 | AUTH-06, AUTH-12, NFR-02; [decision 0044](decisions/0044-protected-files-in-approved-browsers.md) |
| ENT-040 to ENT-045 | NFR-04, NFR-06, ENV-06, AUTH-04; [decision 0045](decisions/0045-restore-keeps-revocations.md) |

## 6. Changed from the plan, and open

Changed, with the owner's answers of 2026-11-22:

- **A page's key alone does not stop a copied browser.** It stops a copied cookie or credential. A key the browser keeps in its profile is copied with the whole profile, so the plan's binding is kept for browsers without DBSC, and the re-verification interval with WebAuthn bounds how long such a copy works (ENT-023); where the browser offers DBSC, the key is in hardware.
- **Program interfaces are not covered by approving a browser.** The plan named them among the ways in to protect; a browser's approval cannot vouch for a program, so in this release they refuse protected content (ENT-024).
- **No draft of protected content in the browser.** The plan keeps local drafts when saving fails; for protected files that would outlive a revocation (ENT-025).
- **A backup cannot know what was revoked after it.** Checking "the latest revocations" on restore needs them kept outside the backup (ENT-042, ENT-043).
- **Numbers are published defaults that administrators change.** By the owner's rule of 2026-11-22 a number is not asked: an approval lasts 90 days (ENT-021), WebAuthn is asked again after 16 hours (ENT-023), exporting asks every time (ENT-023), and a session lasts at most 14 days (ENT-011), each from the source named beside it and each a setting. A customer that wants shorter, 12-hour sessions for instance, sets them.

Open:

- **Offline editing per document.** The collaboration client takes `enableOfflineEditing` when its plugin is registered, and its local cache service can be turned off and cleared. Whether one Univer instance can open a protected sheet with both off while other documents keep them is to be confirmed with the SDK, in the package's first step. Until it is, a protected sheet opens in an editor of its own with both off. EN2's reading of the installed SDK (1.6.0) on 2026-11-25: `enableOfflineEditing` is only the collaboration client plugin's configuration, and `ILocalCacheService.disableLocalCache()` takes no document, so both are per instance, not per document; each editor of the page makes its own Univer, so a protected document opens in one of its own with both off and its unit's offline data cleared. Per-document control is still to be asked of the SDK.
- **Names of protected files.** Proposed: shown in lists and search to whoever may read them; their content, covers and snippets are not.
