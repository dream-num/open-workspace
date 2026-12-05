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

## Document management

Administrative controls over document creation, organization-defined classification labels and fields on files, default branded documents and themes, and an organization template gallery. BP30 builds these four capabilities across Drive, Office and Admin.

| Id | Priority | Requirement |
| --- | --- | --- |
| DOCM-001 | P0 | **Administrator control over document creation.** An organization or a group inside it turns creating and uploading new files on or off (`files.allowFileCreation`, on by default) and narrows which file kinds members may create (`files.allowedCreationKinds`: `doc`, `smartdoc`, `sheet`, `slide`, `base`, `board`, `pdf`, `folder`, `upload`). Creation policies are enforced consistently across Drive file creation, folder creation, file copy, uploads and `office.document.create` with a clear refusal reason; existing files stay accessible. `drive.policy.creation.get` reports the caller's effective policy so Drive's New menu and each product's home page show disallowed creation actions disabled with the reason. |
| DOCM-002 | P0 | **Organization-defined labels and fields.** Organization administrators create, update and archive classification label definitions (`drive.label.definition.list`, `.create`, `.update`, `.archive`) with a name, description, optional badge color token and typed fields (`selection` with named options, `text`, `integer`, `date`, `boolean`, optional `required`). Members with edit permission on a file attach, update and remove labels and field values (`drive.file.label.list`, `.set`, `.remove`) with strict type and option validation; viewers read attached labels without editing them. `drive.file.list` and `drive.file.search` filter by label and field value, Drive shows label badges, a label filter chip and an editor in File information, and changes publish `drive.label.definition.changed` and `drive.file.label.changed`. |
| DOCM-003 | P0 | **Default branded documents and themes.** Organization administrators configure default document branding (`office.branding.defaults.get`, `.set`, and Admin › Apps › Document templates & branding): enabled switch, optional inheritance from the organization Brand settings (U4), default font family, primary accent color, document header text, slide theme (`light`, `tinted`, `dark`) and spreadsheet header styling. When enabled, newly created Docs, Smart Docs, Sheets and Slides automatically receive those branded defaults on both headless creation (`office.document.create`) and editor creation in Drive and product home pages. Changes publish `office.branding.defaults.changed`. |
| DOCM-004 | P0 | **Organization template gallery.** Organization administrators publish, update, archive and delete organization templates (`office.template.org.list`, `.publish`, `.update`, `.delete`) from an existing readable non-protected Drive file or initial content for Docs, Smart Docs, Sheets and Slides. Members browse published templates in the Organization templates tab of each product home page and in Drive, and instantiate a new file from a template (`office.template.org.use`), respecting document creation controls and destination folder permissions. Changes publish `office.template.org.changed`. |

### Acceptance

Each scenario passes over HTTP and MCP on SQLite and PostgreSQL, and as a person sees it in Admin, Drive and the Office editors.

- **DOCM-AT-01** An administrator disables file creation or removes a specific kind (such as `doc` or `upload`) for the organization or a group in Admin › Apps › Drive. Attempting to create a disallowed file via `office.document.create`, `drive.folder.create`, uploads or `POST /workspace-api/files` is refused with the policy reason, while allowed kinds and existing files continue to work. In Drive's New menu and the product home page, disallowed creation controls are shown disabled with the reason.
- **DOCM-AT-02** An administrator creates a classification label in Admin › Apps › Classification labels with a required `selection` field, a `text` field, an `integer` field, a `date` field and a `boolean` field. An editor attaches the label with valid values in Drive's File information dialog and over HTTP/MCP; invalid field values or missing required fields are refused, and a viewer is refused write access. Filtering by the label in `drive.file.list`, `drive.file.search` and Drive's Label chip returns only matching files. Updating and archiving the label publishes `drive.label.definition.changed` and `drive.file.label.changed`.
- **DOCM-AT-03** An administrator enables default branded documents and themes in Admin › Apps › Document templates & branding with a custom font family, primary accent color, header text and slide theme (or inherited from Account › Brand). Creating a new Doc, Sheet and Slide via `office.document.create` and in the browser applies the configured font, header, accent color and slide theme automatically in the document snapshot and editor UI.
- **DOCM-AT-04** An administrator publishes an organization template in Admin › Apps › Document templates & branding (and over HTTP/MCP). A member sees it under the Organization templates tab on the product home page and in `office.template.org.list`, creates a new file from it with `office.template.org.use` (and by clicking it in the gallery), and receives a new document with the template's content while the template remains unchanged. When document creation is disabled for that kind, using the template is refused.

[Turn file creation on or off](https://knowledge.workspace.google.com/admin/drive/turn-file-creation-and-upload-on-or-off-for-users) · [Classification labels](https://knowledge.workspace.google.com/admin/security/get-started-as-a-classification-labels-admin) · [Default templates and themes](https://knowledge.workspace.google.com/admin/drive/what-are-default-templates-and-themes) · [Custom Drive templates](https://knowledge.workspace.google.com/admin/drive/turn-custom-drive-templates-on-or-off-for-users)
