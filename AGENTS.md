# Repository guide

For the people and the AI agents who work in this repository. Read this first, then the document for the part you are about to change. `CLAUDE.md` only points here.

## What is being built

Open Workspace: a workspace platform that modules plug into, self-hostable. The first set of modules is Drive, the Office editors built on the Univer SDK, and access for AI agents through MCP. [docs/requirements.zh-CN.md](docs/requirements.zh-CN.md) says what it must do, [docs/architecture.md](docs/architecture.md) how it is built and where the code stands, and [docs/README.md](docs/README.md) lists every document.

The code is on its way to that architecture. Until a work package moves a part, the layout below is the one to follow.

## Layout

| Area | Folder | May import | Holds |
| --- | --- | --- | --- |
| Shared contracts | `shared/` | nothing | Routes and types between page and server, and the file catalog's rules. Types, constants and pure functions only |
| Platform | `src/platform/` | `shared/` | File model, storage, routing, shell, editor shell, interface components |
| App | `src/apps/<app>/` | the platform | A manifest plus the app's own pages and editors. Apps never import each other |
| App list | `src/apps/index.ts` | apps, the platform | The one place that names every app |
| Server core | `server/core/` | `shared/` | Settings, identity, the module contract, the MCP endpoint, ports between modules |
| Server module | `server/modules/<module>` | the core | Its routes, tools and state. Modules never import each other |
| Database layer | `server/db/` | the core, modules' repository interfaces | All SQL and the migrations |
| Server entry | `server/main.ts` | everything on the server | The one place that names every module |

`scripts/boundaries.mjs` checks these directions. What two apps both need goes into the platform; what two modules both need goes into the core. Do not work around the check.

Guides: [adding apps, modules and tools](docs/guides/extending.md), [accounts](docs/guides/accounts.md), [MCP](docs/guides/mcp.md). The default client's reference is in [docs/ui/](docs/ui/README.md).

## Commands

| Command | Does | Run it |
| --- | --- | --- |
| `pnpm dev` | Starts the workspace server and the page together | While developing |
| `pnpm check` | Type-checks page and server, checks import directions and document links | After every change; it takes seconds |
| `pnpm build` | Production build; ends by checking the size of the first script (budget 100 KB gzip) | After changing page code |
| `pnpm test:e2e` | End-to-end tests on the production build with the installed Chrome | Before handing over |
| `pnpm verify` | The three above, in order | Before handing over; it must pass |

`pnpm server` is a command of pnpm itself and runs no script. `pnpm serve` starts the server alone.

## Done means

A piece of work is done when all of these hold:

1. `pnpm verify` passes. What could not be run (no Chrome, for example) is named in the handover, not reported as passing.
2. New behavior a person can see has an end-to-end test. A new server route or tool has a test.
3. A change to the default client was compared with the Google product it follows: sizes, colors and spacing are measured values, recorded in [docs/ui/](docs/ui/README.md). What the SDK cannot do is shown disabled with the reason, never faked.
4. The documents are right again, by the rules in [docs/README.md](docs/README.md): the guide that lists apps, modules or tools, the "Today" paragraph and coverage table of the architecture, a decision record for a choice that had alternatives.
5. The work names the requirement ids it implements, and the acceptance scenarios of its work package pass as tests.
6. The handover is written (see below).

## Rules

- **TypeScript only.** Page, server and scripts. Where native speed is needed, follow [decision 0001](docs/decisions/0001-stack.md); do not start a service in another language.
- **Node runs the server code as it is** (`--experimental-strip-types`): no `enum`, no parameter properties, no namespaces, no decorators; type imports use `import type`; relative imports end in `.ts`.
- **The first script carries manifests only.** Heavy things (editors, the SDK, large libraries) load with `import()`. The size check stops what breaks this.
- **Univer SDK.** All `@univerjs/*`, `@univerjs-pro/*` and `@univer-cli/*` packages are pinned to one exact version. Use the installed type declarations and [dream-num/skills](https://github.com/dream-num/skills) for the API; do not write it from memory. The SDK appears only in `src/apps/office` and in the server modules that need it.
- **Every way into the server asks who is calling.** Routes use `allow("read")` or `allow("write")`; tools declare a `scope`. Do not write a route around identity.
- **A module serves the page and programs from one implementation.** The page calls routes, programs call tools, both run the same code under the same rules.
- **A module owns its data.** It declares a repository interface; SQL lives in `server/db`. Another module reaches the data through a port in the core, never through the database.
- **The server runs no code a client sends** ([decision 0002](docs/decisions/0002-document-tools.md)).
- **Texts.** Interface texts are English keys; Chinese goes into `src/platform/i18n/zh-CN.ts`. Code comments are English and say why. Documents are English.
- **Icons** are Material Symbols: add the name to the map in `scripts/icons.mjs` and run it. Do not redraw Google's trademarks.
- **Dependencies** need a reason, given in the commit message. Use what the platform has before adding. Only released versions from the public registry: no private registry and no pre-release ([decision 0005](docs/decisions/0005-public-releases-only.md)). What costs performance is a Rust engine behind a TypeScript interface ([decision 0006](docs/decisions/0006-chat-and-meet-built-here.md)).
- **Settings** are read in `server/core/config.ts` and nowhere else, and start with `WORKSPACE_`.
- **Secrets.** License keys and client secrets live in `.env.local` only: never committed, printed, logged or written into a document.

## Several agents at once

Work is divided into the packages of [docs/roadmap.md](docs/roadmap.md). A package has an area, dependencies, contracts and acceptance scenarios.

- **One package, one branch, one working tree**, named `wp/<id>-<short-name>`. Two agents never change the same working tree.
- **Change only your package's area.** The boundary check keeps apps and modules independent, which is what lets packages run in parallel.
- **Contracts first.** When page and server must meet, settle the routes and types in `shared/` first, commit and merge that alone, then build both sides. Contracts change by addition; changing an existing field puts page and server into one package.
- **To touch the platform or the core**, make that part a small commit of its own that says who needs it and why it cannot live in an app or a module. It affects everyone, so run the full `pnpm verify` before merging.
- **Leave files another package is changing alone.** A problem found elsewhere goes into the handover or becomes a new package.
- **Someone else checks.** The agent that built it runs `pnpm verify`; before merging, an agent that did not build it reads the result against the acceptance scenarios.

Brief for handing a package to an agent:

```text
Package: <id and name, from docs/roadmap.md>
Area: <the only folders to change>
Read first: AGENTS.md, <the documents that apply>
Requirements: <ids from docs/requirements.zh-CN.md>
Contracts: <what is settled in shared/, or "this package defines them">
Must pass: <acceptance scenarios from the roadmap>
Do not: <what is excluded>
Deliver: commits on wp/<id>-<short-name>, with a handover
```

A handover has four parts and states facts:

```text
Done: <the changes and their effect>
Verified by: <commands run and their results; what could not be run>
Not done: <what the acceptance asks for and is missing, and why>
The next person should know: <traps, temporary arrangements, the next step>
```

## Commits

- Messages are in English: an imperative first line of at most 72 characters, then why the change was made and what it means for whoever uses the thing.
- One commit does one thing. Restructuring and a change of behavior are separate commits.
- Commits stay on the local branch. The owner of the repository decides when to push.
