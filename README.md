# Open Workspace

**Open Workspace is an open-source agentic workspace for decisions.**

Self-host docs, sheets, mail, chat, meetings, approvals, and flows under one permission model. People and AI agents work in the same place, keep the context behind every decision, and act on it. AI models are optional.

- **One workspace, one permission model.** Files, messages, meetings, decisions, approvals, and flows share a single authorization service across people, apps, and agents.
- **Decision context captured where work happens.** Record what was known and when, who discussed it, which options were weighed, who decided and why, what was done, and what came of it ([decision 0083](docs/decisions/0083-positioning-system-of-record-for-decisions.md)).
- **Built for people and agents alike.** Every action in the UI is also a typed capability exposed over HTTP, MCP, the CLI, and Flows under the same permissions and audit log.
- **Single-machine ready, heavy work optional.** Runs on one machine with SQLite or PostgreSQL for up to 300 seats. Models, call media, recording, speech recognition, covers, and OpenSearch stay optional outside the core install.

## What's included

| Product | What it covers |
| --- | --- |
| **Drive** | My Drive, Shared Drives, projects, Google Drive-style search syntax, resumable chunked uploads, file parts, covers, sensitivity labels, retention rules and legal holds, non-destructive image editor, and Nextcloud mounting. |
| **Office** | Seven editors built on Univer SDK **1.6.0** (Docs, Smart Docs, Sheets, Slides, Smart Tables, Whiteboards, and PDFs) with real-time collaboration, comments, version history, private document worktrees, and `.docx`/`.xlsx`/`.pptx`/`.pdf` import and export. |
| **Meet** | Video meetings with screen sharing, picture-in-picture, live captions, multi-track recording, speech transcription, cited AI meeting minutes, and optional agent hosting. |
| **Chat** | Direct messages, group chats, spaces, threads, Drive-backed files, voice messages, screen capture and recording, automatic translation, space agents, and bridges for Slack, Feishu/Lark, DingTalk, WeCom, Discord, Microsoft Teams, Google Chat, and incoming webhooks. |
| **Mail** | Unified webmail (conversations, labels, search) over four backends: the native self-hosted Apache-2.0 Rust mail engine (`open-workspace-mail`), Gmail, Microsoft 365, and IMAP/SMTP, plus IMAP mail import. |
| **Calendar, Tasks & Contacts** | Calendars, availability, invitations, and coexistence with Google Calendar, Microsoft 365, and CalDAV; Tasks linked to meetings, chat, and flows; personal Contacts with vCard import and CardDAV. |
| **Decisions & Approvals** | Working decisions (questions, versioned options, pinned materials, bitemporal evidence with PROV-O lineage, one-click non-voting stances, rationale, linked actions) alongside versioned approval templates, conditional/DoA chains, and file locking. |
| **Sites & Forms** | No-code team sites (drafts, previews, releases, Sheets bindings) and Forms bound 1:1 to Smart Tables with four-tier audience isolation. |
| **Flows** | Visual cross-app workflow builder on Open Workflow DSL 1.0 with pre-run checks, approval waits, incoming webhooks, data connectors, and agent steps. |
| **Copilot, Workspace Agent & Knowledge** | Embedded Copilot and a personal Workspace Agent per user with pending-change review and prompt-injection defense; unified full-text (`FTS5`/`tsvector`) and vector (`sqlite-vec`/`pgvector`) search, research notebooks, `schema.org`-aligned ontology, bitemporal knowledge graph, unified model routing, privacy-safe learning exports (never evaluating individuals), and C2PA / GB 45438-2025 / EU AI Act disclosure marking. |
| **Admin & Platform** | Built-in accounts (passkeys & passwords), OIDC SSO, SCIM 2.0, OAuth 2.1, multi-organization management, department trees, dynamic groups, audit logs, 19 languages, data regions, portal embedding (`embed/picker`, `embed/editor`), brand customization, and replaceable interface packs (Google Workspace layout by default; [docs/ui](docs/ui)). |

## Built on open standards

Open Workspace keeps one internal data model and aligns with or exchanges open standards at its boundaries ([docs/standards.md](docs/standards.md)):

