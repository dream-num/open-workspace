# Roadmap

What gets built, in which order, and what counts as done. The order comes from the migration in [architecture.md](architecture.md#20-migration); the phases and acceptance scenarios (`AT-…`) come from [requirements.md](requirements.md). [AGENTS.md](../AGENTS.md) says how a work package is taken on and handed over.

A package is `planned`, `in progress` or `done`. Each has a GitHub issue that carries its brief and is assigned to whoever takes it; its status here changes in its pull requests ([AGENTS.md](../AGENTS.md#several-agents-at-once)).

## 2026-11-23 handoff scope

The handoff tracks six packages already under way (W15, U1, G2, G3, M1 and F1) and the 80 packages marked `planned` on the main branch immediately before #137. The frozen roadmap lists each package, its dependencies and its acceptance scenarios. [Baseline at 65f015dc](https://github.com/dream-num/open-workspace/blob/65f015dc4f7762ccb620e1fa031ecdede8c4babd/docs/roadmap.md)

The integration in #137 moved C1, X3, X5 and X7 from planned into implementation. Those four stay in the baseline set of 80, alongside the 76 rows still marked planned immediately after that merge. Use the current rows and linked issues below to see which packages have since passed acceptance. [Roadmap after #137](https://github.com/dream-num/open-workspace/blob/c84f92162aceb8e9c107e25bea8ede3ca13e860f/docs/roadmap.md)

## Done so far

| Package | What it delivered |
| --- | --- |
| Editors and Drive | Seven editors on Univer in one editor shell, Drive, product home pages, templates, import and export of Office files, covers from an optional service |
| Platform and apps | The page as a platform with apps installed by manifest; the server as modules; boundary rules checked by `pnpm check` |
| Server on Fastify | Routes with schemas, OpenAPI at `/workspace-api/openapi.json` |
| Files on the server | Catalog, content and uploads in SQLite and on disk, behind a repository interface; a browser's files move over on first contact |
| Accounts | Users and sessions, OpenID Connect sign-in, the sign-in page, the account menu |
| MCP | One endpoint; tools to organize files, to make documents, and to read and change sheets and documents through a headless Univer |
| Safe saving | A save names the revision it was made from and is refused when the file has moved on |
| Scaffold for dividing the work | Modules register themselves and `pnpm new:module` makes their place; every module of the plan has one, planned; features chosen after `pnpm install`; manifests checked whole, with event declarations; health, request ids, the page served by the server, a container image; phones as a form factor, with every Office editor on Univer's mobile interface; the Admin console laid out as Google's, with pages modules contribute; file links that apps can claim ([preparation.md](preparation.md), [design/clients.md](design/clients.md)) |

## What several agents can take today

The platform under the modules is built: packages and their boundaries, the capability pipeline, manifests, both databases, organizations, authorization and sharing, configuration and Admin, events, tasks and queues, collaboration in every editor, sign-in for apps, the command line (W1 to W9, W13, W14, D1, K1, X2, G1, G3.1). CI judges every merge. A module registers itself, and `pnpm new:module` makes its place ([extending](guides/extending.md#registering-a-module)); Drive (`modules/drive`) is the module done end to end that the others copy. What has to be prepared, by whom, is in [preparation.md](preparation.md); how a package is taken, worked and handed over is in [AGENTS.md](../AGENTS.md#several-agents-at-once).

Each package below has everything it needs done. Rows in one lane touch the same parts: give a lane to one agent at a time, or to agents who talk.

| Lane | Package | Touches | Unlocks |
| --- | --- | --- | --- |
| Platform | K2, the live channel | `platform/server-core` (events), `apps/api`, `platform/client-core` | R2, L2, WA2, CAL-030 and every view that updates live |
| Platform | X4, then X1 and X3 | `scripts`, `protocols/mcp`, `protocols/http`, `platform/server-core`, `apps/worker` | X5, X6, X7; outside programs on events |
| Models | A1, the models module | `modules/models`, admin | C1, V1, R6, R7, KG1, F2, WA1 |
| Flows | F1, the Flows app | `modules/automation` and its client, drive | F2, F3, WA4 |
| Drive | W15, Team Drives | `modules/drive`, `modules/authorization`, admin | S4, the company home |
| Drive | N1, shared storage, then W11 | `connectors/storage`, `modules/drive`, office | W11, N4, several machines |
| Office | T1, then T5 | `modules/office/server`, `services/` | Content tools for every editor; no browser in the main install |
| Sites | S1, sites without binding | `modules/sites` | S2, S3, S4 |
| Calls | R1, contracts and permissions | the four modules R1 makes | R2 to R10 |
| Localization | G2, settings and Admin | `modules/localization`, admin | G4, then L1 and the calendar |
| Interface | U1, tokens; MW1, Drive on a phone | the stylesheets, `interfaces/`, `modules/drive/client` | U2 to U4 |
| Reports | M1.0, the verification for Chat; the Google screens still to capture | Nothing in the code | M1, and the measures of the interfaces |

Four agents take the packages, each in a lane of its own, named by the `agent:` label on the package's issue: the lead, which works through sub-agents (K2 and A1 first, then the ways in for programs, Copilot, knowledge and the Workspace Agent); Agent 1 (W15 and N1 first, then Drive, Office, Sites and several machines); Agent 2 (T6, M1.0 and R1 first, then Chat, calls, Mail and notifications); Agent 3 (G2 and F1 first, then globalization, the interface, Flows and the calendar). They share only the shared files, changed in small commits of their own. N0, and Mail after it, wait for the npm scope ([preparation.md](preparation.md)).

## The first enterprise release

From [the requirements on the first enterprise release](requirements-enterprise-release.md), [decision 0044](decisions/0044-protected-files-in-approved-browsers.md) and [decision 0045](decisions/0045-restore-keeps-revocations.md): a department's shared file space for the first customer, on what is built at `285231d`, with the failure paths, revocation on every way in, finance sheets opened only in approved browsers, and operations the customer's IT runs alone. These three go before the rest of their lanes.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| EN1 | What is built, accepted and finished: drafts kept on a conflict and given back on a failed save, moves run again with a report of ids, tree, hashes and snapshots, SHA-256 of every original, sessions bounded per organization and OpenID Connect back-channel logout, the three revocations checked on every way in, `no-store` for content, a leaver handed over in one step, the audit filtered and exported (ENT-001 to ENT-004, ENT-010 to ENT-015) | drive, identity, organization, authorization, office client, admin | K4, W13, W15 | EAT-04, EAT-07 to EAT-11 | planned |
| EN2 | Protected files in approved browsers: protection on a Team Drive, folder or file; requests, WebAuthn, DBSC or a page key, approvals; bound credentials checked on every read, download, export and collaboration connection; WebAuthn again after the interval; every other way in refused; no offline editing or browser storage for protected sheets; revoking a lost browser from another; the audit (ENT-020 to ENT-028) | identity, authorization, drive, office, admin | W5, W8, W15 | EAT-02, EAT-03, EAT-05, EAT-09, EAT-12 | planned |
| EN3 | Operations the customer's IT runs alone: `open-workspace backup` and `backup verify` while the server runs, the journal of revocations outside the machine, a restore that starts held and applies the journal again, a restore apart for drills, "why can or cannot" in Admin and the command line, and the guides tested by following them (ENT-040 to ENT-045) | server-core, database, cli, admin, guides | W7, D1, EN1 | EAT-01, EAT-06 | planned |

## Phase P0: the platform under the default suite

In order. Each package keeps `pnpm verify` green and the product usable.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| W1 | Workspace packages: the code in the parts of the repository, each part with code a package with its exports, and a check of the dependency graph in place of the check between folders | whole repository | | AT-30 | done |
| W2 | Core contracts and the execution pipeline: `ResourceRef`, `ExecutionContext`, errors, capability definitions, registry; existing routes and tools become capabilities | core, server-core, protocol adapters | W1 | AT-27, AT-37 | done. The page's routes join the pipeline in W5; the version check between modules comes with the manifests of W3 |
| W3 | Module manifests and DI: tokens, scopes, start-up checks, lifecycle; a host that starts without Office and Drive | server-core | W2 | AT-25, AT-31, AT-32 | done. AT-31 holds for calls at the same time; organizations join it in W4 and background tasks in W7. Per-organization enablement is W6 ([decision 0008](decisions/0008-own-module-container.md)) |
| D1 | PostgreSQL as the second database ([decision 0004](decisions/0004-postgresql.md)): asynchronous repositories, `platform/database/src/postgres`, the SDK's PostgreSQL adapters, contract tests on both databases, a command that moves an installation, the installation guide | database layer, every repository | | The contract tests on both databases; the end-to-end suite once on PostgreSQL | done. CI runs both on PostgreSQL 15 once the workflow runs on the shared repository ([platform/database](../platform/database/README.md)) |
| W4 | Workspaces and members: workspace id everywhere, organizations, memberships, invitations, guests ([decision 0020](decisions/0020-organizations.md)) | identity, organization | W3, D1 | AT-01, AT-03, AT-04, AT-23 | done on feat/six-products, 2026-11-21 ([decision 0020](decisions/0020-organizations.md)). AT-04's lapse of delegations waits for delegations (W9), and open editors following a suspension for W8 |
| W5 | Authorization and sharing, in the three steps of [design/permissions.md](design/permissions.md): the page's routes onto the capability pipeline, each naming the resources it touches; the service with roles, grants, inheritance, capabilities and batch checks; the Share dialog, guests and the permission settings of a file or folder, with the creator as its manager; the editors following them | authorization, drive, office | W4 | AT-05, AT-06, AT-07, AT-19 | done for W5a and W5b (2026-11-21): AT-05, AT-06, AT-07 and AT-19 pass in `tests/sharing.spec.ts` and `apps/api/src/sharing.test.ts`. The page's routes ask the same service as the capabilities rather than running through the pipeline. Guests share like members; their own limits are P1. W5c's permission points in the editors and the refusal of exports came with W8 |
| W6 | Configuration, environment and Admin: definitions, loader, store, secrets, Admin API and generated forms, first-start command | server-core, admin | W3 | AT-39 to AT-46, AT-48, AT-49 | done ([decision 0012](decisions/0012-settings-and-secrets.md)). AT-40 holds for the deployment's administrators; organization administrators come with W4 and W5. AT-48, a module's old values migrated on upgrade, waits for a module that changes a setting's meaning |
| W7 | Events and one automation ([design/automation.md](design/automation.md)): outbox, envelope, delivery, a trigger in one module running a capability of another | server-core, automation | W2 | AT-21, AT-33, AT-34 | done on feat/six-products, 2026-11-21 ([decision 0021](decisions/0021-tasks-events-and-audit.md)): the outbox, delivery as tasks, the audit log, idempotency keys, flows from the registry with loop control |
| W8 | Collaboration: editors on the collaboration service, document tools as participants, version history, restore after restart | office | W5 | AT-08, AT-09 | done on feat/six-products, 2026-11-21: AT-08 passes in `tests/collaboration.spec.ts` and `apps/api/src/collaboration.test.ts`, AT-09 in the latter. With it W5c: the editors follow the person's role through the SDK's permission points, comments and versions are the SDK's services under the workspace's checks, someone who loses access is put out within five seconds, and conversions are queued tasks checked against the document's settings |
| W9 | Programs: delegation, tasks on W14's queues, paging and list changes, CLI. Authorization for programs and apps is K1 | identity, protocol-mcp, cli | W5, K1 | AT-28, AT-29, AT-38, AT-50 | done on feat/six-products, 2026-11-21 ([decision 0024](decisions/0024-services-per-organization.md)): `apps/api/src/enablement.test.ts`, `tests/enablement.spec.ts`, `tests/cli.spec.ts`. Services on and off per organization, the tool list paged by name, administration over MCP only where opened, tasks that keep an app's grant (AT-13, AT-04), `pnpm cli`. List-change notifications are not sent: the endpoint keeps no sessions |
| W10 | Embedding and extension examples: embedded picker and editor; brand and navigation, a file action, a company rule, one of them with the public SDK | client-core, sdk | W5, W6 | AT-02, AT-11, AT-12, AT-22, AT-26 | partial. Embedded entries and the scoped session API ([#179](https://github.com/dream-num/open-workspace/pull/179), [#184](https://github.com/dream-num/open-workspace/pull/184)); installable public SDK example with its file rule and upgrade path ([#185](https://github.com/dream-num/open-workspace/pull/185)). The Google Picker and embedded Docs reference measurements remain open in [#9](https://github.com/dream-num/open-workspace/issues/9). |
| W11 | Nextcloud: the contract and a read-only prototype. Its storage part, `BlobStorage` with local and S3 implementations, is N1, brought forward for several machines | drive, connectors | W5, N1 | AT-15 | planned |
| W12 | Worktree stays off: a switch in configuration, and a check that no entry shows it | office | W6 | AT-10, AT-47 | done ([#154](https://github.com/dream-num/open-workspace/pull/154)). AT-10 and AT-47 cover hidden branch commands and UI, traced settings and old queued tasks on SQLite and PostgreSQL. |
| W14 | Tasks and queues ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)): durable tasks with states a person sees (queued with its position, running, waiting for a service, retrying, done, failed, cancelled); queues per service with concurrency and rate limits that honor `Retry-After`, timeouts, retries with backoff, circuit breakers; fair shares and quotas per organization; a length limit that refuses new work clearly; interactive work before batch; cancellation; restarts without loss; idempotency by source and version; the Admin page of the queues | server-core, database, `apps/worker` | W2; with W7, which shares the worker | Scenarios of its own, and RAT-37 to RAT-39 once R6 uses it | done on feat/six-products, 2026-11-21 ([decision 0021](decisions/0021-tasks-events-and-audit.md)); the first tasks are event deliveries and flow runs, and conversion, covers and recordings move onto the queues with their packages |
| W13 | Files in Admin ([design/permissions.md](design/permissions.md#5-who-manages)): an administrator finds any document, sees its settings in effect and where they come from, changes and locks them, removes access and hands a file over, without being able to open it | drive, admin | W5, W6 | A scenario of its own for ADM-03 and AUTH-01: an administrator changes and locks a setting of a file they cannot open | done on feat/six-products, 2026-11-21: `apps/api/src/files-admin.test.ts`, `tests/files-admin.spec.ts`, `modules/authorization/server/service.test.ts`. Taking over a file is not built: it is off until an organization turns it on, and nothing turns it on yet |
| W15 | Team Drives (DRV-02, [design/permissions.md](design/permissions.md#5-who-manages)): a Drive the organization owns, with its managers and members; files in it belong to the Drive, their creators manage them unless the Drive says otherwise; moving files in and out; the company home kept in one | drive, authorization, admin | W5, W13 | A scenario of its own for DRV-02: a member who leaves takes nothing with them, and the Drive's files stay with its managers | in progress on `wp/w15-shared-drive-names`: initial implementation and acceptance merged in [PR #100](https://github.com/dream-num/open-workspace/pull/100), with the transaction follow-up in [PR #128](https://github.com/dream-num/open-workspace/pull/128) ([decision 0047](decisions/0047-authorization-reads-in-file-transactions.md)). The owner chose the standard Shared drives name in English and Simplified Chinese ([decision 0048](decisions/0048-shared-drive-naming.md)). Populated signed-in Google Drive measurements remain open in [#5](https://github.com/dream-num/open-workspace/issues/5) |
| W16 | Group administrators ([decision 0042](decisions/0042-agent-permissions.md)): an organization's administrators make members administrators of a group; a group's administrators set what the organization leaves open for the group's members, the agents' rules first; groups become a layer of the configuration service for every module that declares one | organization, server-core (configuration), admin | W4, W6 | A scenario of its own: Grace administers Sales and sets its members' agent rules within the organization's locks, and nothing of another group (WAT-25) | done |

Still open from before and independent of the list above:

| Id | Package | Area | Status |
| --- | --- | --- | --- |
| T1 | Tools for the content of presentations, smart tables and whiteboards; an export tool that puts the result in Drive | office module | done. Ten shared capabilities, queued exports to Drive and recoverable Office events ([acceptance](../modules/office/T1-acceptance.md), [#157](https://github.com/dream-num/open-workspace/pull/157)) |
| T2 | Node 24 as the runtime, once the development machines have it | repository | in progress. The documentation checks, production web build and browser suite run on Node 24. The server and client checks still cover Node 22. The [Node 24 qualification](https://github.com/dream-num/open-workspace/actions/runs/45098429511) passed the full suite and the production image. The developer minimum and production image default move after the development machines are ready ([#13](https://github.com/dream-num/open-workspace/issues/13)). |
| T3 | Opening a file does not save it. A spreadsheet works its formulas out again when it opens and reported that as an edit, so the page saved it: the file's date moved when it was only looked at, and with the file open in two tabs the first could not save. A change now counts from the moment the person has done something on the page | editor shell | done |
| T5 | Heavy parts of today under [decision 0016](decisions/0016-heavy-work-optional-and-queued.md): conversion and the document tools onto W14's queue, the headless Chromium that draws covers into an optional service, so the main install carries no browser | office module, `services/` | done. Optional covers, Drive icon fallback, queued conversions and document tools have independent SQLite and PostgreSQL coverage, including worker restart. See the [acceptance record](../modules/office/T5-acceptance.md). |
| T6 | End-to-end cases that stand alone: the cases on the server with accounts open the organization and sign people in themselves, so the suite can be split into shards that run side by side on CI | tests | done. Every spec passed alone, and three shards passed twice on SQLite and PostgreSQL locally and in CI. |
| T4 | A menu used while a spreadsheet is still opening no longer leaves it deaf to typing. The shell made the editor `inert` while a menu was open, the SDK's one claim on the keyboard failed against that and was not made again. The shell now asks the editor to hold back, through the SDK's own switch, and uses `inert` only for an editor that cannot | editor shell, office app | done |

## The interface as a pack

From [design/interface.md](design/interface.md): the interface becomes something that can be exchanged, and a company can make it its own.

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| U1 | Tokens: one semantic token set; the stylesheets and the Univer theme take every color, font, radius and control height from it; a dark set; the contrast check; the fonts it names shipped with the page, Google Sans and Roboto from `@fontsource` under the Open Font License ([decision 0019](decisions/0019-licenses.md)), so it looks the same on every machine | | The screens of [ui/](ui/README.md) look as before; the contrast check for light and dark | in progress. Shell, Drive, editor and settings tokens are on main. The signed-in Drive and Docs comparison at 1440×900 and 390×844, in light and dark, remains open in [#15](https://github.com/dream-num/open-workspace/issues/15). |
| U2 | The Google pack: commands apart from their arrangement, the three frames with their places, today's interface as the first pack | U1, W1 | The end-to-end tests, unchanged | planned |
| U3 | A second pack, which follows Microsoft 365. An organization decides which packs its people are offered, and a person may change among them. It waits until the default suite is complete | U2 | The same end-to-end tests with it chosen | planned |
| U4 | Brand: a company's name, marks, color, font, shape and navigation as organization configuration, with its page in Admin | U1, W6 | The brand example of EXT-10 | planned |

## Globalization

From the [globalization requirements](requirements-globalization.md) and [decision 0009](decisions/0009-globalization-baseline.md); the design is [design/globalization.md](design/globalization.md). Their work packages W01 to W10 are G1 to G10 here. The first phase is G1 to G4 and the first step of G9: from a person's settings to a task on the server. The second is G5 to G8 and the rest of G9. The third is G10. All of it is in scope.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| G1 | Common contracts: `LocaleTag`, `TimeZoneId`, the preferences, the context and the time types with their schemas; the context in `ExecutionContext`; the `platform/intl` package with negotiation, fallback and the support matrix | core, intl | W2 | GAT-04; GAT-13 for the types | done. The context is optional in `ExecutionContext` until G2 resolves it |
| G2 | Settings and Admin: the definitions on the configuration service, resolution field by field with its trace, Settings › Language and region, the Admin pages of the organization and the deployment, the `WORKSPACE_I18N_…` variables, events when they change | localization, admin | G1, W4, W6, W7 | GAT-01, GAT-05 to GAT-08 | in progress. Settings, field resolution and the SQLite/PostgreSQL acceptance tests are on main. The [desktop comparison](ui/settings.md) covers Google Account and Calendar. Their signed-in 390×844 measurements remain open in [#7](https://github.com/dream-num/open-workspace/issues/7). The existing Workspace Admin pages are the agreed reference. |
| G3 | Messages and language packs, in two steps. G3.1: ICU messages with ids, extraction, the page's texts moved to catalogs per module; English and Chinese complete, the other 17 of Univer's languages in place and falling back to English. G3.2: overrides and glossary, packs an administrator publishes, rollback; the other 17 finalized at once | intl, localization, every client | G1; G2 for G3.2 | GAT-09 and GAT-10 for G3.1; GAT-03, GAT-08, GAT-11 for G3.2 | G3.1 done on the page; G3.2 planned |
| G4 | Time and calendars: the five time types, the clock, the policies for daylight saving time, business calendars, zoned schedules, meetings and events in their own time zone | intl, calendar, automation | G1, G2 | GAT-13 to GAT-18 | planned |
| G5 | Text and fonts: fonts for Chinese, Japanese, Korean and Arabic shipped with the deployment, IME, direction, graphemes, collation, search per language | intl, client-core, drive | G1, G3 | GAT-23 to GAT-26 | planned |
| G6 | Office and exchange: document settings, Univer's `locale`, `region` and `direction` from the context, CSV, XLSX and PDF, the export context; the workbook's calculation time zone and right-to-left content on the Univer release that brings them | office | G2, G4, G5 | GAT-19 to GAT-22 | planned |
| G7 | Communication: Chat, Mail, Contacts, Calendar and Meet on the time types, a meeting shown to each participant in their own zone, notifications rendered per recipient, the providers' declared abilities | chat, mail, contacts, calendar, meet | G3, G4, G5, M1, R2 | GAT-12, GAT-27 | planned |
| G8 | Copilot and Sites: the localization context and the clock in Copilot's context, time in natural language, a site's languages and its bindings | copilot, sites | G3, G4, G6, C1, S1 | GAT-28, GAT-29 | planned |
| G9 | Regions and operations: regions, an organization's region, residency, the checks before processing, moving an organization, the operations view | region | G1, G2, W7 | GAT-30 to GAT-32 | planned |
| G10 | Acceptance and release: the support matrix of languages, runtimes, time zones, calendars, fonts and providers; the 32 scenarios with evidence; upgrade and recovery drills; the deployment guide | all | G3 to G9 | GAT-01 to GAT-32 | planned |

## After the platform: Copilot, Sites and Chat

From the [supplement](requirements-copilot-sites.md). Its own first batch is C1 and S1 to S4. Where they fall is decided by what they need; the supplement does not move the packages above. Chat comes from [decision 0006](decisions/0006-chat-and-meet-built-here.md); its calls, and Meet, are in the next section.

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| C1 | Copilot ([design/copilot.md](design/copilot.md)): the module and its contracts, the agent provider `pi` on pi-agent-core with every model call through the models module ([decision 0041](decisions/0041-agent-runtime-pi.md)), the context protocol with a provider for sheets, profiles (`agent.md`) for the organization and the person, the AG-UI adapter; its models through A1 | W5, W6, W9, A1 | SAT-01 to SAT-05 | in progress. The recovered runtime, context, profiles and optional AG-UI adapter are in integration. Dual-database acceptance and the editor reference comparison are tracked in #27. |
| S1 | Sites without binding ([design/sites.md](design/sites.md)): projects, drafts, previews on a separate origin, releases, the bridge; static files; drafts from programs over MCP and the command line, proposals, publishing and restoring, publishing by programs only where allowed | W5, W6, W9 | SAT-06, SAT-12, SAT-14, SAT-18 | partially complete. Static project editing, isolated previews and versioned releases are implemented. Final acceptance and the Google Sites comparison remain ([#162](https://github.com/dream-num/open-workspace/pull/162)) |
| S2 | Sites bound to sheets, on the server ([decision 0005](decisions/0005-public-releases-only.md)): the `DataBinding` contract with stable references; seeing, writing and downloading the bound range as the visitor through the headless Univer; the list and the form that adds one record; a context provider for sites | S1, W8 | SAT-08, SAT-10, SAT-11, SAT-15 to SAT-17 | planned |
| S3 | Sites bound to sheets, in the browser: an engine joined to collaboration, live values and formulas, trying values without saving | S2, W8 | SAT-07 | planned |
| S4 | The company home: Admin › Sites, a Site owned by the organization in the workspace's own header and navigation, its audience and publishers, landing after sign-in | S1, W13, W15 | SAT-13 | planned |
| M1 | Chat ([plan](../modules/chat/PLAN.md)): verify Matrix with Tuwunel, then build the provider. Release threads, unread, Drive cards and uploads into Drive with a return from a file to its thread, and the organization's guests, first. Search, retention and meeting cards follow | W4, W5, W7 after the verification | AT-20; CAT-01 to CAT-33 of [the Chat requirements](requirements-chat.md) | in progress (`wp/m1-chat`). [M1.0](../modules/chat/VERIFICATION.md) exercised Workspace-controlled search on Matrix/Tuwunel. |

[Optional Chat integration pilots](../modules/chat/PLAN.md#optional-integration-pilots-after-the-first-release) follow the first release (CAT-50 to CAT-66). They use app and user grants and the existing worker for GitHub notifications, subscriptions and agent tasks from a thread.

## Models

From [design/models.md](design/models.md) and [decision 0018](decisions/0018-models.md): one `models` module calls every model, by use; an administrator connects providers, relays and the company's own model servers in Admin › Apps › AI models and assigns models per use, with fallbacks, policies and budgets; translation and an optional local model service build on it.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| A1 | The models module: `ModelService`, connections from presets with their sealed keys, test and model lists, capabilities, uses declared in manifests, defaults by kind, fallbacks, the Vercel AI SDK inside, the connections' queues, usage records, Admin › Apps › AI models | `modules/models` (its place is made), admin | W6, W14 | AI-01 to AI-03 | done on `wp/a1-models`, 2026-11-22: AI-01 to AI-03 pass in `apps/api/src/models.test.ts` (HTTP and MCP) and `tests/models.spec.ts` (Admin › Apps › AI models), against the stand-in provider of `tests/support/model-stub.mjs`. The pages are not yet compared with the Google Admin console; a call's task has to reach the server that asked once there are several ([modules/models](../modules/models/DESIGN.md#open)) |
| A2 | Policies and budgets: models allowed per organization, people choosing their own, where data may go by region and by private or outside, budgets and quotas, prompts kept for diagnosis | `modules/models`, region | A1, W4, W5, G9 | AI-04 to AI-06 | planned |
| A3 | Translation of Office files and visible Chat messages with the organization’s models and glossary | translation, office, models | A1, T1 | AI-07 | in progress. SQLite and PostgreSQL exercise a language model and the DeepL protocol with synthetic providers. The Office dialog opens a translated copy. The [M1 integration](https://github.com/dream-num/open-workspace/actions/runs/45089173140) passed the reader-only Chat action on both databases at desktop and phone sizes. Signed-in Google Docs and Chat measurements at both sizes remain open ([acceptance](../modules/translation/PLAN.md), [#34](https://github.com/dream-num/open-workspace/issues/34)). |
| A4 | Private models: the preset for model servers of the company's own, and the optional service `services/llm` on node-llama-cpp with its catalog | `modules/models`, `services/llm` | A1, N0 | AI-08 | planned |

## Voice input

From [the requirements on voice input](requirements-voice-input.md), [design/voice-input.md](design/voice-input.md) and [decision 0025](decisions/0025-voice-input.md): one voice input in client-core for every composer, speech recognition as uses of the models module streamed through the server, speaking that ends in sending, engines on the device where an administrator allows them.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| V1 | The shared voice input: the protocol, the models module's voice endpoint (sessions, the WebSocket, whole recordings), `streamTranscribe`, the OpenAI realtime and OpenAI-compatible engines, the voice settings, usage in seconds, the audit; `VoiceInput` with Send, Stop, Cancel, live text, the silence rule, the states and the shortcut | `platform/core`, `platform/client-core`, `modules/models` | A1, W14 | VAT-03, VAT-05 to VAT-08, VAT-10, VAT-12 to VAT-14, VAT-16, VAT-18 | partially complete. The versioned voice protocol and its validation are implemented. The service, engines, client, usage accounting and end-to-end acceptance remain ([#165](https://github.com/dream-num/open-workspace/pull/165)) |
| V2 | Copilot's voice input: the composer, spoken prompts marked, speaking during a run | `modules/copilot` | V1, C1 | VAT-01, VAT-02 | planned |
| V3 | Chat's voice input and voice messages: the composer, the microphone in place of Send on a phone, hold, slide and lock, encrypted rooms on the device only; recording, playing and transcripts | `modules/chat` | V1, M1 | VAT-04, VAT-09, VAT-11, VAT-15, VAT-17 | planned |
| V4 | Engines on the device: the Web Speech API on the device, the vendor's service behind its switch, the protocol described for the native apps | `platform/client-core`, `modules/models` | V1 | VAT-11 with a device engine | planned |
| V5 | P1: tidying transcripts, Copilot's answers read aloud | `modules/copilot`, `modules/models` | V1, A1 | Scenarios of its own | planned |

## Calls, Meet and meeting records

From [the requirements on calls, Meet and meeting records](requirements-rtc-meet.md) and [decision 0015](decisions/0015-calls-meetings-and-minutes.md), which replace package M2. By [decision 0016](decisions/0016-heavy-work-optional-and-queued.md), what is heavy is a service reached by URL: the media service (mediasoup) and the recorder (FFmpeg) are optional services under `services/`, speech recognition and minutes are uses of the models module (A1), outside services first, sherpa-onnx is the optional local speech service, and all heavy work waits in W14's queues. The native apps call on the published protocol. R1 makes the places of the four modules it adds: `rtc`, `recording`, `transcription` and `minutes`.

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| R1 | Contracts and permissions: the models and their schemas, the actions and roles, the settings, the four modules' places and their features | W4, W5, W6, W14 | RAT-12, RAT-36, and the checks of RAT-10 that need no media | done ([#159](https://github.com/dream-num/open-workspace/pull/159)). RAT-10 covers grant and media ownership checks without media. RAT-12 covers artifacts, service delegation and audit, and RAT-36 covers three feature combinations on both databases. |
| R2 | Calls and their interface: direct and group calls, ringing, several devices, Meet, call cards, the state machines; the interface that follows Google Meet; the phone part of the page | R1; M1 for calls in Chat; K2 for ringing | RAT-03 to RAT-05, RAT-07, RAT-08, RAT-33, RAT-34 | planned |
| R3 | Media and signaling: the optional media service `services/media`, the client, the internal RPC, negotiation, the ownership of media objects, the epoch | R1, with R2 | RAT-09, RAT-10, RAT-13, RAT-14 | planned |
| R4 | Network and recovery: TURN, the checks of a deployment, devices, disconnects and ICE restarts | R3 | RAT-06, RAT-11, RAT-16, RAT-17 | planned |
| R5 | Recording and playback: the optional recorder service `services/recorder`, separate tracks, the timeline, private storage and export, the recording queue | R3, R4, W7, W11, W14 | RAT-18 to RAT-22 | planned |
| R6 | Transcription and speakers: the use `transcription.speech` of the models module and the transcription queue first, the optional local speech service `services/speech` on sherpa-onnx as a private connection, revisions and time anchors, diarization | R5, W14, A1 | RAT-23, RAT-24, RAT-37 to RAT-39 | planned |
| R7 | Minutes and documents: structured summaries through the use `minutes.summary` of the models module, evidence, Docs and Markdown, a person's edits protected, the minutes queue | R6, W14, A1, T1 | RAT-25 to RAT-27 | planned |
| R8 | Platform integration: Admin and the environment, the API, MCP and events, automation, regions | R1, W7, G9 | RAT-01, RAT-02, RAT-28 | planned |
| R9 | Quality and production: the matrices of browsers, phones, networks and capacity, failures and recovery, the license inventory, the operations guide | R2 to R8, R10 | RAT-15, RAT-29, RAT-30, RAT-35 | planned |
| R10 | Calls in the native apps: the protocol published with its conformance kit, incoming calls through push on iOS and Android | R3, K1, K3 | RAT-31, RAT-32 | planned |

## Several machines

From [design/cluster.md](design/cluster.md) and [decision 0017](decisions/0017-several-machines.md): one package, several roles, a cluster on PostgreSQL with a standby, an S3-compatible store and Valkey, machines that join with a token over npm and systemd. One company's cluster comes first; Kubernetes and cells later. The scenarios `CL-…` are in the design.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| N0 | One machine, one command: the server published to npm with the built page inside; `npx @open-workspace/server` and `open-workspace start` with SQLite and a data directory, the secret key made, a link usable once for the first administrator; `service install` for systemd and launchd; `add media`, `recorder`, `speech`, `chat`; `upgrade`; `license set`; the container image published; later `cluster enable`, with N1 and N2 | apps, a new command-line package, the release workflow | The npm scope | CL-11; CL-13 with N1 and N2 | planned |
| N1 | Shared storage: `BlobStorage` with the data directory and an S3-compatible store, SeaweedFS and one cloud store tested; Drive's bytes and the Univer SDK's files and sheet blocks on it (`collaboration-file-blob-s3`, `collaboration-database-postgres-s3`). W11's storage part, brought forward | drive, connectors/storage, office | W3 | AT-14; uploads, conversions and editing the same on both stores | in progress. Directory and S3 storage, Drive and Office integration, migration and qualification ([#6](https://github.com/dream-num/open-workspace/issues/6)). |
| N2 | The cluster and joining: the roster of nodes, with their roles, addresses, load and heartbeats; the control connections of the optional services; `open-workspace init`, `token create`, `join`, `leave`, `node remove`, `status`, `service install`; the cluster's certificate authority and mutual TLS; the configuration each role needs and nothing more; the cluster's secret key, version and features in the database; Admin › Cluster | server-core, admin, the command-line package | W6, N0, N1 | CL-02, CL-03, CL-04, CL-08, CL-12 | planned |
| N3 | The bus on the Redis protocol through the `redis` client: one interface in server-core; invalidation of cached settings and permissions; presence; the live channel's fan-out; tested on Valkey, standalone and in cluster mode | server-core | N2 | CL-06 | planned |
| N4 | Collaboration on several nodes: the Univer SDK's pub/sub and session tickets from `@univerjs-pro/collaboration-cluster-redis`, consistent hashing on the unit id, background submissions published, the Univer license for several nodes | office, `apps/collab` | N3, W8 | CL-01, CL-06 | planned |
| N5 | Roles as processes: `api`, `collab` and `worker` started apart from one package; readiness false while a machine drains, then a clean stop; the `gateway` role, which routes from the roster with consistent hashing for collaboration; configurations printed from the roster for nginx and HAProxy | apps, server-core | N2, W14 | CL-01, CL-04, CL-09, CL-10, CL-12 | planned |
| N6 | The database for a cluster: locks per resource in place of the one advisory lock, keeping the transaction rules' tests; a bounded pool with no state between transactions; read replicas for reads that may be late; migrations in two releases with one version of skew; PostgreSQL with a standby, managed or Patroni, in the installation guide | database, every repository | N2 | CL-05, CL-07 | planned |
| N7 | Operations: metrics for Prometheus, structured logs with request ids, `open-workspace upgrade` one machine at a time, backup and restore of the database and the object store together, the operations guide | apps, guides | N2 to N6 | CL-05, CL-09; NFR-04 | planned |
| N8 | Kubernetes: a Helm chart with a deployment per role, autoscaling by the same signals | deployment | N7 | The CL scenarios on Kubernetes | planned |
| N9 | Cells: several clusters behind a global directory by organization, its routing and links, moving an organization between cells with G9 | region, apps | N7, G9 | Scenarios of its own | later |

## Clients: phones and apps of their own

From [design/clients.md](design/clients.md) and [decision 0013](decisions/0013-clients.md). The page has two form factors, and the iOS and Android apps are built in repositories of their own on the protocols below.

| Id | Package | Needs | Must pass | Status |
| --- | --- | --- | --- | --- |
| K1 | Sign-in for apps and programs: the workspace as an OAuth 2.1 authorization server, authorization code with PKCE for native apps (RFC 8252), refresh tokens, revocation, the client registration the apps use; MCP opened with accounts. Taken out of W9 | W3; W4 for the workspace in a token | An app signs in through the system browser and calls a capability with its token; a revoked token is refused; AT-13 for MCP | done on feat/six-products, 2026-11-21 ([decision 0023](decisions/0023-apps-sign-in-with-oauth.md)): `tests/apps.spec.ts` and `apps/api/src/apps.test.ts`. An app signs in through the browser and a program with a device code; a token taken back or an app blocked is refused at the next call |
| K2 | The live channel: one WebSocket per client carrying events in the published envelope, filtered by what the caller may read, resumed from the last event after a reconnect; across machines through the bus of N3 | W7, W5; N3 for several machines | A change made in one client reaches another within a second; an event the reader may not see never reaches it | done on `wp/k2-live-channel`, 2026-11-22 ([decision 0037](decisions/0037-live-channel.md)): `tests/live.spec.ts`, `apps/api/src/live.test.ts`, `platform/server-core/src/events/live.test.ts` and `websocket.test.ts`. A rename in one browser shows in another within a second, Grace's connection is sent nothing about a file she may not read, and a dropped connection resumes after its last event; across machines with N3 |
| K3 | Notifications and push: a module that renders a notification for each recipient in their language and zone and sends it through APNs and FCM, with VoIP pushes for calls on iOS and the phone makers' push services where Google's messaging is not available ([decision 0015](decisions/0015-calls-meetings-and-minutes.md)); devices register their tokens | K1, K2 | A mention reaches a phone that is closed; a revoked device gets nothing | in progress on #60; notification contract and optional delivery module restored, with closed-device, mute and revocation qualification in progress |
| K4 | Resumable uploads: a file in parts, each acknowledged with its offset | W11 | An upload broken off at half goes on from there | planned |
| K5 | The embedded editor for apps: the page's mobile editors opened in a WebView with a short-lived session for one file (MOD-02) | W10, K1 | An app opens, edits and saves a document without a browser session | planned |
| MW1 | Drive and the home pages on a phone, after Google's mobile web: search at the top, the list, the new button, the drawer | | The end-to-end tests at a phone's size | in progress. Drive and the Office home pages have phone navigation, search, a list and New. The signed-in Google phone comparison remains open in [#63](https://github.com/dream-num/open-workspace/issues/63). |
| MW2 | What Univer adds for phones: each feature left out on a phone ([design/clients.md](design/clients.md#1-form-factors-in-the-page)) and the PDF editor, as a Univer release brings their mobile parts | | The same tests with the feature in place | planned |

The editors already open on a phone in Univer's mobile interface, all but PDF; that is part of the scaffold above.

## Programs and agents

From [the requirements on every app for programs and agents](requirements-agent-friendly.md) and [decision 0028](decisions/0028-every-app-for-programs-and-agents.md): what a person can do in any app, a program does through the HTTP API, an agent through MCP, a terminal through the command line and a flow as a step; every change is an event outside programs can follow. These packages build what all apps share; each app's own capabilities and events come with its packages.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| X1 | Outside subscriptions: subscribing an address to event types narrowed by a resource; deliveries on the queues as CloudEvents signed by Standard Webhooks, access checked before each attempt, retries, a log, a test delivery, a cursor to read what was missed; task events as callbacks | `platform/server-core`, `apps/worker` | W7, W14, K1 | AGT-03, AGT-04, AGT-06's callback | done, 2026-11-22 ([decision 0038](decisions/0038-outside-subscriptions.md)): `workspace.subscription.*`, `workspace.delivery.list` and `workspace.event.list`; CloudEvents signed by Standard Webhooks on the queue `events.outside`, the owner's grant or role and read access asked before each attempt, retries with `Retry-After`, pausing that tells the owner, the log, the test delivery, the cursor over 7 to 15 days, public addresses only, and task events as callbacks. AGT-03, AGT-04 and AGT-06's callback pass over HTTP and MCP in `platform/server-core/src/subscriptions/service.test.ts`, `apps/api/src/subscriptions.test.ts` and `tests/subscriptions.spec.ts`; the PDF export itself is T1's and G6's |
| X2 | The command line from the catalog: a command per capability, JSON in and out, exit codes from the standard errors, paging, `--wait`, `events tail`; the hand-made commands for files, sites and mail; working in a workspace of one's own | `apps/cli` | W9 | AGT-06's command, AGT-07 | done on feat/six-products, 2026-11-21: the commands are made from the catalog with `--help`, `--table`, `--wait` and exit codes by the kind of refusal, files go up and down, `events tail` reads the organization's events, and a workspace of one's own needs no login (`apps/cli/src/cli.test.ts`, `tests/cli.spec.ts`). Paging waits for capabilities that page; `sites` and `mail` commands come with their modules |
| X3 | The published description and client: OpenAPI with every capability's errors and examples, published with each release; a TypeScript client generated from it on the public registry | `protocols/http`, a new client package | W2 | AGT-09 | in progress in [#127](https://github.com/dream-num/open-workspace/pull/127) and [#131](https://github.com/dream-num/open-workspace/pull/131). The running OpenAPI document generates the typed [client](../packages/client/README.md). CI packs it with that document and passes AGT-09 on SQLite and PostgreSQL. Attaching the artifact to a release and publishing on npm remain with the release owner. |
| X4 | The check and the annotations: `pnpm check` refuses a capability without a schema, a description or a reason for a channel it leaves out, and an event without a schema; MCP tools annotated from each capability's effect and idempotency | `scripts`, `protocols/mcp` | W2, W7 | AGT-01 | done on `wp/x4-capability-check`, 2026-11-22: `pnpm check` refuses a capability without schemas, a description of at least 80 characters, its effect, idempotency and reach, or a reason for each of HTTP, MCP, the command line and flows it leaves out, and an event without a schema (`scripts/capabilities.mjs`, its tests in `scripts/capabilities.test.mjs`); every MCP tool carries the four annotations of its capability; AGT-01 through HTTP and MCP (`apps/api/src/catalog.test.ts`, `tests/programs.spec.ts`) |
| X5 | The developer page in Admin: the catalog of capabilities and events, the organization's apps with their grants, subscriptions with their deliveries | `modules/admin` | X1 | AGT-01, AGT-08 | in progress on `wp/x5-admin-catalog`. [Developer tools](ui/admin.md#developer-tools-x5) shows capability and event definitions, organization app grants with revocation, and subscription and delivery controls. [The Mail-off scenario](https://github.com/dream-num/open-workspace/actions/runs/45081726262/job/137391167979) passed with the saved Mail implementation on SQLite and PostgreSQL, including Admin, MCP, the command, native route, queued flow and pending webhook. The Google Cloud API Library layout comparison at both required viewport sizes remains open |
| X7 | Ways in for agents ([decision 0035](decisions/0035-ways-in-for-agents.md)): toolsets on MCP with `core` by default; server instructions and skills versioned with the server, `open-workspace skills get`; the "Connect an AI assistant" page; `hint`, `retryable` and `retryAfter` on every error; results cut with a cursor and binaries as addresses | `protocols/mcp`, `apps/cli`, `platform/core`, identity | X4, K1 | AGT-12 to AGT-16 | done. AGT-12–16 passed with OAuth, MCP and the source-installed CLI on SQLite and PostgreSQL. [Acceptance and handoff](https://github.com/dream-num/open-workspace/issues/69) and [implementation](https://github.com/dream-num/open-workspace/pull/208). |
| X6 | Outside connections for flows: an administrator authorizes each outside service with its proof, operations, users, the data it may receive and whether first use needs approval; steps that call through a connection and wait for a signed callback; approvals by policy | `modules/automation`, admin | X1, F1 | AGT-10, AGT-11 | planned |

## Mail

From [the requirements on Mail](requirements-mail.md) and [decision 0027](decisions/0027-mail-providers-and-stalwart.md): one contract with four providers from the first phase, a self-hosted Stalwart instance for each organization reached over JMAP, Gmail, Microsoft 365 and any server by IMAP and SMTP; Web Mail following Gmail. Stalwart is upstream's release, run apart and never shipped inside the workspace.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| E1 | The contract with its providers' abilities; Stalwart over JMAP and its management interface; settings and secrets; `open-workspace add mail --test` with Alice and Bob on macOS ARM64; Admin › Apps › Mail | `modules/mail`, the command-line package | W4, W5, W6, W14, N0 | MAT-01 | planned |
| E2 | Web Mail; sending once; the menu of mailboxes; shared mailboxes on Stalwart; finding mail by sender, recipient, subject, body, dates and attachments together (MAIL-027) | `modules/mail` | E1 | MAT-02, MAT-04's switching, MAT-15 with E8 | planned |
| E3 | Gmail, Microsoft 365 and IMAP with SMTP, with the organization's applications and sealed bindings | `modules/mail` | E2 | MAT-06 to MAT-08 | planned |
| E4 | Delivery tracking per recipient; `.eml` and `.msg`; sheet cards with the latest thumbnail, opening in a new tab; cleaning HTML and remote content through the workspace | `modules/mail`, drive | E2 | MAT-03, MAT-04, MAT-09, MAT-10 | planned |
| E5 | A company's deployment: PostgreSQL, the container, mail on the internet, operations, backup and restore | `modules/mail`, guides | E1 to E4 | MAT-05 | planned |
| E6 | Handing a leaver's mailbox over; bulk management | `modules/mail` | E5 | MAT-20, MAT-21 | later |
| E7 | End-to-end encrypted and password-protected mail, privacy aliases, encrypted file sharing | `modules/mail` | E5 | MAT-22 | later |
| E8 | Bringing old mail in (MAIL-100 to MAIL-107, [decision 0046](decisions/0046-old-mail-brought-in-with-vandelay.md)): Vandelay proved on a pinned release, run apart in `services/mail-import`; Admin › Apps › Mail › Bring mail in; the import as a task with counts per folder, failures without content, runs again without copying twice, the source only read; the switch over MX with E5; the credential and the working copy erased at the end | `modules/mail`, `services/mail-import` | E2, W14; E5 for the switch on the internet | MAT-11 to MAT-15 | planned |

## Calendar and to-dos

From [the requirements on the calendar and to-dos](requirements-calendar-todos.md) and [decision 0029](decisions/0029-calendar-and-todos.md): calendars, events and to-dos in the workspace's own database; to-dos as the module `todos`, shown as Tasks beside the calendar in Open Calendar; action items from minutes waiting for their owner; agents taking the to-dos over after the first release. Connections to CalDAV, Google and Microsoft come later as providers.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| L1 | The calendar on its own store: calendars and events in the workspace database, the week, day and month grid following Google Calendar, creating and changing events, free and busy, the `calendar.*` capabilities and events (COM-07) | `modules/calendar`, `platform/database` | W5, W7, G4 | AT-36, GAT-14 to GAT-17 | planned |
| L2 | To-dos: the module `todos` and its place, lists, to-dos with a source, a due date with or without a time and a planned time, repeating to-dos, steps, related members and assigning with @; the Calendar and Tasks switch; the Due mark and the planned block in the grid; done in one view done in the other through the live channel; the port for busy time; the capabilities, events and commands (CAL-001 to CAL-007, CAL-020 to CAL-032) | `modules/todos`, `modules/calendar`, `platform/server-core` for the port | L1, K2, PE1 | LAT-01 with a to-do made by hand, LAT-02 to LAT-06, LAT-09 to LAT-17 | planned |
| L3 | Pending to-dos from minutes: each action item proposed once to its owner or the organizer, confirmed, edited, given to someone or dismissed; the link back to the minutes at the action item (CAL-010 to CAL-013) | `modules/todos`, minutes | L2, R7 | LAT-01 from minutes, LAT-07, LAT-08 | planned |
| L4 | The Workspace Agent takes the to-dos over: doing a to-do as an agent task, managing the list within its autonomy, confirming by rule (CAL-040 to CAL-042) | `modules/todos`, `modules/copilot` | L2, WA2 | LAT-20 to LAT-22 | later |

## Flows

From [the requirements on Flows](requirements-flows.md), [design/automation.md](design/automation.md) and [decision 0034](decisions/0034-flows.md): an app after Google Workspace Studio, flows drawn as a flowchart from a definition verified before it runs, a durable engine of the workspace's own with Temporal's semantics. W7 built the first starter and step.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| F1 | The Flows app: the launcher entry and the panel in every app, Discover, My flows, Activity; the flow as a file with versions; the flowchart editor by insertion; Check if, branches and loops; the checks before turning on; test runs; run history; failures people can act on; the Admin page | `modules/automation` with its client, drive | W5, W7, W14 | FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12 | in progress. The file-backed runtime, editor, Activity and Admin page are implemented. W7 configurations and run history migrate on both databases. Live Workspace Studio measurements remain open in [the interface record](ui/flows.md). |
| F2 | Describing a flow in words; AI steps, Decide among them; templates; running from Copilot with @ | `modules/automation` | F1, A1 | FAT-02, FAT-07, FAT-09, FAT-10 | planned |
| F3 | Durable runs: waits, approvals, schedules with G4's zones, resuming from a failed step; organization flows with service principals | `modules/automation` | F1, G4 | Scenarios of its own for EVT-04 | planned |
| F4 | Starters and steps from smart tables; outside connections and callbacks (X6); agents over A2A | `modules/automation` | F3, X1 | AGT-10, AGT-11 | planned |

## People and mentions

From [the requirements on people and mentions](requirements-people-and-mentions.md) and [decision 0030](decisions/0030-people-and-mentions.md): one directory, one person card and one @ picker that every app uses, as it uses authorization.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| PE1 | The directory as capabilities, with who may find whom and search by readings; `MentionRef` in the core; `PeoplePicker`, the @ behavior and `PersonCard` in the client core; mention events told once through notifications; Chat, to-dos, comments and Mail's compose as its first users | `modules/organization`, `platform/core`, `platform/client-core` | W4, W5, G5; K3 for notifications | PAT-01 to PAT-09 | planned |

## Knowledge

From [the requirements on the organization's knowledge](requirements-knowledge.md) and [decision 0031](decisions/0031-knowledge.md): one index of the workspace's content, a knowledge graph with provenance on a core ontology the modules extend, both in the workspace's database and cut to the caller's access at every query; agents explore it over MCP like any capability. KG1 makes the place of the module `knowledge`.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| KG1 | The content index: the module and its place, passages from every module through a port in the core and their events, words cut by `Intl.Segmenter`, full text and vectors on both databases (FTS5 and sqlite-vec, `tsvector` and pgvector), access checked at query time, removal and the organization's switches, `knowledge.search` and `knowledge.passage.get` on every channel, the use `knowledge.embedding` | `modules/knowledge`, `platform/database`, `platform/core` for the port | W5, W7, W14, A1 | KAT-01 to KAT-05, KAT-08 to KAT-10 | in progress. [Drive and Office indexing](https://github.com/dream-num/open-workspace/pull/241) and private embedding qualification are in review. Remaining scenarios and scale qualification are tracked in [#86](https://github.com/dream-num/open-workspace/issues/86). |
| KG2 | The graph and the ontology: the core ontology in the core, modules' declarations in their manifests, entities and relations from modules' facts with provenance and their access rule, `knowledge.entity.*` and `knowledge.ontology.describe`, answers with sources through `knowledge.answer` | `modules/knowledge`, `platform/core` | KG1 | KAT-03, KAT-06 | planned |
| KG3 | Drawn by a model: `knowledge.extract` into declared types, topics, the organization's own types, people and what they know with their controls; an optional outside search engine under `services/` | `modules/knowledge`, admin | KG2, A2 | KAT-07; scenarios of its own for KNO-012 and KNO-023 | later |

## The Workspace Agent

From [the requirements on the Workspace Agent](requirements-workspace-agent.md) and [decision 0032](decisions/0032-workspace-agent.md): each person's own agent, named and with a face, the one they talk to in Copilot and the one that works on its own, with an account bound to them, proactive by default, acting directly on what affects only its person and asking about the rest, within levels the organization can override.

| Id | Package | Area | Needs | Must pass | Status |
| --- | --- | --- | --- | --- | --- |
| WA1 | The agent's identity: the principal kind `agent` bound to its member, its access as the intersection with its person's; name, persona and picture, the pictures robots and creatures drawn from CC0 styles with a seed of its own, or uploaded ([decision 0043](decisions/0043-agent-faces-and-names.md)); memory; its rules at four levels, deployment, organization, group and person, the strictest winning, with their explanation ([decision 0042](decisions/0042-agent-permissions.md)); Admin › Apps › Workspace Agent | `modules/copilot`, `modules/identity`, `modules/authorization`, admin | C1, W4, W5, W6, W16 | WAT-01, WAT-05, WAT-09, WAT-22 to WAT-27 | planned |
| WA2 | Proactive runs: wakes by schedule in working hours and by events, rules before the fast model before the main one, the use `copilot.autonomous`, proposals, the activity list with undo, the daily budget, the stop; conversation and background at once, conversations first; wakes spread and bursts taken together; the Agent page with its outputs and failures people can act on; capabilities and events; the load test of WSA-054 | `modules/copilot` | WA1, W14, A2, K2 | WAT-02, WAT-10 to WAT-13, WAT-18 to WAT-21 | planned |
| WA3 | The routines: reminders, the calendar, a context document before meetings and to-dos, after meetings, daily and weekly reports, following up from chat and mail; what many agents need made once for the organization | `modules/copilot` | WA2, L2, L3, M1, E2, KG1 | WAT-03, WAT-04, WAT-06 to WAT-08, WAT-17 | planned |
| WA4 | The agent and flows ([decision 0033](decisions/0033-flows-and-the-agent.md)): the agent starter, deciding when a flow runs from what it watches; the agent step; flows the agent proposes; approvals answered by rule | `modules/copilot`, `modules/automation` | WA2, F3 | WAT-14 to WAT-16 | planned |
| WA5 | The organization's own agent (WSA-005): a service account with a name, a face and a persona its administrators set; in shared spaces, Chat channels and the company home; only the grants its administrators give it; rules from the deployment and the organization | `modules/copilot`, `modules/identity`, admin | WA2, M1, S4 | WAT-28 | later |

## Phase P1: connecting a company

Not ordered yet. Each becomes a package when a customer need fixes its scope.

- SCIM for members, groups and their lifecycle (ID-06); company sign-in policy (ID-07).
- Authorization for third-party applications; remote applications with their own origin (EXT-07).
- Nextcloud write-back, both entries, conflict handling and visible save states (NC-02 to NC-07).
- Outside drives through `DriveProvider`; an existing NAS share read-only or by import (NAS-02, NAS-04).
- Contacts: its contract and a first provider, connecting to what the customer has (COM-06). The calendar's connections to CalDAV, Google and Microsoft follow its packages above (L1 to L4); Mail has its own packages above.
- Company policy extensions (AUTH-12).
- Sites, later part: grants on a binding for visitors without access to the source (SAT-09), anonymous sites, data snapshots, and builds once an isolated runtime exists.
- Permissions, second part ([design/permissions.md](design/permissions.md)): links for anyone with password and expiry, access that ends on a date, access requests, who opened a file, a watermark with the reader's name, protected parts inside a document, classification and approval policy (AUTH-12).
- Worktree as an option (WT-03, WT-04).
- Collaboration across several instances (DOC-06); upgrades without loss (NFR-08).
- Image editor and video editor as modules: a resource type, an opener and an editor in the editor shell; a media module on the worker for transcoding and export.
- MCP resources and prompts (MCP-07).

## Phase P2: on demand

SMB and NFS with their own permission models; self-hosted chat and meetings beyond this project's own (COM-05); CMIS and WOPI; a dedicated search or authorization service; complex workflows; high availability across regions.

## What every package must satisfy

The rules in [AGENTS.md](../AGENTS.md#done-means), plus:

- It names the requirement ids it implements, and the acceptance scenarios in its row pass as tests.
- [architecture.md](architecture.md) is updated in the same package: the "Today" paragraph of each section it touches and the coverage table.
- A choice that had real alternatives gets a record in [decisions/](decisions/).
- Where its requirements state figures (latency, scale, throughput), a load test in `tests/perf` proves them and runs before each release.
