# Repository guide

For the people and the AI agents who work in this repository. Read this first, then the document for the part you are about to change. `CLAUDE.md` only points here.

## What is being built

Open Workspace: a workspace platform that modules plug into, self-hostable. The first set of modules is Drive, the Office editors built on the Univer SDK, and access for AI agents through MCP. [docs/requirements.md](docs/requirements.md) says what it must do, [docs/architecture.md](docs/architecture.md) how it is built and where the code stands, and [docs/README.md](docs/README.md) lists every document.

The code is on its way to that architecture. Until a work package moves a part, the layout below is the one to follow.

## Map

The repository is divided into parts. A part is a directory with three documents: `README.md` says what it owns, offers and depends on, where it stands and which rules hold there; `DESIGN.md` is its technical design; `PLAN.md` is its implementation plan, step by step. **Before changing a part, read all three.** Most parts hold only their plan so far: until a work package moves the code, the code is where "Layout of today's code" below says.

| Area | Holds | Its own rules |
| --- | --- | --- |
| `docs/` | The documents about the whole: requirements, architecture, designs, decisions, roadmap | [docs/README.md](docs/README.md) |
| `platform/` | What everything is built on | [platform/AGENTS.md](platform/AGENTS.md) |
| `modules/` | One directory per module: its contracts, its server side and its client side | [modules/AGENTS.md](modules/AGENTS.md) |
| `protocols/` | Adapters that offer capabilities over one protocol | [protocols/AGENTS.md](protocols/AGENTS.md) |
| `connectors/` | Providers for systems outside the workspace | [connectors/AGENTS.md](connectors/AGENTS.md) |
| `engines/` | Rust engines behind TypeScript interfaces | [engines/AGENTS.md](engines/AGENTS.md) |
| `interfaces/` | Interface packs: how the workspace looks and where its commands sit | [interfaces/AGENTS.md](interfaces/AGENTS.md) |
| `apps/` | Entry points that put packages together | [apps/AGENTS.md](apps/AGENTS.md) |

An area's `AGENTS.md` says only what differs there. The one nearest to the file you change applies together with this one. Claude Code reads `CLAUDE.md`, which in each of these places only points to the `AGENTS.md` beside it.