| Area | Standards |
| --- | --- |
| **Agent & API protocols** | `MCP` (`2025-03-26`), `A2A` (`1.0`), `AG-UI` (`1.0`), `OpenAPI 3.1`, `CloudEvents 1.0`, `Standard Webhooks` |
| **Decisions, ontology & provenance** | `W3C PROV-O`, `W3C Web Annotation` (`RFC 8118`, `RFC 7111`, `Media Fragments 1.0`), `schema.org`, `IBIS`, `OMG DMN` |
| **Workflows, tracing & ML datasets** | `Open Workflow DSL 1.0 (CNCF)`, `OCEL 2.0`, `XES (IEEE 1849-2023)`, `BPMN 2.0.2`, `W3C Trace Context`, `OpenTelemetry GenAI`, `Hugging Face TRL`, `OpenAI DPO`, `Croissant-RAI` |
| **Content provenance & supply chain** | `C2PA 2.1 (JUMBF)`, `GB 45438-2025 (AIGC)`, `EU AI Act Art. 50`, `CycloneDX SBOM` |
| **Identity & collaboration interop** | `OAuth 2.1`, `OIDC 1.0`, `SCIM 2.0`, `SAML 2.0 SP`, `JMAP` / `IMAP` / `SMTP`, `CalDAV` / `iCalendar`, `CardDAV` |

## Quick start

Requires **Node.js 24+** and **pnpm 12.29.0**.

```sh
pnpm install --frozen-lockfile
pnpm start
```

`pnpm start` builds if needed and starts the full workspace in multi-user accounts mode with SQLite in `.data/`, built-in Chat, and auto-managed local Meet media, call-voice, and file-cover companion services, printing the one-time setup link on first run.

| Command | What it does |
| --- | --- |
| `pnpm start` | Build if needed and start the full workspace (picks the first free port in `3010–3030`). |
| `pnpm start --https` | Auto-detect your private LAN IPv4 (or pass `--ip <ipv4>`), initialize a local HTTPS CA in `.data/lan-https/`, and serve `https://<ip>:<port>` so cameras, microphones, passkeys, and **Admin › HTTPS and device trust** work across devices. Add `--trust` to trust the local root CA on macOS, Windows, or Linux. |
| `pnpm start --minimal` | Start without local Meet media, call-voice, or file-cover companion services (also `--no-media`, `--no-covers`). |
| `pnpm start --only <list>` | Start core plus only the named features (or `--without <list>` to omit features). |
| `pnpm start --fresh` | Start with a clean temporary directory (`.data/fresh-*`) to test first-run setup without touching `.data/`. |
| `pnpm start --local` | Start in single-user local mode (`WORKSPACE_AUTH=local`) with no sign-in required. |
| `pnpm dev` | Start Vite and the API server together with hot reload (supports `--accounts`, `--local`, `--fresh`, `--open`, `--no-covers`, `--port`; also `pnpm dev:web` for frontend only and `pnpm serve` for API only). |

Pass `--open` to launch the setup link or workspace URL in your browser, `--port <number>` to pin a port, or `--help` for all flags. Variables in `.env.local` or your environment are loaded automatically.

### Run with Docker Compose

```sh
POSTGRES_PASSWORD=change-me docker compose up -d
```

Builds and runs Open Workspace beside PostgreSQL at `http://localhost:3010`. Health endpoints `/workspace-api/health/live` and `/workspace-api/health/ready` respond without authentication. See [docs/guides/installation.md](docs/guides/installation.md) for production setup, backups, and reverse proxies.

## CLI & packages (`ows`)

Open Workspace provides one consistent CLI command (`ows`) across two package tiers, plus a typed HTTP client SDK:

| Package | Role | Binary |
| --- | --- | --- |
| **`@universpace/ows`** ([apps/server](apps/server/README.md)) | Full self-hosted server package (Web + API + Univer Server SDK + host operations + built-in CLI) for single-machine and cluster nodes. | `ows` |
| **`@universpace/ows-cli`** ([apps/cli](apps/cli/README.md)) | Lightweight remote CLI client for developer laptops, scripts, and external AI agents (no server or frontend bundle). | `ows` |
| **`@open-workspace/client`** ([packages/client](packages/client/package.json)) | Typed TypeScript SDK for calling workspace capabilities over HTTP. | — |

The subcommands and flags are identical in a source checkout and after package installation — only the prefix changes:

```sh
# From a source checkout (development; `pnpm cli` also works for workspace & host commands)
pnpm ows drive file list
pnpm ows --help

# With @universpace/ows or @universpace/ows-cli installed
ows drive file list
ows --help
```

