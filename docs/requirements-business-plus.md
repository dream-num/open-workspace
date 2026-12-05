# Google Workspace Business Plus parity

This supplement defines how a release measures its coverage of Google Workspace Business Plus. The product packages implement the individual features. BP0 establishes the baseline against which they report.

| Id | Priority | Requirement |
| --- | --- | --- |
| BPP-001 | P0 | Maintain one row per included feature in the [Business edition comparison](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions), supplemented by product help for features the comparison only names. Record the official source, the workspace part, the capability ids and the browser test that exercises the feature as available. Record any missing evidence. |
| BPP-002 | P0 | Record each row as `done`, `partial`, `missing`, or `out of scope`. Completion means every row is done or has an owner-approved exclusion with a reason and a decision link. Domain, tier, scale and entitlement restrictions belong with the feature. |
| BPP-003 | P0 | Run the parity evidence check in `pnpm check`. A completed row must identify registered capabilities and an actual end-to-end scenario. A stale or absent reference fails verification. |

The owner accepts AI parity by the outcome available with a company-selected model. Record vendor-specific differences with the feature and verify the user workflow. [Owner decision](https://github.com/dream-num/open-workspace/issues/525#issuecomment-7235518878)

## Acceptance

- **BPT-01** A maintainer can trace a feature from the Google source through its OWS implementation to a named browser test. Partial coverage describes the remaining behavior.
- **BPT-02** Removing or misspelling a completed feature's capability or browser scenario fails the check, including when its test file still exists.
- **BPT-03** A proposed exclusion remains outstanding until the owner records the reason and approval. The report distinguishes completion of the inventory from completion of the product.


## Account and data protection policies

BP18 brings the rows of the [matrix](parity/business-plus.md) under "Account and data protection" that are about accounts, the row "Administrator-initiated remote sign-out" of "Fleet operations" and the two single sign-on rows of "Directory integrations" to `done`. Each policy is a setting an administrator changes in Admin, a capability over HTTP, the command line and, where an organization opens administration to apps, MCP, and a record in the audit. A policy fails closed: where the workspace cannot tell whether a call satisfies it, the call is refused with the reason.

**What stood before BP18.** `identity.sessionMaxHours` bounded a web session per organization (ENT-011) with no page of its own and no browser test. Tokens of apps were bounded only by their own lives: an access token for an hour, a refresh token that replaced itself without end. Sessions could not be listed, and only the company's provider could end them (back-channel logout). Accounts of the workspace's own had passwords checked against one fixed rule, a second step each person could turn on, and passkeys (K7); no organization could require any of them. The workspace signed people in through one OpenID Connect provider and was one for other tools (K8); nothing spoke SAML. Chat let an organization name its guests' domains; Drive and Mail had no such list. Nothing exported an organization's data.

| Id | Priority | Requirement |
| --- | --- | --- |
| ADP-001 | P0 | **Workspace sign-in lifetime.** An organization sets how long a web session lasts after its person signed in, 14 days by default as Google Workspace's web session, between an hour and 30 days. A session older than the organization it works in allows is ended wherever it is read: the page, a route, a capability, the live channel, collaboration. Shortening the setting ends the sessions it no longer allows at their next call. |
| ADP-002 | P0 | **Cloud-service sign-in lifetime.** An organization sets how long an app or program a person connected may go on without that person signing it in again: 16 hours by default, [Google Cloud session control's default](https://workspaceupdates.googleblog.com/2023/03/google-cloud-session-length-default-update.html), between an hour and 30 days. As Google's control covers its cloud console and tools, the length holds for the apps that hold administration; every other connected app follows the workspace sign-in lifetime of ADP-001, unless the organization asks the app length of all apps. A terminal its person trusts (K1) is held to the same length: its trust never lengthens a sign-in. It counts from the person's approval of that sign-in and is carried through every refresh. Past it the access token is refused on every channel and the refresh is refused with `invalid_grant`, so the app sends its person to sign in again; the grant and its items stand. An organization may exempt the apps its administrators trust, as Google's control exempts trusted apps. A service account signs in with its own credential each hour and is no person's session; a mention task's bearer lives an hour at most and ends with its task. |
| ADP-003 | P0 | **Administrator-initiated sign-out.** An organization's administrator lists where a member is signed in to the organization, each session that works in it with its browser and system, when it began and when it was last used, and ends one of them or signs the member out of the organization. That ends every session of theirs that works in it, bars an older session of theirs elsewhere from switching to it, and ends the tokens their apps hold in it with what those apps queued or opened, so that nothing of theirs goes on there, whatever is minted meanwhile from a sign-in before it. It reaches no other organization: a session that works elsewhere is neither shown nor ended. A guest is not listed; an owner is signed out by an owner and a deployment administrator by the deployment's. A session is named by an id that signs nobody in. Each sign-out is in the audit with who did it and to whom, and is the declared event `identity.session.ended`. |
| ADP-010 | P0 | **Require a second factor.** An organization, or a group in it, requires the second step: off, on, or on from a date. A member it applies to who has none enrolls at the next sign-in before the session counts; a new member has an enrollment period first. A passkey with user verification satisfies it. Recovery is by backup codes, and by an administrator who issues a recovery link or backup codes, audited. |
| ADP-011 | P0 | **Hardware authentication keys.** An organization or a group requires a security key: a WebAuthn credential whose authenticator says it is not synced (backup-eligible flag off), for the people chosen. A synced passkey or a code does not satisfy it. |
| ADP-020 | P0 | **Password strength.** An organization sets the least and greatest length (8 to 100, Google's bounds, 8 by default), whether strong passwords are enforced (on by default, as Google's), whether a password may be used again and how many are remembered, and after how many days one expires (never by default). The policy is enforced when a password is chosen, and at the next sign-in when the organization says so. |
| ADP-021 | P0 | **Password monitoring.** An administrator reads a report of the organization's accounts: which have a password, whether its length and age comply, whether the second step is on, without any password or hash. |
| ADP-030 | P0 | **Require encrypted connections.** An organization refuses a sign-in or an API call that did not arrive over TLS, with the reason. Behind a proxy the forwarded protocol counts only when the deployment says it trusts the proxy. |
| ADP-040 | P0 | **Trusted partner domains.** An organization keeps an allowlist of outside domains; sharing a file, inviting a guest and messaging outside are refused for an address of any other domain, with the reason, when the organization limits them to the list. |
| ADP-050 | P1 | **Export organizational data.** An administrator asks for an export of the organization's data per app; it runs as a task on the worker and leaves an archive in the organization's storage, with an audit record when it is asked for, done and downloaded. |
| ADP-060 | P1 | **Single sign-on both ways.** The workspace signs people in through the company's identity provider and is one for the company's tools, over OpenID Connect; SAML 2.0 as a service provider where it fits without a heavy dependency. |

### Acceptance

Each scenario passes over HTTP and MCP on SQLite and PostgreSQL, and as a person sees it in Admin.

- **ADT-01** An administrator shortens the web session in Admin › Security › Session control. A session older than the new length is signed out at its next call, on the page and on a second device; a younger one, and a session working in another organization, stay.
- **ADT-02** An app that holds administration is refused once its sign-in is older than 16 hours; an app that does not goes on for the web session's length. An administrator asks the app length of every app and shortens it: a token minted before the change, and its refresh, are refused once older than the new length, over HTTP and over MCP; the app signs its person in again and works, with the same grant. A trusted terminal is held to the same length. A trusted app is exempt only where the organization says so; a service account is not affected.
- **ADT-03** An administrator signs a member out of one device: that browser is asked to sign in, the member's other browser goes on. Then out of the organization: the other browser, the member's app, its WebView session and a token a refresh under way mints are refused, while the member's session in another organization goes on and cannot come over. Someone who is not an administrator of the organization is refused; an administrator of another organization sees and ends only what works in theirs; an administrator is refused for an owner and for a deployment administrator, and a guest answers as nobody. The audit names the administrator and the member.
- **ADT-04** With the second step required, a member with a password and no second step cannot reach the workspace until they enroll; a member of an exempt group can; a member inside the enrollment period can. A locked-out member gets back in with a backup code or an administrator's help.
- **ADT-05** With security keys required for a group, its member signs in with a hardware key from Chrome's virtual authenticator and is refused with a synced passkey or a code.
- **ADT-06** A password shorter than the organization's least length, or one used before where reuse is off, is refused when chosen; an expired one must be changed at sign-in. The report lists the account that does not comply.
- **ADT-07** With encrypted connections required, a call that arrived without TLS is refused with the reason, and one a trusted proxy forwarded as HTTPS is taken; a forwarded header from an untrusted peer is not believed.
- **ADT-08** With sharing limited to trusted domains, a file is shared with an address of a listed domain and refused for another; the same holds for a guest's invitation.
- **ADT-09** An administrator asks for an export of Drive and Chat; the task runs on the worker, the archive is in the organization's storage, and the audit shows the request and the download.

[Package](roadmap.md#business-plus-parity)


## Calendar appointment bookings

| Scenario | Acceptance |
| --- | --- |
| APT-01 | An organizer creates, changes, publishes and withdraws a schedule through the Calendar interface and its HTTP and MCP capabilities. Each change checks the version. |
| APT-02 | An unsigned visitor sees bookable starts on a chosen date in their own zone. The organizer's local hours, duration, lead time, advance days, buffers, busy events and daily limit apply across clock changes. Public availability discloses only the published page and its available intervals. |
| APT-03 | Of two visitors attempting mutually conflicting appointments only one succeeds. The visitor approves the displayed schedule version. A stale, uncommitted request needs a fresh selection. Repeating an accepted request preserves its event, meeting and mail delivery after a schedule edit. Withdrawing a schedule or adding a conflicting commitment excludes its affected slots. Both database engines exercise these cases. |
| APT-04 | The organizer opens the confirmed event and its meeting. The guest receives the confirmation from the configured organization mail system in a real isolated mailbox. Their private link manages only that booking. |

[Package and acceptance](https://github.com/dream-num/open-workspace/issues/599) · [Google Calendar appointment schedules](https://support.google.com/calendar/answer/10729749?hl=en)


## Generated presentations, documents and spoken documents

What Gemini makes in Slides and Docs, with the model a company chose: a presentation or a document from instructions, single slides, wording, illustrations, and a document or a deck read aloud. BP19 builds it. Each piece is a capability a program can call, since the Workspace Agent later presents and narrates a file in a meeting with the same pieces.

| Id | Priority | Requirement |
| --- | --- | --- |
| GEN-001 | P0 | A person asks for a presentation in their own words and may name source files. The answer is an outline: a title, and for each slide a title and what it says. The person changes, adds, removes and reorders its slides, or asks for it again. Nothing is created before they approve it. |
| GEN-002 | P0 | An approved outline becomes a deck with one slide per step, each with its text and speaker notes: a new presentation, or slides added to the open one at its saved revision. |
| GEN-003 | P0 | A person asks for one new slide, or for a change to the slide they selected, in their own words. The proposal shows the slide's title, text and notes before anything changes. |
| GEN-004 | P0 | Rewording a slide's text keeps its text styles and its place as before, and gains two results: paragraphs turned into bullets, and a second version placed below the original instead of over it. |
| GEN-005 | P0 | A person asks for a document in their own words and may name source files. The proposal is shown as headings and paragraphs and is inserted where they accept it. |
| GEN-006 | P0 | A person names a sample document they may read. The proposal follows its structure of headings and its tone. The sample is changed by nothing. |
| GEN-007 | P0 | A document is read aloud section by section through a use of the kind `speech`. The work waits in a queue on the worker. The audio is kept as a file beside the document, played in the page, and says which revision it reads; after an edit it says it is out of date. |
| GEN-008 | P0 | A deck has a narration script per slide: the speaker notes, or a script written from the slide where it has none. Each slide's script has its audio. A program reads the scripts and the audio by slide. |
| GEN-009 | P0 | A person describes a picture and receives an illustration for a slide or an image for a document through a use of the kind `image`. They see it before it is inserted. |
| GEN-010 | P0 | The models module serves image generation as a kind of its own: an administrator chooses its model per use, a call waits its turn on the connection's queue, and each image is recorded as usage. |
| GEN-011 | P0 | Every generation is a proposal a person reviews and accepts. An accepted proposal is one change at the revision it was made for, which the editor's history takes back. A proposal for an older revision is refused and asks for a new one. An agent's change follows "Agent changes need review" (AGP-050 to AGP-053). |
| GEN-012 | P0 | A source is read as the caller. A file the caller may not read is refused by the id they gave, without its name, before any model is called, and access is checked again when the call's turn comes. |
| GEN-013 | P0 | Each allowance Google lists for these features is an organization setting with Google's number as its default. It is held against the usage the models module records, and a person who reaches it is told which allowance, its number and when it starts again. |
| GEN-014 | P0 | Each action is a capability over HTTP, MCP, the command line and flows, and each change is a declared event. |
| GEN-015 | P1 | What the installed Univer SDK cannot do is shown disabled with the reason. |

| Scenario | Acceptance |
| --- | --- |
| GEN-AT-01 | An administrator chooses an image model for a use of the kind `image`. A call answers one image and records it as usage. A connection that cannot draw is refused with the reason, and a model that fails gives way to the use's next. |
| GEN-AT-02 | Ada asks for five slides on a subject from a document she may read. The outline has five steps. Naming a file she may not read is refused, and no model is called. |
| GEN-AT-03 | Ada renames a step, removes one and approves. The deck has the remaining slides in order, each with speaker notes. It is one revision of the presentation. |
| GEN-AT-04 | Ada asks for one slide after the current one and for a change to the selected slide. Each proposal is applied only on her click, at the saved revision; a later edit asks for a new proposal. |
| GEN-AT-05 | A selected text box of two paragraphs becomes two bullets, and a second version is inserted below the original, which keeps its words. |
| GEN-AT-06 | Ada asks for a document from instructions and a source. The proposal's headings and paragraphs are inserted on her click, as one change. |
| GEN-AT-07 | With a sample document, the proposal has the sample's headings in its order. Without read access to the sample the request is refused. |
| GEN-AT-08 | Ada asks for the spoken version of a document with three sections. A queued task makes it, an audio file appears beside the document and plays in the page. After an edit the page says the audio is out of date. |
| GEN-AT-09 | A deck where one of three slides has no notes answers three scripts, the missing one written from its slide, and the audio of each. |
| GEN-AT-10 | Ada describes a picture in Slides and in Docs. The image is shown, and inserted on her click. |
| GEN-AT-11 | With an allowance of one, the second request of the month is refused with the allowance's name, its number and the day it starts again, in the page and over HTTP and MCP. |
| GEN-AT-12 | In a document whose agent changes need review, an agent's generated slides go to its worktree and the main document is unchanged. |

The scenarios run against a stand-in model, speech engine and image engine, on SQLite and PostgreSQL, over HTTP and MCP; those a person sees also run in the browser. Not in this package: video, avatars and music.

[Create a presentation](https://support.google.com/docs/answer/17111393) · [Draft or modify slides](https://support.google.com/docs/answer/16961475) · [Create a document](https://support.google.com/docs/answer/15541387) · [Match a document's style](https://support.google.com/docs/answer/15541879) · [Audio from a document](https://support.google.com/docs/answer/16386234)


## Install and first run (BP41)

Single-machine installation, bare private-IP HTTPS with local CA trust across desktop and mobile devices, CLI lifecycle management, firewall rules, and first-run media-permission diagnostics so a company or internal trial can run Open Workspace on a local network or public domain out of the box.

| Id | Priority | Requirement |
| --- | --- | --- |
| OPS-001 | P0 | **Bare private-IP HTTPS via local CA.** When no public domain is configured, an installation generates a workspace-owned local root CA and IP-constrained intermediate issuer that signs 90-day TLS server certificates whose SAN explicitly includes the bare private IPv4 address (and optional loopback, private IPv6 ULA, or local hostname SANs when requested). The root CA private key is discarded after signing the restricted issuer, and unrelated IPs or public domains are rejected by `NameConstraints`. |
| OPS-002 | P0 | **One-click OS trust and phone QR enrollment.** The server and CLI serve the public root CA certificate and fingerprint-verifying one-click trust artifacts for macOS (`.mobileconfig` profile and Keychain `.command` script), Windows (`.ps1` PowerShell script and `.cer` certificate), and Linux (`update-ca-certificates`/`update-ca-trust` `.sh` script and `.crt` certificate), plus single-use LAN QR codes (`uqr`) for iOS and Android phones. Private keys never leave the server. |
| OPS-003 | P0 | **One-command CLI lifecycle.** `open-workspace` provides single-machine `install` (generating systemd units on Linux, launchd plists on macOS, Windows service helpers, and selecting ACME vs. local CA automatically), `start`, `upgrade` with pre-upgrade safety checks, `license set` storing the deployment license pair atomically with mode `0600` without logging or echoing secrets, and container deployment instructions. |
| OPS-004 | P0 | **Public ACME HTTPS when a domain is configured.** When a public DNS domain is supplied, the installation selects ACME DNS-01 issuance (staging test and confirmed production certificate with automatic renewal) so an installation can start on a private IP trial and move cleanly to a public domain later. |
| OPS-005 | P0 | **Host firewall rules for HTTPS and Meet media.** `open-workspace firewall` outputs and manages scoped rules admitting the configured HTTPS TCP port and Meet media UDP port range across `ufw`, `firewalld`, Windows Firewall, and macOS `pf`. |
| OPS-006 | P0 | **First-run secure-context media check and trial guide.** When first-run setup is opened over a non-HTTPS, non-localhost origin where browsers refuse `getUserMedia` camera and microphone access, setup warns clearly without requesting device capture and links straight to local HTTPS trust and phone QR setup (in English and Simplified Chinese). A repeatable [local-network trial guide](guides/trial.md) documents the end-to-end setup. |

### Acceptance

| Scenario | Acceptance |
| --- | --- |
| OPS-AT-01 | Initializing local HTTPS for a private IP (`192.168.x.x`, with optional `127.0.0.1`, private IPv6 ULA, and local hostname SANs) produces an X.509 certificate chain verified by `node:crypto` whose leaf SAN matches the configured addresses, rejects unrelated IPs and public domains via `NameConstraints`, and renews cleanly. |
| OPS-AT-02 | Generating trust artifacts produces valid macOS `.mobileconfig`/`.command`, Windows `.ps1`/`.cer`, Linux `.sh`/`.crt`, and scannable SVG QR codes carrying the verified SHA-256 fingerprint and zero private key material; Admin › Account › HTTPS and device trust exposes both one-click desktop downloads and phone QR code generation. |
| OPS-AT-03 | `open-workspace install --dry-run` selects local CA for a private IP and ACME for a public domain while generating systemd, launchd, and Windows service helpers; `open-workspace license set` writes mode `0600` without printing secrets; `open-workspace firewall rules` emits valid HTTPS TCP + media UDP rules for `ufw`, `firewalld`, `windows`, and `pf`; `open-workspace upgrade --check` validates installation readiness. |
| OPS-AT-04 | Opening first-run setup (`#/setup`) on a non-HTTPS LAN HTTP origin shows the camera/microphone warning without calling `getUserMedia` and links directly to `#/admin/p/console.https`, while HTTPS and localhost origins show no warning. |


## Retention rules and legal holds

Before any module deletes messages, files or records by policy (such as automatic Chat message expiry in BP33), it checks one shared platform retention port (`RETENTION_PORT` in `platform/server-core`) that enforces organization retention rules and legal holds ([decision 0073](decisions/0073-business-plus-scope.md)). Full Vault discovery pages, search and matter exports remain deferred to phase 2.

| Id | Priority | Requirement |
| --- | --- | --- |
| RET-001 | P0 | **Organization and per-app retention rules.** An organization administrator configures retention rules per app (`chat`, `mail`, `drive`, `calendar`, `meet`, or `all`), specifying a name, retention period in days, action (`expire` or `keep`), enabled state, and an optional resource scope. Rules are strictly isolated to their organization and persist on SQLite and PostgreSQL. |
| RET-002 | P0 | **Organization legal holds.** An organization administrator places and releases legal holds scoped to the organization and an app (`all` or one app), optionally narrowed to specific target user ids and/or target resource ids, with a required human-readable reason. Releasing a hold preserves the hold record with who released it, when and an optional release reason. |
| RET-003 | P0 | **Policy-deletion check with legal-hold precedence.** `RETENTION_PORT` in `platform/server-core` offers `canDeleteByPolicy(ctx, input)` with zero module-to-module imports. Active legal holds are evaluated first and always override retention rules (`allowed: false`, `blockedBy: "hold"`, naming the hold id and reason). When no hold matches, active `keep` rules block deletion while within their retention period (or indefinitely when `retentionDays` is `0`), and active `expire` rules block deletion until the resource's age reaches `retentionDays` and allow it thereafter. |
| RET-004 | P0 | **Declared events and audit trail.** Saving or deleting a rule publishes `admin.retention.rule.changed`, creating or releasing a legal hold publishes `admin.retention.hold.changed`, and every policy-driven deletion recorded through `recordPolicyDeletion` publishes `admin.retention.deleted` and writes a durable audit record naming the app, resource id and rule id without storing message or file content. |
| RET-005 | P0 | **Capabilities and strict authorization.** Retention rules, legal holds and policy checks are served through declared administrative capabilities (`admin.retention.rule.list`, `admin.retention.rule.save`, `admin.retention.rule.delete`, `admin.retention.hold.list`, `admin.retention.hold.create`, `admin.retention.hold.release`, `admin.retention.check`) over HTTP, CLI and (where `workspace.mcpAdministration` is enabled) MCP. Non-administrators are refused (`forbidden`), and no administrator can read, alter or evaluate another organization's rules or holds. |
| RET-006 | P0 | **Admin console interface.** Admin › Security › Retention lets organization administrators manage retention rules, create and release legal holds, and evaluate whether a resource may be deleted by policy, with English and Simplified Chinese message catalogs and responsive desktop and mobile layouts. |

| Scenario | Acceptance |
| --- | --- |
| RET-AT-01 | An organization administrator creates, lists, updates and deletes an app retention rule (`chat`, `expire`, 30 days) over HTTP and MCP; a resource younger than 30 days is refused by the rule (`blockedBy: "rule"`), while a resource aged 30 days or older is allowed (`allowed: true`), and recording a policy deletion publishes `admin.retention.deleted` and writes an audit record. |
| RET-AT-02 | With an active `expire` rule whose age threshold has already passed, an administrator creates an active legal hold covering the app (or target user/resource); `canDeleteByPolicy` and `admin.retention.check` refuse policy deletion with `blockedBy: "hold"` and the hold's id and reason. Releasing the hold lifts the block so policy deletion is allowed again. |
| RET-AT-03 | Non-administrators are refused on all retention capabilities over HTTP and MCP, and rules or holds in one organization are invisible to and have no effect on another organization. Both SQLite and PostgreSQL pass the repository contract and API scenarios, and Admin › Security › Retention works end to end in Chrome. |

[Package](roadmap.md#business-plus-parity) · [Google retention and auto-delete settings](https://knowledge.workspace.google.com/admin/gmail/advanced/manage-email-storage-with-auto-delete-settings)


## AI in Sheets and Docs

What Gemini does in Sheets and Docs, built exclusively on the organization's `models` uses and obeying AI feature toggles (decision 0054), graceful degradation without a configured model (AP7) and "Agent changes need review" (AP5). BP28 builds all seven S1 rows: calling a model from a cell (`=AI()`), generating and revising spreadsheets, creating a spreadsheet canvas, the spreadsheet assistant panel, structured document proofreading, document condensing and isolating an image subject.

| Id | Priority | Requirement |
| --- | --- | --- |
| SAI-001 | P0 | **Call a model from a cell (`=AI()`).** `office.sheet.ai.cell` evaluates a prompt for a single cell or a batch range, or scans `=AI("prompt", range)` formulas on a worksheet, reading optional context ranges strictly as untrusted data, calling `office.sheetAi`, writing non-formula-injected results into the sheet at `expectedRevision` (or into the caller's worktree under AP5) and recording provenance in `office_ai_provenance`. The Sheets editor registers `=AI()` so formulas parse cleanly without `#NAME?` and offers explicit evaluation in the assistant. |
| SAI-002 | P0 | **Generate and revise spreadsheets.** `office.sheet.generate` creates structured tables with headers, values and working formulas in a new or existing workbook from instructions (with preview before apply), and `office.sheet.revise` proposes and applies revisions to existing ranges and formulas at `expectedRevision`. Both use `office.sheetAi`, respect Google's 100/month allowance (`models.allowance.sheetGeneration`), refuse protected files and obey AP5 review mode. |
| SAI-003 | P0 | **Create a spreadsheet canvas.** `office.sheet.canvas` and the Sheets canvas panel mode generate a live, editable spreadsheet plan consisting of KPI summary blocks, structured tables, working formulas and formatting that a person can edit and refine iteratively before applying into the workbook in one collaborative change. Counts against Google's 60/month allowance (`models.allowance.sheetCanvas`). |
| SAI-004 | P0 | **Spreadsheet assistant panel.** In an open spreadsheet, the editor's Copilot side panel offers structured entries for generating a table, revising the selection, running `=AI()` cell formulas and creating a spreadsheet canvas beside chat prompts. Each entry is shown disabled with the exact reason when `office.sheetAi` is off, no model is configured, or the sheet is read-only, protected, unsaved or standalone. |
| SAI-005 | P0 | **Document proofreading.** `office.doc.proofread` and the Docs assistant action analyze a whole document or selected passage through `office.draft` and return structured grammar, spelling, punctuation and clarity suggestions with explanations. A person can accept or dismiss individual suggestions and apply the accepted changes in one collaborative changeset at `expectedRevision`, respecting AP5 review mode. |
| SAI-006 | P0 | **Condense a document.** `office.doc.condense` and the Docs assistant action condense a whole document or selected range into a concise, bulleted or executive summary with original and condensed word counts, previewed before inserting or replacing at `expectedRevision`, respecting AP5 review mode. |
| SAI-007 | P0 | **Isolate an image subject.** `office.image.isolate` calls the declared image use `office.imageIsolate` (`office.imageIsolation` feature) on a validated PNG, JPEG or WebP upload or readable non-protected Drive image to produce a transparent-background PNG, previewed in Docs and Slides before inserting via `office.doc.image.place` or `office.slide.image.place`, and shown disabled with the reason when no image model is configured or the feature is off. |

| Scenario | Acceptance |
| --- | --- |
| SAI-AT-01 | Ada evaluates `=AI()` prompts across a cell and a batch range with a context range in Sheets and over HTTP/MCP; values land in the sheet, provenance is recorded, and an agent's call on a review-enabled sheet writes only to its worktree. |
| SAI-AT-02 | Ada generates a structured table with headers and `=SUM()` formulas from instructions, previews it before anything changes, applies it, and revises a selected range with `office.sheet.revise` over HTTP, MCP and the Sheets panel. |
| SAI-AT-03 | Ada creates a spreadsheet canvas with KPI blocks and tables, edits a KPI and refines the canvas iteratively in the Sheets panel, then applies it into the workbook as one collaborative revision. |
| SAI-AT-04 | With `office.sheetAi` off or no model configured, the Sheets assistant panel displays generate, revise, `=AI()` and canvas actions disabled with the exact reason; turning `office.sheetAi` on enables all four actions. |
| SAI-AT-05 | Ada proofreads a whole document with `office.doc.proofread`, reviews categorized grammar/spelling/clarity suggestions, accepts selected corrections and applies them at `expectedRevision`; an agent's proofreading apply on a review-enabled document routes to its worktree. |
| SAI-AT-06 | Ada condenses a multi-paragraph document with `office.doc.condense`, inspects the word-count reduction preview and inserts or replaces the body at `expectedRevision`. |
| SAI-AT-07 | With `office.imageIsolation` off, the Isolate image subject action is disabled with the reason; once enabled with an image model, Ada isolates a subject into a verified transparent RGBA PNG and inserts it into a document or slide. |

[Call a model from a cell](https://support.google.com/docs/answer/15877199) · [Generate and revise spreadsheets](https://support.google.com/docs/answer/16959434) · [Create a spreadsheet canvas](https://support.google.com/docs/answer/17035851) · [Spreadsheet assistant panel](https://support.google.com/docs/answer/14356410) · [Document proofreading](https://support.google.com/docs/answer/57859#proofread) · [Condense a document](https://support.google.com/docs/answer/15628121) · [Isolate an image subject](https://support.google.com/docs/answer/14665097)


## Departments

An organization's hierarchical structure inside one workspace ([decision 0074](decisions/0074-departments.md)), built in `BP51` across three steps: Step A (contracts, database, department tree, primary/secondary membership, heads, member profile fields and Admin tree), Step B (department policy layer, ordered IT group exceptions, safety floors, IT-locked groups, removal of W16 group administrators, scoped department administrators and directory visibility), and Step C (automatic department groups, optional department Chat spaces, org chart, person card, CSV dry-run import and SCIM mapping).

| Id | Priority | Requirement |
| --- | --- | --- |
| DEP-001 | P0 | **Department tree inside one organization.** Departments form a rooted tree within one organization. The organization remains the data boundary; collaboration between departments is never external, so guest rules, external sharing restrictions and trusted partner domain rules never apply across departments. |
| DEP-002 | P0 | **Department record.** Each department stores its `id`, `workspaceId`, `parentId` (null for top-level departments), `name`, optional `code` (unique within the organization when set, for stable imports), `sortOrder`, ancestor chain `path`, `state` (`active` or `archived`), timestamps and optimistic `version`. |
| DEP-003 | P0 | **Sibling name uniqueness.** Active sibling departments under the same parent (including top-level departments) have unique names (trimmed, case-insensitive). |
| DEP-004 | P0 | **Ancestor path integrity.** Each department maintains an indexed ancestor-id `path` from root to node so all ancestors and all descendants resolve in one indexed query. Moving a department rewrites the `path` of its entire subtree atomically in one transaction. |
| DEP-005 | P0 | **Configurable depth limit.** Tree depth is bounded by the organization setting `organization.departmentDepthLimit`, defaulting to `15` (Feishu's limit). Creating or moving a department so that any node in its subtree would exceed the limit is refused. |
| DEP-006 | P0 | **Cycle refusal on move.** Moving a department under itself or any of its descendants is refused before any write commits. |
| DEP-007 | P0 | **Archive lifecycle.** Archiving a department is refused while it has assigned members or active sub-departments. An archived department preserves its history for reports and the audit log. Permanent deletion of departments is not offered. |
| DEP-008 | P0 | **Primary and secondary membership.** Each organization member may belong to one primary department and zero or more secondary departments. Policy inheritance and delegated administration follow the primary department alone; secondary departments apply to directory browsing, finding people and department groups. When departments are not used, flat organizations need no switch and everyone sits at the root. |
| DEP-009 | P0 | **Department heads.** Each department may designate one or more ordered heads (`workspace_department_heads`) from the organization's members. Department head is a business role used for org charts, approvals and notifications, and confers no administrative or policy authority. |
| DEP-010 | P0 | **Member profile fields.** Organization memberships carry `title`, `managerId`, `employeeId` and `costCenter`. `managerId` must reference a member of the same organization and may never form a reporting cycle (direct or transitive). |
| DEP-011 | P0 | **Manager departure.** When a member who manages others leaves the organization, their direct reports remain valid with no manager assigned so administrators can identify and reassign them. |
| DEP-012 | P0 | **Department audience selection.** Wherever a department is selected as an audience (membership queries, sharing, invitations, policy targets, admin scopes, reports and directory filters), the selector carries `includeDescendants` defaulting to `true` ("this department and below" vs "this department only"). |
| DEP-013 | P0 | **Policy inheritance by primary department.** The configuration service adds a `department` layer (`installation → organization → department → group → person`). A department's value inherits to its subtree unless a closer ancestor or the member's primary department overrides it. |
| DEP-014 | P0 | **Locks stop layers below.** A lock set at any configuration layer, with its reason, prevents every layer below it — including departments and groups — from changing the setting. |
| DEP-015 | P0 | **Ordered IT exceptions on groups.** The `group` layer holds IT-managed policy exceptions overriding department values in either direction (looser or stricter). When a member belongs to multiple groups with exceptions for the same setting, administrators define their per-setting precedence (`config.exception.order`), and "where it comes from" names the winning department or ranked group. |
| DEP-016 | P0 | **Safety floors.** A setting declared as a safety floor (including Workspace Agent rules for `external` and `destructive` acts) cannot be loosened by any layer below, group exceptions included, and the strictest value wins across groups. |
| DEP-017 | P0 | **IT-locked groups.** A group carrying any IT exception becomes membership-locked to IT administrators until its last exception is removed; its owners and managers keep non-membership controls and see which setting locks membership. |
| DEP-018 | P0 | **Separation of business and IT roles.** Business roles (group owners/managers, department heads, Chat space managers) never alter policy or permissions. The W16 group administrator role (`organization.group.admin.*`, its events, Admin UI and tests) is removed without compatibility shims. |
| DEP-019 | P0 | **Delegated department administrators.** `workspace_admin_scopes` binds administrators to scoped roles over `{ departmentId, includeDescendants }` subtrees covering people, sub-departments, department membership, unlocked department settings, scoped reports/audit, department groups/spaces, sub-scope delegation and department-group exceptions. |
| DEP-020 | P0 | **Delegated administration boundaries and revocation.** An organization administrator is never within a department administrator's reach. Organization-wide settings, locks, domains, SSO, SCIM, billing, Takeout and retention cannot be delegated. Every delegated act is audited with its scope, and revoking a scope or moving a scoped department takes effect within 5 seconds. |
| DEP-021 | P0 | **Directory visibility of departments.** Directory visibility controls who sees the department tree and which departments (everyone, own department and descendants, or chosen departments), configurable by department and enforced identically across UI, HTTP, MCP and exports. |
| DEP-022 | P0 | **Automatic department groups.** Every active department maintains a system-managed group of kind `department` that cannot be edited by hand and tracks primary and secondary members in both "this department" and "this department and below" addressable forms. |
| DEP-023 | P0 | **Optional department Chat space.** Administrators may enable a department Chat space per department; its membership tracks the department automatically, removing members when they leave the department. |
| DEP-024 | P0 | **Org chart and person card.** An interactive org chart renders reporting lines from `managerId` and department heads with expand/collapse, and the person card displays title, department path, manager and direct reports. |
| DEP-025 | P0 | **Google-style department paths.** Department paths format and parse in Google Workspace style (`/Sales/East`) with segment validation and optional stable department `code` across renames. |
| DEP-026 | P1 | **CSV import and export with dry run.** Administrators import and export departments and member department/title/manager/employeeId fields via CSV using Google-style paths, with a dry run listing changes and idempotent re-import without duplicates. |
| DEP-027 | P1 | **SCIM 2.0 enterprise mapping.** Inbound SCIM 2.0 maps enterprise user `department`, `manager`, `employeeNumber` and `costCenter` into the department tree and member profile, with optional connection ownership of the tree. |
| DEP-028 | P0 | **Programmatic capabilities across channels.** Department queries (`organization.department.list`, `.get`, `.members`) are served over HTTP, MCP, CLI and flows; administrative commands (`organization.department.create`, `.update`, `.move`, `.archive`, `organization.member.departments.set`, `organization.member.profile.update`, `organization.adminscope.*`, `organization.department.import`) are served over HTTP, CLI and MCP when organization MCP administration is opened. |
| DEP-029 | P0 | **Declared events and audit.** Tree and membership changes emit `organization.department.created`, `organization.department.changed`, `organization.department.moved`, `organization.department.archived`, `organization.adminscope.changed`, and `organization.member.changed` carrying `primaryDepartmentId`, `secondaryDepartmentIds`, `managerId` and `title`. |
| DEP-030 | P0 | **Admin › Directory › Departments UI.** Administrators manage the department tree in Admin › Directory › Departments with search, create/sub-department, rename, move, archive, heads, primary/secondary membership and member title/manager controls, localized in English and Simplified Chinese. |

### Acceptance

Each scenario runs on both SQLite and PostgreSQL; scenarios for visible behavior also run in Chromium.

- **DAT-01** An administrator creates a three-level department tree, assigns a member one primary and one secondary department, queries department members with `includeDescendants: true` versus `false`, moves a subtree and verifies rewritten ancestor paths, sees cycle and depth-limit moves refused, and sees archiving refused while members or active sub-departments remain.
- **DAT-02** The same tree creation, primary/secondary membership, move, cycle refusal and member profile updates succeed over MCP and the CLI and emit `organization.department.*` and `organization.member.changed` events.
- **DAT-03** An administrator sets a member's `title`, `managerId`, `employeeId` and `costCenter`; assigning the member as their own manager or creating a transitive reporting cycle is refused, and removing a manager leaves direct reports with no manager.
- **DAT-04** In Admin › Directory › Departments, an administrator builds a three-level tree, assigns heads, sets primary and secondary membership, updates a member's title and manager, moves a subtree, searches departments and sees the updated tree and member profile in English and Simplified Chinese.
- **DAT-05** A setting configured on a top-level department applies to a member three levels down via their primary department, and an organization-level lock stops a department administrator from overriding it.
- **DAT-06** A department administrator manages people and sub-departments inside their scope, is refused for anyone outside their scope or for an organization administrator, and loses authority within 5 seconds of revocation or moving the scoped department.
- **DAT-07** An IT exception on a group loosens a department setting, the higher-ranked of two groups wins per `config.exception.order`, and the group's business owner cannot change its membership until the last exception is removed.
- **DAT-08** A setting declared as a safety floor cannot be loosened by any department setting or group exception.
- **DAT-09** A member restricted by directory visibility cannot see hidden departments in the directory UI, API, MCP or exports while name lookup continues to work where allowed.
- **DAT-10** Sharing a file with "Sales and below" automatically reaches a person added to a sub-department of Sales later.
- **DAT-11** Enabling a department Chat space adds its members and removing a person from the department removes them from the Chat space.
- **DAT-12** Importing a Google-style `/Sales/East` CSV dry-runs changes accurately and imports the same tree twice without duplicates; SCIM enterprise fields populate department, manager, employee id and cost center.

[Package](roadmap.md#business-plus-parity) · [Decision 0074](decisions/0074-departments.md)


## Copilot and workspace connectors

Copilot as a private organizational AI assistant connected to workspace applications, reusable specialist assistants (Gems), grounded research reports, daily spoken summaries, presentation creation, standard image generation and editing, and a workspace-wide connector point (`WORKSPACE_CONNECTOR_PORT`) for any CRM and for GitHub or an uploaded local code folder. BP29 builds it under [decision 0055](decisions/0055-connections-to-outside-services.md) and [decision 0073](decisions/0073-business-plus-scope.md).

| Id | Priority | Requirement |
| --- | --- | --- |
| COP-BP-001 | P0 | Workspace connectors (`WORKSPACE_CONNECTOR_PORT`) provide one organization- and user-scoped contract for any CRM (`kind: "crm"`, generic REST/webhook/MCP — never Salesforce-only) and for code repositories (`kind: "code"`, GitHub API or locally uploaded code folder), usable across Copilot, Mail, Chat, Calendar and Docs without module-to-module imports. |
| COP-BP-002 | P0 | Connector endpoints enforce SSRF protection (HTTPS in production, loopback only in test mode, link-local/metadata addresses always refused) and seal credentials through the platform secret store so secrets are never returned, logged or emitted in events. |
| COP-BP-003 | P0 | Reusable specialist assistants (Gems) store custom name, instructions, visibility (`personal` or `organization`), attached Drive sources and bound connectors. Running a Gem verifies the caller's live read access on every attached source before calling a model and honors organization model policies. |
| COP-BP-004 | P0 | Research reports synthesize evidence across authorized workspace applications (Drive, Office, Mail, Calendar, Chat, Contacts) and accessible workspace connectors into a structured report with sections and citations, with optional export to a Drive document. |
| COP-BP-005 | P0 | Daily spoken summaries compile the caller's daily highlights from authorized Calendar, Mail, Chat, Tasks and Drive sources and produce a spoken audio summary through the organization's speech model (`copilot.speech`), degrading gracefully to text with an explicit reason when speech is unconfigured. |
| COP-BP-006 | P0 | Copilot creates new presentations from instructions (and optional Drive or connector sources) with an editable outline preview before creating the deck via Office's presentation capabilities, showing a clear disabled reason when presentation generation is unavailable. |
| COP-BP-007 | P0 | Copilot generates and edits images with the organization's standard image model (`copilot.image`, kind `image`), validating image bytes and honoring image generation allowances, and showing a clear disabled reason when no image model is configured. |
| COP-BP-008 | P0 | Copilot connects to installed workspace applications and operates as a private organizational AI assistant: callers inspect connected apps and organization private-model/data-boundary posture, and all runs enforce organization isolation, allowed models, private-data routing and residency policies with zero cross-organization leakage. |
| COP-BP-009 | P0 | Every BP29 action is a capability served over HTTP, MCP, the command line and flows, and every state change emits a declared business event (`copilot.connector.saved`, `copilot.connector.deleted`, `copilot.gem.created`, `copilot.gem.updated`, `copilot.gem.deleted`, `copilot.research.created`, `copilot.briefing.created`, `copilot.image.generated`). |

| Scenario | Acceptance |
| --- | --- |
| COP-BP-AT-01 | Configure a generic CRM connector against a deterministic local CRM server over HTTP and MCP, verify connection test, query contact/account/opportunity context by email through both `copilot.connector.query` and `WORKSPACE_CONNECTOR_PORT`, verify secrets never leak, and verify SSRF-blocked addresses (`169.254.169.254`) are refused. |
| COP-BP-AT-02 | Upload a local code folder into a `code` (`upload`) connector with path-traversal rejection and query files locally without external network; configure a GitHub `code` (`github`) connector against a local fake GitHub API server, test and search repository code. Real CRM and real GitHub external accounts remain awaiting the owner's acceptance. |
| COP-BP-AT-03 | Create personal and organization Gems with instructions and attached Drive files; run a Gem as an authorized caller and verify grounded output; verify that a caller lacking read access to an attached file is refused before any model call and cannot read another person's personal Gem. |
| COP-BP-AT-04 | Generate a multi-step research report over authorized workspace files and connectors, retrieve and list reports, and export a report to a Drive document owned by the caller. |
| COP-BP-AT-05 | Generate a daily spoken summary with a speech model configured and verify audio output (`audio` base64 and `spoken: true`); disable the speech model and verify graceful text-only degradation (`spoken: false` with reason). |
| COP-BP-AT-06 | From Copilot, preview a presentation outline from instructions, edit a slide title, and apply to create a new Drive presentation via `copilot.deck.create` / Office capabilities; verify disabled reason when presentation generation is off. |
| COP-BP-AT-07 | Generate a PNG image with `copilot.image.generate` and revise it with `copilot.image.edit` via the stand-in image model; verify disabled reason when the image feature is turned off. |
| COP-BP-AT-08 | Inspect connected workspace apps and private AI posture via `copilot.apps.status`; verify organization isolation (org B cannot read org A's connectors, Gems, reports or briefings) and private-data model routing enforcement. |
| COP-BP-AT-09 | Exercise all BP29 capabilities over HTTP and MCP on SQLite and PostgreSQL, verify declared events and database migration 500 (including SQLite-to-PostgreSQL move), and verify the Copilot UI flows in the browser. |

[Package](roadmap.md#business-plus-parity) · [Connections to outside services](decisions/0055-connections-to-outside-services.md) · [Business Plus scope](decisions/0073-business-plus-scope.md)