| Part | Is | Work packages |
| --- | --- | --- |
| [`platform/core`](platform/core/README.md) | What every part shares and nothing more: the models two parts need to talk to each other, each with a runtime schema | W1, W2, G1 |
| [`platform/server-core`](platform/server-core/README.md) | What runs modules on the server: dependency injection, the module lifecycle, the registries, the execution pipeline, configuration, the outbox and the audit record | W2, W3, W6, W7, W14, N2, N3, G2, EN3 |
| [`platform/client-core`](platform/client-core/README.md) | What every client is built from: the API client, the contribution points, the shell, the editor shell, the interface components and the texts | W1, U2, W10, G3, G5, PE1 |
| [`platform/intl`](platform/intl/README.md) | Messages, language negotiation, formats, time with an injectable clock, graphemes and collation, for both sides | G1, G3, G4, G5 |
| [`platform/database`](platform/database/README.md) | The two supported databases and everything that is SQL: connections, the migration runner, each module's repository implementations, and the tests that hold the two together | D1, N6, EN3 |
| [`modules/identity`](modules/identity/README.md) | Who is calling: accounts, sign-in, sessions and program tokens. Manages chat platform installations, bot credentials and outbound delivery, with setup in Admin | W4, W9, EN1, EN2, AP8 |
| [`modules/organization`](modules/organization/README.md) | Workspaces and who belongs to them: organizations, members, groups, invitations, guests and the organization's roles; the directory every app finds people in | W4, W16, PE1 |
| [`modules/authorization`](modules/authorization/README.md) | The one place that answers whether someone may do something to a resource, for every module | W5, W8, EN1, EN2 |
| [`modules/localization`](modules/localization/README.md) | Which language, format region and time zone apply and why; language packs, their overrides and publishing | G2, G3 |
| [`modules/region`](modules/region/README.md) | Where an organization's data lives and may go: regions, residency, the checks, moving an organization | G9 |
| [`modules/admin`](modules/admin/README.md) | Administration as an API, with an interface on top that can be replaced | W6, W13, G2, G9, EN1 to EN3 |
| [`modules/automation`](modules/automation/README.md) | Flows across modules and the Flows app, and later Workspace Script | W7, F1 to F4, G4, WA4 |
| [`modules/drive`](modules/drive/README.md) | The catalog of files: names, folders, Drives, lifecycle, versions and sharing, and the place every resource type is found | W4, W5, W8, W11, W13, G5, EN1, EN2 |
| [`modules/office`](modules/office/README.md) | The editors built on Univer, the headless Univer on the server, collaboration, and import and export | T1, W5, W8, W12, G6, EN1, EN2 |
| [`modules/copilot`](modules/copilot/README.md) | The workspace's own assistant in the client and each person's Workspace Agent: context from applications, an agent runtime behind a provider, tasks done as the person's agent, proactive work | C1, G8, WA1 to WA5 |
| [`modules/models`](modules/models/README.md) | The only place that calls a model: connections, models, the uses modules declare, policies, budgets and usage, Admin › Apps › AI models | A1, A2, A4 |
| [`modules/workbench`](modules/workbench/README.md) | Optional personal workspace overview and configurable organization start page | HP1 |
| [`modules/projects`](modules/projects/README.md) | Projects, participants, communication, retained materials, schedules, approvals, reports, outcome records and review | BP73 to BP93 |
| [`modules/sites`](modules/sites/README.md) | Pages an agent writes as HTML, with drafts, previews and releases, optionally bound to sheets | S1, S2, S3, G8 |
| [`modules/chat`](modules/chat/README.md) | People writing to people: rooms, direct conversations, messages, notifications | M1, G7 |
| [`modules/meet`](modules/meet/README.md) | Meetings with audio, video and screen sharing, on the shared calls of `rtc` | R2, G7 |
| [`modules/mail`](modules/mail/README.md) | A person's mail, connected to the mailbox they already have | E1 to E8, G7 |
| [`modules/contacts`](modules/contacts/README.md) | People one can reach, kept apart from the members of the organization | P1, G7 |
| [`modules/calendar`](modules/calendar/README.md) | Calendars, events, free and busy, invitations, and the switch to their to-dos | L1, L2, G4, G7 |
| [`modules/media`](modules/media/README.md) | An image editor and a video editor, as ordinary apps that make files | P1 |
| [`protocols/http`](protocols/http/README.md) | Capabilities as routes, described by OpenAPI | W2 |
| [`protocols/mcp`](protocols/mcp/README.md) | Capabilities as tools for assistants and programs, at one endpoint | W2, W9, X7 |
| [`protocols/ag-ui`](protocols/ag-ui/README.md) | Copilot's run, tool, state and feedback events mapped to AG-UI | C1 |
| [`connectors/storage`](connectors/storage/README.md) | Where bytes are kept: a directory the application owns, or an S3-compatible store | N1, W11 |
| [`connectors/nextcloud`](connectors/nextcloud/README.md) | Nextcloud as a source of files and as a host that opens the editor | W11 |
| [`connectors/slack`](connectors/slack/README.md) | Signed Slack mentions, request builders for thread replies and task progress, and the Slack app manifest | AP8 |
| [`connectors/feishu`](connectors/feishu/README.md) | Feishu and Lark as chat platforms: signed and encrypted message events, replies where the message was, the credentials an installation declares | AP9 |
| [`connectors/dingtalk`](connectors/dingtalk/README.md) | DingTalk as a chat platform: robot messages in HTTP mode with their signed time, the speaker's membership of a group asked before a hand-over, replies and private messages as the robot, the credentials an installation declares | AP10 |
| [`connectors/wecom`](connectors/wecom/README.md) | WeCom (Enterprise WeChat) as a chat platform: signed and AES-256-CBC encrypted `GET` `echostr` verification and `POST` XML messages, replies via `message/send` and `appchat/send` with cached `access_token`, the credentials an installation declares | AP11 |
| [`connectors/discord`](connectors/discord/README.md) | Discord as a chat platform: mentions and direct messages over the Gateway the workers keep open, replies through its REST API, the credentials an installation declares | BR6 |
| [`connectors/teams`](connectors/teams/README.md) | Microsoft Teams as a chat platform: Bot Framework activities with their signed token, replies and private messages through the Bot Connector, the credentials an installation declares | BR4 |
| [`connectors/google-chat`](connectors/google-chat/README.md) | Google Chat as a chat platform: interaction events Google signs, replies and private messages through the Chat API as the app, the credentials an installation declares | BR5 |
| [`connectors/chat-webhooks`](connectors/chat-webhooks/README.md) | Each chat platform's incoming webhook: the addresses each platform gives, the post of a text, and the platform's answer read as a reason | BR2 |
| [`apps/web`](apps/web/README.md) | The default client: one composition of client packages | W1, W10 |
| [`apps/api`](apps/api/README.md) | The process that serves the HTTP API and the MCP endpoint | W1, W3, N2, N5 |
| [`apps/collab`](apps/collab/README.md) | Document sessions, the order of changes, and their persistence | W8, N4 |
| [`apps/worker`](apps/worker/README.md) | Long work off the API: delivery of events, import and export, covers, model calls | W7, W14, N5 |
| [`apps/cli`](apps/cli/README.md) | The workspace from a terminal, over the HTTP API | W9, X2, X7, EN3 |
| [`engines`](engines/README.md) | What costs performance, in Rust | The first Rust engine's package |
| [`interfaces`](interfaces/README.md) | Tokens, skin, arrangement and frames as packs that can be exchanged; `google` is the default | U1 to U4 |