### Common `ows` commands

- **Workspace client (remote HTTP API):** `ows login` / `logout` / `status` / `whoami`, `ows capabilities`, `ows <module> <noun> <verb>` (dynamically mapped from the server catalog), `ows call <id>`, `ows files [upload|download]`, `ows sites [push|publish]`, `ows task <id> [--wait]`, `ows request wait <id>`, `ows events tail`, `ows skills [list|get]`, `ows setup`.
- **Host & server operations (on the server machine):** `ows start`, `ows install`, `ows service install`, `ows https init|renew|export|trust|enroll`, `ows firewall [rules|show|watch]`, `ows backup` / `backup verify` / `restore`, `ows upgrade [--check|--rollback|status]`, `ows license set`, `ows admin first <email>`, `ows account recover <email>`, `ows add mail|chat|media|recorder|speech|llm`, and cluster commands (`ows cluster enable`, `ows cluster status`, `ows init`, `ows token create`, `ows join`, `ows status`, `ows leave`, `ows node remove`, `ows lb nginx|haproxy`).
- **Help & version:** Every command and subcommand supports `--help` / `-h` (or `ows help <command>`) and `ows --version` / `-v`.

### MCP endpoint for external agents

External MCP clients (Claude Code, Codex, OpenClaw, and others) connect to `POST /workspace-api/mcp` over Streamable HTTP with OAuth 2.1 (`PKCE` / dynamic registration) under the user's own permissions, governed by **Admin › Security › App access control** and revocable in **My agents**. See [docs/guides/mcp.md](docs/guides/mcp.md).

## Configuration, storage & optional services

- **Accounts & SSO:** `pnpm start` defaults to built-in multi-user accounts (passkeys & passwords). OpenID Connect SSO (`WORKSPACE_AUTH=oidc`) and SCIM 2.0 are also supported, and `--local` runs single-user mode without sign-in. See [.env.example](.env.example) and [docs/guides/accounts.md](docs/guides/accounts.md).
- **Database & blob storage:** Uses SQLite in `.data/` (`WORKSPACE_DATA`) by default with nothing to install. Switch to PostgreSQL 15+ with `WORKSPACE_DATABASE=postgres` and `WORKSPACE_DATABASE_URL` (`pnpm postgres` starts a local dev instance; `pnpm db:move` migrates from SQLite). Binary files live on local disk or any S3-compatible store (`pnpm storage:move`).
- **Customizing installed features:** `pnpm install` enables all 29 built features by default with no prompts. Customize with `pnpm features --only office,mail`, `pnpm features --without chat,meet`, `pnpm features --all`, `pnpm features --list`, or `pnpm features --interactive` (stored in git-ignored `workspace.features.json`).
- **Optional companion services (`services/`):** Heavy runtimes stay outside the main install and connect by URL ([decision 0016](docs/decisions/0016-heavy-work-optional-and-queued.md)):
  - [`services/media`](services/media/README.md) (mediasoup audio/video forwarding), [`services/call-voice`](services/call-voice/README.md) (call audio for captions & agents), [`services/recorder`](services/recorder/README.md) (FFmpeg multi-track recording), [`services/turn`](services/turn/README.md) (WebRTC TURN relay).
  - [`services/covers`](services/covers/README.md) (headless browser file covers; bare-metal setup via `pnpm covers`).
  - [`services/speech`](services/speech/README.md) (private CPU speech recognition via sherpa-onnx), [`services/llm`](services/llm/README.md) (private CPU models via node-llama-cpp), [`services/mail`](services/mail/README.md) (native Apache-2.0 Rust mail engine `open-workspace-mail`), [`services/mail-import`](services/mail-import/README.md) (IMAP migration into `open-workspace-mail`).
  - [`services/opensearch`](services/opensearch/README.md) (optional keyword-ranking offload for multi-million-passage deployments; built-in SQLite `FTS5`/`sqlite-vec` and PostgreSQL `tsvector`/`pgvector` provide complete full-text and vector search out of the box).

## Development & verification

```sh
pnpm check       # Type-check client & server, package boundaries, migrations, schemas, capabilities, links, licenses, messages, tokens
pnpm test:unit   # Run server and script unit tests with Node's test runner
pnpm build       # Production build + 100 KB gzip initial bundle budget check + third-party license notices
pnpm test:e2e    # End-to-end Playwright suite on the production build
pnpm verify      # Run all four checks above in order
```

