# Roadmap

What gets built, in which order, and what counts as done. The order comes from the migration in [architecture.md](architecture.md#20-migration); the phases and acceptance scenarios (`AT-…`) come from [requirements.zh-CN.md](requirements.zh-CN.md). [AGENTS.md](../AGENTS.md) says how a work package is taken on and handed over.

A package is `planned`, `in progress` or `done`. Whoever starts one writes the status and the branch here in a commit of its own.

## Done so far

| Package | What it delivered |
| --- | --- |
| Editors and Drive | Seven editors on Univer in one editor shell, Drive, product home pages, templates, import and export of Office files, covers drawn on the server |
| Platform and apps | The page as a platform with apps installed by manifest; the server as modules; boundary rules checked by `pnpm check` |
| Server on Fastify | Routes with schemas, OpenAPI at `/workspace-api/openapi.json` |
| Files on the server | Catalog, content and uploads in SQLite and on disk, behind a repository interface; a browser's files move over on first contact |
| Accounts | Users and sessions, OpenID Connect sign-in, the sign-in page, the account menu |
| MCP | One endpoint; tools to organize files, to make documents, and to read and change sheets and documents through a headless Univer |
| Safe saving | A save names the revision it was made from and is refused when the file has moved on |

## What several agents can take today

The parts of the repository are documents so far. The code is still one package in `src/`, `server/` and `shared/`, so two packages that each add a module meet in the same few files, the ones [AGENTS.md](../AGENTS.md#several-agents-at-once) lists as shared. Dividing the work safely needs the following first. Each is done by one hand, because it moves or defines what everybody else builds on.

| First | Why the others wait for it |
| --- | --- |
| T3 and T4 | `pnpm verify` is the judge between agents, and it has to be one that can be trusted. One test waits around T4 today |
| The first green run of CI on the shared repository | The workflow exists and has never run on this branch |
| W1 | Until the folders are packages, a part is a document and not a place a change can be kept inside. With it, the 19 tests that share one file of 890 lines are divided by part, so that a package adds a file instead of editing one |
| W2 and W3 | Until capabilities register themselves and modules have manifests, adding a module means editing `server/main.ts`, `shared/api.ts` and `src/apps/index.ts`. After them, one module done end to end is the pattern the others copy |

What does not wait, because it stays inside one place:

| Package | Touches |
| --- | --- |
| D1.2 to D1.4 | The database layer, and `server/main.ts` where the database is chosen |
| M1.0, the verification for Chat | Nothing in the repository: it is a report |
| U1 | Stylesheets and one theme file |
| T1 | The office module's tools |
| The reference screens of [ui/references.md](ui/references.md) | Nothing: screenshots are not committed |

## Phase P0: the platform under the default suite

In order. Each package keeps `pnpm verify` green and the product usable.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| W1 | Workspace packages: turn folders into packages, move the boundary rules to package exports and a dependency graph check | whole repository | | AT-30 | planned |
| W2 | Core contracts and the execution pipeline: `ResourceRef`, `ExecutionContext`, errors, capability definitions, registry; existing routes and tools become capabilities | core, server-core, protocol adapters | W1 | AT-27, AT-37 | planned |
| W3 | Module manifests and DI: tokens, scopes, start-up checks, lifecycle; a host that starts without Office and Drive | server-core | W2 | AT-25, AT-31, AT-32 | planned |
| D1 | PostgreSQL as the second database ([decision 0004](decisions/0004-postgresql.md)): asynchronous repositories, `server/db/postgres`, the SDK's PostgreSQL adapters, contract tests on both databases, a command that moves an installation, the installation guide | database layer, every repository | | The contract tests on both databases; the end-to-end suite once on PostgreSQL | in progress: branch `feat/six-products`, since 2026-11-20 |
| W4 | Workspaces and members: workspace id everywhere, organizations, memberships, invitations, guests | identity, organization | W3, D1 | AT-01, AT-03, AT-04, AT-23 | planned |
| W5 | Authorization and sharing, in the three steps of [design/permissions.md](design/permissions.md): the service with roles, grants, inheritance, capabilities and batch checks; the Share dialog, guests and the permission settings of a file or folder, with the creator as its manager; the editors following them | authorization, drive, office | W4 | AT-05, AT-06, AT-07, AT-19 | planned |
| W6 | Configuration, environment and Admin: definitions, loader, store, secrets, Admin API and generated forms, first-start command | server-core, admin | W3 | AT-39 to AT-46, AT-48, AT-49 | planned |
| W7 | Events and one automation ([design/automation.md](design/automation.md)): outbox, envelope, delivery, a trigger in one module running a capability of another | server-core, automation | W2 | AT-21, AT-33, AT-34 | planned |
| W8 | Collaboration: editors on the collaboration service, document tools as participants, version history, restore after restart | office | W5 | AT-08, AT-09 | planned |
| W9 | Programs: authorization for MCP clients, delegation, tasks, paging and list changes, CLI | identity, protocol-mcp, cli | W5 | AT-13, AT-28, AT-29, AT-38, AT-50 | planned |
| W10 | Embedding and extension examples: embedded picker and editor; brand and navigation, a file action, a company rule, one of them with the public SDK | client-core, sdk | W5, W6 | AT-02, AT-11, AT-12, AT-22, AT-26 | planned |
| W11 | Storage and Nextcloud: `BlobStorage` with local and S3 implementations; the Nextcloud contract and a read-only prototype | drive, connectors | W5 | AT-14, AT-15 | planned |
| W12 | Worktree stays off: a switch in configuration, and a check that no entry shows it | office | W6 | AT-10, AT-47 | planned |
| W13 | Files in Admin ([design/permissions.md](design/permissions.md#5-who-manages)): an administrator finds any document, sees its settings in effect and where they come from, changes and locks them, removes access and hands a file over, without being able to open it | drive, admin | W5, W6 | A scenario of its own for ADM-03 and AUTH-01: an administrator changes and locks a setting of a file they cannot open | planned |

Still open from before and independent of the list above:

| Id | Package | Area | Status |
| --- | --- | --- | --- |
| T1 | Tools for the content of presentations, smart tables and whiteboards; an export tool that puts the result in Drive | office module | planned |
| T2 | Node 24 as the runtime, once the development machines have it | repository | planned |
| T3 | Opening a file must not save it. Seen with spreadsheets, the other editors are to be checked: the page saves a spreadsheet once about three seconds after it opens, untouched. Its "last modified" time moves, and with the same file open in two tabs, what is typed in the first is refused as changed somewhere else because the second one opened it. Find what the editor reports as an edit on opening and stop counting it, with a test for both | editor shell, office app | planned |
| T4 | A menu used right after a spreadsheet opens must not leave it deaf to typing. Today it does when the menu is used before the editor has taken the keyboard, in the first two seconds or so: afterwards nothing typed into any cell arrives, by clicking, double clicking or leaving and coming back, until the page is loaded again. The cause is in the editor shell: while a menu is open it makes the editor `inert`, so that an editor that is still settling does not take the focus and close the menu, and the SDK's first claim of the focus fails without a second try. With `inert` taken away the typing is kept every time. The SDK has a switch of its own for this, `DISABLE_AUTO_FOCUS_KEY`, which is the place to start. A test waits around it until then (`takesTyping` in tests/workspace.spec.ts) | editor shell, office app | planned |

## The interface as a pack

From [design/interface.md](design/interface.md): the interface becomes something that can be exchanged, and a company can make it its own.

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| U1 | Tokens: one semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check | | The screens of [ui/](ui/README.md) look as before; the contrast check for light and dark | planned |
| U2 | The Google pack: commands apart from their arrangement, the three frames with their places, today's interface as the first pack | U1, W1 | The end-to-end tests, unchanged | planned |
| U3 | A second pack, which follows Microsoft 365. An organization decides which packs its people are offered, and a person may change among them. It waits until the default suite is complete | U2 | The same end-to-end tests with it chosen | planned |
| U4 | Brand: a company's name, marks, color, font, shape and navigation as organization configuration, with its page in Admin | U1, W6 | The brand example of EXT-10 | planned |

## After the platform: Copilot, Sites, Chat and Meet

From the [supplement](requirements-copilot-sites.zh-CN.md). Its own first batch is C1 and S1 to S3. Where they fall is decided by what they need; the supplement does not move the packages above. Chat and Meet come from [decision 0006](decisions/0006-chat-and-meet-built-here.md).

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| C1 | Copilot ([design/copilot.md](design/copilot.md)): the module and its contracts, one agent provider, the context protocol with a provider for sheets, profiles (`agent.md`) for the organization and the person, the AG-UI adapter | W5, W6, W9 | SAT-01 to SAT-05 | planned |
| S1 | Sites without binding ([design/sites.md](design/sites.md)): projects, drafts, previews on a separate origin, releases, the bridge; static files | W5, W6 | SAT-06, SAT-12 | planned |
| S2 | Sites bound to sheets, on the server ([decision 0005](decisions/0005-public-releases-only.md)): the `DataBinding` contract with stable references; seeing, writing and downloading the bound range as the visitor through the headless Univer; a context provider for sites | S1 | SAT-08, SAT-10, SAT-11 | planned |
| S3 | Sites bound to sheets, in the browser: an engine joined to collaboration, live values and formulas, trying values without saving | S2, W8 | SAT-07 | planned |
| M1 | Chat, built here on Matrix ([design](../modules/chat/DESIGN.md)): first the verification of `matrix-js-sdk` with Tuwunel, which needs nothing and can start at once; then the provider, the client that follows Google Chat, file and meeting cards, notifications, search | W4, W5, W7 after the verification | AT-20, and scenarios of its own | planned |
| M2 | Meet, built here: a meeting with a link, joining as a member or a guest, audio, video and screen through mediasoup, files as references, recordings as files | W4, W5 | AT-20, and scenarios of its own | planned |

## Phase P1: connecting a company

Not ordered yet. Each becomes a package when a customer need fixes its scope.

- SCIM for members, groups and their lifecycle (ID-06); company sign-in policy (ID-07).
- Authorization for third-party applications; remote applications with their own origin (EXT-07).
- Nextcloud write-back, both entries, conflict handling and visible save states (NC-02 to NC-07).
- Outside drives through `DriveProvider`; an existing NAS share read-only or by import (NAS-02, NAS-04).
- Mail, contacts and calendar: contracts and a first provider each, connecting to what the customer has (COM-02, COM-06, COM-07).
- Flows ([design/automation.md](design/automation.md)), in its steps F1 to F4: the flow as a file put together from steps and run as the person; describing a flow in words, AI steps and templates; durable runs, approvals, schedules and organization flows (AG-07, EVT-04); starters and steps from smart tables, outside connections and agents over A2A. Workspace Script follows when an isolated runtime exists.
- Company policy extensions (AUTH-12).
- Sites, later part: grants on a binding for visitors without access to the source (SAT-09), anonymous sites, data snapshots, and builds once an isolated runtime exists.
- Permissions, second part ([design/permissions.md](design/permissions.md)): links for anyone with password and expiry, access that ends on a date, access requests, who opened a file, a watermark with the reader's name, protected parts inside a document, classification and approval policy (AUTH-12).
- Worktree as an option (WT-03, WT-04).
- Collaboration across several instances (DOC-06); upgrades without loss (NFR-08).
- Image editor and video editor as modules: a resource type, an opener and an editor in the editor shell; a media module on the worker for transcoding and export.
- MCP resources and prompts (MCP-07).

## Phase P2: on demand

SMB and NFS with their own permission models; self-hosted mail (COM-05); CMIS and WOPI; a dedicated search or authorization service; complex workflows; high availability across regions.

## What every package must satisfy

The rules in [AGENTS.md](../AGENTS.md#done-means), plus:

- It names the requirement ids it implements, and the acceptance scenarios in its row pass as tests.
- [architecture.md](architecture.md) is updated in the same package: the "Today" paragraph of each section it touches and the coverage table.
- A choice that had real alternatives gets a record in [decisions/](decisions/).