## Where the code is

Every part with code is a workspace package named `@open-workspace/<name>`, listed in `pnpm-workspace.yaml`. A package reaches another only through a dependency its `package.json` declares and a subpath the other's `exports` lists; a relative import never leaves its package.

| Package | Folder | May depend on | Holds |
| --- | --- | --- | --- |
| `core` | `platform/core/` | nothing | Routes and types between page and server, and the file catalog's rules. Types, constants and pure functions only |
| `intl` | `platform/intl/` | core | Language negotiation, the localization context, formats, later messages, time and text. No interface framework |
| `client-core` | `platform/client-core/` | core, intl | File model, storage, routing, shell, editor shell, interface components |
| `<module>-client` | `modules/<module>/client/` | client-core, core, intl | A manifest plus the app's own pages and editors |
| `web` | `apps/web/` | the client packages | The page. `src/apps/modules.ts` lists the installed apps and `src/apps/admin.ts` the Admin pages; `pnpm modules` writes both from the packages' package.json files and the chosen features, and neither is committed |
| `server-core` | `platform/server-core/` | core, intl | Settings, identity, the module contract, ports between modules |
| `<module>-server` | `modules/<module>/server/` | server-core, core, intl | Its routes, tools and state |
| `protocol-<name>` | `protocols/<name>/` | server-core, core, intl | One protocol's way in: today the MCP endpoint |
| `database` | `platform/database/` | server-core, core, intl, the module servers' repository interfaces | All SQL and the migrations |
| `api` | `apps/api/` | the server packages | The workspace server. `src/modules.ts` lists the modules' server sides, written by `pnpm modules` and not committed; `src/server.ts` puts the server together and `src/main.ts` only starts it |

`scripts/boundaries.mjs` checks this in `pnpm check`: the declared dependencies against the table, no cycles, no client package depending on a server package or the other way round, no module depending on another module, and every import against the declarations and the exports. Its own tests are in `scripts/boundaries.test.mjs`. What two modules both need goes into a core. Do not work around the check.

Third-party dependencies are declared once, in the root `package.json`, so that every package uses the same copy of Univer and React. A package that adds or removes one changes that file and the lockfile, which are shared files.

Guides: [adding apps, modules and tools](docs/guides/extending.md), [accounts](docs/guides/accounts.md), [MCP](docs/guides/mcp.md). The default client's reference is in [docs/ui/](docs/ui/README.md).

## Commands

| Command | Does | Run it |
| --- | --- | --- |
| `pnpm dev` | Starts the workspace server and the page together | While developing |
| `pnpm check` | Type-checks page and server, checks the dependencies between packages, that every capability and event is described for programs (`scripts/capabilities.mjs`), the document links and the licenses of what is installed | After every change; it takes seconds |
| `pnpm test:unit` | The server's own tests (`*.test.ts` next to the code), by Node's test runner, without a browser | After changing server code; it takes a second |
| `pnpm build` | Production build; ends by checking the size of the first script (budget 100 KB gzip) | After changing page code |
| `pnpm test:e2e` | End-to-end tests on the production build with the installed Chrome. One file per part of the product in `tests/`, and what they share in `tests/support/workspace.ts` | Before handing over |
| `pnpm verify` | The four above, in order | Before handing over; it must pass |
| `pnpm new:module <id>` | Makes a module's place: its plan when it has none, its server side and its app, registered ([extending](docs/guides/extending.md#registering-a-module)) | When a module starts |
| `pnpm modules` | Writes the lists of modules and Admin pages from each package's `openWorkspace` field and this copy's features. The lists are not committed, and `pnpm install`, `check`, `dev`, `build` and `serve` write them too | After adding or removing a module's package |
| `pnpm features` | Chooses the features this copy installs; the first `pnpm install` asks the same. Core ones cannot be left out. Kept in `workspace.features.json`, which git ignores | When a copy should leave features out |