Other workspace scripts in [package.json](package.json): `pnpm covers`, `pnpm extensions`, `pnpm new:module`, `pnpm modules`, `pnpm postgres`, `pnpm db:move`, `pnpm storage:move`, `pnpm admin:first`, `pnpm account:recover`, `pnpm build:client`, `pnpm test:client`, `pnpm sbom`, `pnpm bench:300`, `pnpm test:capacity`, `pnpm eval:agent-host`, `pnpm stability:baseline`, `pnpm stability:freeze`.

### Repository layout

Open Workspace is organized as a modular pnpm workspace:

- `platform/` — Shared contracts (`core`), localization (`intl`), client shell & UI (`client-core`), server host & execution pipeline (`server-core`), and dual-database SQL/migrations (`database`).
- `modules/` — Domain modules (`drive`, `office`, `meet`, `chat`, `mail`, `calendar`, `todos`, `contacts`, `decisions`, `approvals`, `sites`, `forms`, `automation`, `copilot`, `knowledge`, `models`, `admin`, `identity`, `organization`, `authorization`, and supporting modules), each with its own contracts, server, and client packages.
- `protocols/` — `http` (OpenAPI), `mcp`, `a2a`, and `ag-ui` adapters.
- `connectors/` — Storage, Nextcloud, and external chat platform connectors.
- `apps/` — Entry points (`web`, `api`, `cli`, `server`, `sdk`).
- `interfaces/` — Replaceable UI packs (`interfaces/google` by default) and design tokens.
- `services/` — Optional companion services outside the core install.
- `embed/` & `packages/client/` — Embeddable picker/editor frames and the typed HTTP client SDK.

On mobile screens, every editor opens in Univer's mobile layout while keeping a desktop switch in the account menu. Interface icons use [Material Symbols](https://fonts.google.com/icons) (Apache-2.0, regenerated via `node scripts/icons.mjs`) and [Lucide](https://lucide.dev) (ISC).

## Licenses

Open Workspace source code is licensed under **Apache-2.0** ([LICENSE](LICENSE), [NOTICE](NOTICE), [decision 0085](docs/decisions/0085-apache-2-license.md)).

Univer SDK packages (`@univerjs/*`, `@univerjs-pro/*`, `@univer-cli/*`) are licensed separately under Univer's own terms. This repository includes the Univer runtime development license shipped by [univer-workspace](https://github.com/dream-num/univer-workspace) ([decision 0007](docs/decisions/0007-development-license.md)), which works on `localhost` and `127.0.0.1` out of the box and rotates every 90 days (`pnpm license:sync`).

For other origins (including LAN IPs) or multi-node collaboration, upload Univer's `.zip` (`license.txt` + `licenseKey.txt`) or `.json` in **Admin › Apps › Office import and export** for zero-downtime hot reload, or install it locally into git-ignored `.env.local`:

```sh
pnpm license:set ./license-univer.zip   # or: ows license set --file ./license-univer.zip
pnpm license:status                     # inspect expiry and host scope without printing secrets
pnpm license:clear                      # revert to the bundled development license
```

## Documentation

| Document | Answers |
| --- | --- |
| [docs/README.md](docs/README.md) | Full document index and documentation rules |
| [docs/architecture.md](docs/architecture.md) | Target architecture, current state, and module boundaries |
| [docs/roadmap.md](docs/roadmap.md) | Work packages, status, and Phase 1 / Phase 2 boundary |
| [docs/standards.md](docs/standards.md) | Aligned and exchanged open standards and mappings |
| [docs/glossary.md](docs/glossary.md) | Canonical definitions for decisions, evidence, policies, and cross-system work |
| [docs/guides](docs/guides) | Installation, accounts, MCP, external automation, across-systems workflows, operations, trial & demo, extending |
| [docs/ui](docs/ui) | Default client specification, menus, covers, and WCAG 2.2 AA accessibility |
| [docs/decisions](docs/decisions) | Architecture decision records (ADRs) |
| [SECURITY.md](SECURITY.md) & [docs/guides/security-response.md](docs/guides/security-response.md) | Vulnerability disclosure, signed releases & SBOM verification, EU CRA runbook |
| [LICENSE](LICENSE) & [NOTICE](NOTICE) | Apache-2.0 license and attribution notices |
| [AGENTS.md](AGENTS.md) | Repository guide and verification workflow for contributors and agents |