`pnpm server` is a command of pnpm itself and runs no script. `pnpm serve` starts the server alone.

## Done means

A piece of work is done when all of these hold:

1. `pnpm verify` passes. What could not be run (no Chrome, for example) is named in the handover, not reported as passing.
2. New behavior a person can see has an end-to-end test. A new server route or tool has a test.
3. What a person can do in it, a program can do: each action is a capability served over HTTP, MCP, the command line and flows, each change is a declared event, and both are tested through HTTP and MCP. A channel left out names its reason in the capability ([requirements-agent-friendly.md](docs/requirements-agent-friendly.md)).
4. A change to the default client was compared with the Google product it follows ([docs/ui/references.md](docs/ui/references.md) names it and says how): sizes, colors and spacing are measured values, recorded in [docs/ui/](docs/ui/README.md). What the SDK cannot do is shown disabled with the reason, never faked.
5. The documents are right again, by the rules in [docs/README.md](docs/README.md): the guide that lists apps, modules or tools, the "Today" paragraph and coverage table of the architecture, a decision record for a choice that had alternatives.
6. The work names the requirement ids it implements, and the acceptance scenarios of its work package pass as tests.
7. The handover is written (see below).

## Rules

- **TypeScript only.** Page, server and scripts. Where native speed is needed, follow [decision 0001](docs/decisions/0001-stack.md); do not start a service in another language.
- **Node runs the server code as it is** (`--experimental-strip-types`): no `enum`, no parameter properties, no namespaces, no decorators; type imports use `import type`; relative imports end in `.ts`.
- **The first script carries manifests only.** Heavy things (editors, the SDK, large libraries) load with `import()`. The size check stops what breaks this.
- **Univer SDK.** All `@univerjs/*`, `@univerjs-pro/*` and `@univer-cli/*` packages are pinned to one exact version. Use the installed type declarations and [dream-num/skills](https://github.com/dream-num/skills) for the API; do not write it from memory. The SDK appears only in `modules/office/client` and in the server modules that need it.
- **Every way into the server asks who is calling.** Routes use `allow("read")` or `allow("write")`; tools declare a `scope`. Do not write a route around identity.
- **One authorization service.** New subjects, admin privileges and resource roles join the one authorization service. A module never keeps a permission model of its own. Approvals' record visibility, forms' respondents, data nodes and departments are registered there ([decision 0076](docs/decisions/0076-roles-approvals-forms-learning-data.md)).
- **A module serves the page and programs from one implementation.** The page calls routes, programs call tools, both run the same code under the same rules.
- **A module owns its data.** It declares a repository interface; SQL lives in `platform/database/src`. Another module reaches the data through a port in the core, never through the database.
- **The server runs no code a client sends** ([decision 0002](docs/decisions/0002-document-tools.md)).
- **Texts.** The [i18n rules](#required-i18n-structure) apply to every change that adds or edits user-visible text, including content generated outside the client. Code comments are English and say why. Documents are English.
- **English everywhere else.** The project is international: documents, code, comments, examples, test names and commit messages are English. Another language appears only as a translation (message catalogs, a manifest's `translations`, a script's own table of messages), as a language's name in that language in the list of languages, and as test data that checks that language; a range of characters in code is written with `\u` escapes. A document that repeats another in a second language is not kept.
- **Icons** are Material Symbols: add the name to the map in `scripts/icons.mjs` and run it. Do not redraw Google's trademarks.
- **Dependencies** need a reason, given in the commit message, and a license the rule allows: nothing that forbids commercial use or is only source-available, no GPL, AGPL or LGPL in the workspace's code, Univer apart ([decision 0019](docs/decisions/0019-licenses.md)). `pnpm check` refuses the rest; add the dependency to [docs/licenses.md](docs/licenses.md). Use what the platform has before adding. Use public releases except for published, exactly pinned Univer Insiders during SDK integration ([decision 0005](docs/decisions/0005-public-releases-only.md)). What costs performance is a Rust engine behind a TypeScript interface ([decision 0006](docs/decisions/0006-chat-and-meet-built-here.md)). What is heavy, a model, a media engine, a recorder, a headless browser, is never part of the main install: it is a service reached by URL, an outside one first or an optional one under `services/`, and its work waits in a queue ([decision 0016](docs/decisions/0016-heavy-work-optional-and-queued.md)).
- **Settings** are read in `platform/server-core/src/config.ts` and nowhere else, and start with `WORKSPACE_`.
- **Secrets.** Client secrets and a deployment's own license keys live in `.env.local` only: never committed, printed, logged or written into a document. One thing is committed by permission: the Univer development license in `platform/core/src/license.ts` and `platform/server-core/src/license.ts` ([decision 0007](docs/decisions/0007-development-license.md)). `pnpm license:sync` writes those two files and nobody edits them by hand. Their content is still never printed, logged or written anywhere else.
- **Every new feature names the stage of a decision it serves** (`notice`, `prepare`, `discuss`, `decide`, `carry out`, or `review`; [decision 0084](docs/decisions/0084-phase-1-boundary.md)).

## Required i18n structure

Follow [Globalization §5](docs/design/globalization.md#5-messages) and the nearest existing implementation. English and Simplified Chinese ship in the same change. The other 17 languages retain their declared fallback until finalized.

| Text | Required source and rendering |
| --- | --- |
| Module interface | Use stable semantic ids under the registered namespace, such as `drive.moveToTrash`. Put English in `modules/<module>/client/messages.ts` and Chinese in the adjacent `messages.zh-CN.ts`. Render through `useT()` or `translate`. Include labels, accessibility text, empty states, validation, dialogs, toasts and failure fallbacks. |
| Shared interface | Use `platform/client-core/src/i18n/messages.ts` and `zh-CN.ts` for workspace text. Keep module text in its owning module. |
| Server text shown to people | Use the module's `server/messages.ts` and `server/messages.zh-CN.ts` with `moduleMessages` and the request locale, or send a stable code and parameters to the rendering catalog. Resolve notifications for each recipient. Keep diagnostic details separate from display text. |
| Feature manifests | Keep the English name and description together with both fields under `translations["zh-CN"]` in `module.json` or the interface pack declaration. |
| Declared and generated labels | Keep inline English only where the registry supplies it. Use the established derived id and `translateText` for apps, file kinds, templates and menus. Supply the matching Chinese catalog entries. Settings and AI features use their module's registered translations, including descriptions and every option, even when only raw enum values are declared. Translate statuses for display. |
| Starter content | Use paired, typed module catalogs for structured defaults, with stable ids for fields, choices and steps. Localize the complete initial content in the creator's language, including sections, help, confirmations, generated titles, navigation and sample data. Preserve explicit input. Changing the display language must leave saved content unchanged. |

- Keep machine identifiers, API codes, enum values, formula and workflow references, branch targets, grading keys and binding keys stable. Preserve user-authored content, names and external identifiers. Never translate arbitrary values as message ids.
- Use complete ICU messages with matching arguments. Format numbers, money and time through the workspace formatters. Preserve plain dates and explicit time zones. Avoid concatenated sentences, ad hoc language switches in views and device-locale defaults.
- Before handover, run `pnpm check`, `node --test scripts/messages.test.mjs` and the affected catalog tests. For dynamic ids, enumerate the real registry or template set in a test and verify every derived label in both languages. Exercise the actual UI or API in `en-US` and `zh-CN`, including errors. For seeded content, create, save, switch languages and reopen. Check that both the text and the underlying references are correct.
- A clean static scan alone cannot establish coverage of runtime text. Add regression coverage for each newly discovered gap. Report unverified paths and any remaining fallback in the handover. Keep the repository-wide verification requirements above.

## Several agents at once

Work is divided into the packages of [docs/roadmap.md](docs/roadmap.md). A package has an area, dependencies, contracts and acceptance scenarios.

- **One issue per package.** Every package of the roadmap has a GitHub issue made from the work package form, which carries the brief below, labeled `wp` and with its parts. It is assigned by its `agent:` label, which names the lane of the agent that takes it (`agent:lead`, `agent:1`, `agent:2`, `agent:3`), and the issue says where it stands in that lane; a package is not started by anyone else, and one that sees no commit for a week is asked about on its issue and then released. A bug gets an issue first, with how to see it; a small fix outside any package needs none.
- **One pull request per step, opened early.** The agent opens a draft pull request from its branch as soon as it has a first commit, `Part of #<issue>` until the step that finishes the package, which says `Closes #<issue>`. A large package lands in several pull requests, each one a reviewer can read at one sitting. The package's status in the roadmap changes in its pull requests: `in progress` with the branch in the first, `done` with the evidence in the last.
- **One package, one branch, one working tree**, named `wp/<id>-<short-name>` and made with `git worktree add ../open-workspace-<id> -b wp/<id>-<short-name>`. Two agents never change the same working tree.
- **Change only your package's parts.** A package names the parts it works in, and a part's README says what it owns. The boundary check keeps apps and modules independent, which is what lets packages run in parallel.
- **Before the first release the HTTP API, events and capabilities may still change without being kept; stored data never loses what people saved, and CI checks it** (the owner, 2026-12-06; [decision 0075](docs/decisions/0075-trial-internet-stored-data-imports-data-nodes.md)). From the first trial version onward, every schema change requires paired forward migrations on SQLite and PostgreSQL, updated committed schema snapshots, and a passing multi-module upgrade drill; destructive schema changes require a data-preserving migration and the `migration` pull request label (reviewed by the lead; owner approval is required for any change that would delete stored data). Programmatic contracts (HTTP API, events, capabilities) freeze at the v1.0 release tag.
- **Contracts first.** When page and server must meet, settle the routes and types in `platform/core/src/` first, commit and merge that alone, then build both sides. Contracts change by addition while two packages build on them at once; changing an existing field puts page and server into one package.
- **To touch the platform or the core**, make that part a small commit of its own that says who needs it and why it cannot live in an app or a module. It affects everyone, so run the full `pnpm verify` before merging.
- **Leave files another package is changing alone.** A problem found elsewhere goes into the handover or becomes a new package.
- **Shared files are where agents collide**: `package.json` and the lockfile, the configuration files at the root, `apps/api/src/server.ts`, `platform/core/src/api.ts`, the message catalogs, `docs/roadmap.md`, `docs/architecture.md` and this file. Change one in a small commit of its own, after bringing your branch up to date and right before merging, and never reformat it; in the roadmap, change only your package's row. A new module registers itself; if adding one means editing a central list, report that as a defect of the platform.
- **Stay close to the main line.** Bring your branch up to date at least once a day and merge in small pieces. `pnpm verify` is the judge: nothing red is merged, and whoever breaks the main line repairs it before anything else.
- **Keep the part's plan true.** When a step is merged, tick it in the part's README and correct its "Today" line, in the same merge.
- **A question goes to a person, not into the code.** A choice the documents do not settle is asked on the package's issue, labeled `question`, or written under "Open" in the design. It is not decided silently in an implementation; work that does not depend on it goes on.
- **A number is not a question.** A duration, a limit, a size or a count the documents leave open takes a published default of the industry, Google Workspace's first, then Microsoft's, named with its source where it is written down, and is a setting administrators change.
- **The pull request is the handover.** Its description is the handover below, with the requirement ids and the acceptance scenarios it passes. CI must pass. It is reviewed, before it is merged, by someone who did not build it, an agent or a person, against the scenarios; the reviewer runs what CI cannot, such as a look at the screen against the Google product. Keep main linear. When squash merging, use the pull request title as the commit title.

Brief for handing a package to an agent:

```text
Package: <id and name, from docs/roadmap.md>
Parts: <the only directories to change, from the map in AGENTS.md>
Read first: AGENTS.md, the area's AGENTS.md, each part's README.md, <the designs that apply>
Requirements: <ids from docs/requirements.md>
Contracts: <what is settled in platform/core/src/, or "this package defines them">
Must pass: <acceptance scenarios from the roadmap>
Do not: <what is excluded>
Needs: <the packages that must be done first>
Deliver: pull requests from wp/<id>-<short-name>, linked to this issue, each described by its handover
```

A handover has four parts and states facts:

```text
Done: <the changes and their effect>
Verified by: <commands run and their results; what could not be run>
Not done: <what the acceptance asks for and is missing, and why>
The next person should know: <traps, temporary arrangements, the next step>
```

## Commits

- Messages are in English and follow [Conventional Commits](https://www.conventionalcommits.org/): a first line `<type>(<scope>): <summary>` of at most 72 characters, then a blank line and why the change was made and what it means for whoever uses the thing.
  - The type is one of `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, `chore`, `revert`.
  - The scope is the part changed, by its name in the map: `drive`, `office`, `automation`, `server-core`, `client-core`, `mcp`, `cli`, `web`; for documents, their subject: `docs(roadmap)`, `docs(flows)`. A change across many parts leaves the scope out.
  - The summary is imperative and starts in lower case, with no full stop: `feat(automation): draw a flow as a flowchart from its definition`, `fix(office): keep a sheet's selection after a remote edit`.
  - A change that breaks a published contract, the API, an event, a capability or a setting adds `!` before the colon and a `BREAKING CHANGE:` footer that says how to move.
  - History before this rule keeps its plain imperative first lines.
- One commit does one thing. Restructuring and a change of behavior are separate commits.
- An agent pushes only its own branch. The main line changes only by merging a reviewed pull request, and the owner of the repository decides what is merged.
- A commit is authored by the person responsible for the work, the one who runs the agent; it carries no trailers naming tools.

## Pull requests, issues and labels

Everything here is written in English, like the code.

**Branch names.** `wp/<id>-<short-name>` for a package (`wp/k2-live-channel`), `fix/<issue>-<short-name>` for a bug, `docs/<short-name>` for documents alone.

**Pull request titles.** The same form as a commit's first line, `<type>(<scope>): <summary>`, at most 72 characters: `feat(server-core): deliver events to the page over one WebSocket`, `fix(office): keep a sheet's selection after a remote edit`, `docs(flows): describe the Flows app`.

- It says what the whole pull request changes for whoever uses it and is the default commit title for a squash merge.
- The package's id is not in the title: it is in the branch name and on the description's first line.
- No issue numbers, no "WIP": an unfinished pull request is a draft.

**Pull request descriptions.** The template is the handover; fill every part, and keep it true as the pull request changes, since the reviewer reads it first.

- The first line names the package and links the issue: `K2. Part of #<n>`, or `Closes #<n>` on the step that finishes the package or the bug.
- Done says the effect first, for people and for programs, then how. Verified by gives the commands and what they showed, and names what could not be run and why.
- The requirement ids it implements and the acceptance scenarios that now pass as tests.
- A change people can see shows the screen before and after, beside the Google product it follows, and says where in `docs/ui/` the measures are recorded.
- A change to a published contract, the HTTP API, an event, a capability or a setting says what changes and how a caller moves; a change to stored data says how it moves on both databases.
- A new dependency gives its name, version, license and why the platform's own was not enough.
- No secret, token, license key or personal data, in the text, the screenshots or the logs.

**Issue titles.** A package's issue is `<id>: <package name>`, as the form sets it. A bug's says what is wrong in one sentence: `Sheets lose the selection after a remote edit`. A question says what has to be decided.

**Labels.** Every issue and pull request has one type and the areas it touches; [.github/labels.yml](.github/labels.yml) lists them all with their meaning.

| Kind | Labels | Rule |
| --- | --- | --- |
| Type, exactly one | `wp`, `bug`, `docs`, `test`, `ci`, `dependencies`, `refactor`, `security` | `wp` for a package's issue and its pull requests |
| Area, one or more | `area:<part>`, by the parts of the map: `area:server-core`, `area:drive`, `area:automation`, … | Every part the change touches |
| Agent, at most one | `agent:lead`, `agent:1`, `agent:2`, `agent:3` | On a package's issue: the agent whose lane it is in, the only one that starts it |
| State, when it holds | `question`, `blocked`, `needs-owner` | `blocked` says in the description what it waits for; `needs-owner` is a decision only the owner of the repository makes |
| Impact, when it holds | `ui`, `breaking`, `migration` | Each asks for its part of the description above |

A vulnerability is not reported in an issue: it goes to the owner privately, and the fix's pull request says no more than it must until the fix is released.

**Reviews.** The reviewer reads the description, runs what CI cannot, and checks the acceptance scenarios. A comment that does not block starts with `nit:`; one that blocks says what would make it right. The author answers every comment, by a commit or a reply, and does not resolve a reviewer's thread for them. A pull request is merged once CI passes and someone who did not build it approves.
