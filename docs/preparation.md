# Preparation

What has to be in place before the work is divided among people and agents and while it runs: what the owner does, which accounts and services each package needs and where their credentials go, the machines, the decisions still open, and where every part stands. The packages themselves are in [roadmap.md](roadmap.md); how a module is added is in [guides/extending.md](guides/extending.md); the phones and the native apps are in [design/clients.md](design/clients.md).

A package that finds it needs something not listed here adds it here, in the commit that says so.

## 1. Before the work is divided

| Step | Who | State |
| --- | --- | --- |
| Push the local commits to the shared repository and run `pnpm install` on each machine, since new packages were added. The first install asks which features this copy installs (`pnpm features` asks again) | The owner | To do |
| The first run of CI on the shared repository passes: the jobs of [ci.yml](../.github/workflows/ci.yml): `docs` (links), `check` (checks, then unit tests on SQLite and PostgreSQL 15), `e2e-build` (builds the page and cover render page once), `e2e-shard` (three independent runners reuse that build, each running its shard on SQLite and, at night and by hand, on PostgreSQL 15), `e2e` (the required check that reports whether the build and all shards passed), and `image` (the container image builds with its layers cached, becomes ready, hands out the page and stops cleanly) when what it is built from changed or at night. A change to documents alone runs `docs` only. Every merge is judged by them | The owner starts it; whoever is free fixes what fails | Never run there |
| Protect the branch the packages start from: a merge needs both jobs to pass, and goes through a pull request | The owner, in the repository's settings | To do |
| Name who takes each package that can start ([roadmap](roadmap.md#what-several-agents-can-take-today)). Two packages that touch the same part go to people who talk, or one after the other | The owner | To do |
| Keep the Univer development license current: `pnpm license:sync` when it is renewed. Once it lapses the server says so in the lines it prints at start, and exports fall back to the free tier | The owner | Current |
| The reference screens still missing ([ui/references.md](ui/references.md)): the Admin console, a Meet call, an open Chat conversation, Gemini's side panel, Drive's viewer. Each needs the owner signed in to a Google Workspace account | The owner, with an agent measuring | Open; not blocking |

## 2. Accounts, credentials and outside services

Nothing in this table is committed to the repository except the development license, which [decision 0007](decisions/0007-development-license.md) puts there. Every other value goes into the deployment's secrets or a developer's `.env.local`, which is never committed.

| What | Needed by | When | Provided by | Where it goes |
| --- | --- | --- | --- | --- |
| Univer development license | Every developer, CI | Now | The owner, with `pnpm license:sync` | The generated `license.ts` files ([decision 0007](decisions/0007-development-license.md)) |
| Univer license pair of a deployment | Any deployment other than a developer's | Before the first one | The owner | `UNIVER_LICENSE` and `UNIVER_LICENSE_KEY` |
| A secret key per deployment | Every deployment | At installation | Whoever installs: `openssl rand -base64 32` | `WORKSPACE_SECRET_KEY`, backed up apart from the database ([installation](guides/installation.md#backing-up)) |
| An OpenID Connect provider: a client id and secret, and the return address `<WORKSPACE_URL>/workspace-api/sign-in/oidc/callback` registered with it | W4 and every deployment shared by several people | Before the first shared deployment. Development and the tests use the stand-in provider in `tests/support/oidc-provider.mjs` | The owner, or the company's identity team (Keycloak, Microsoft Entra ID, Google) | `WORKSPACE_OIDC_*` ([accounts](guides/accounts.md#setting-up-accounts)) |
| PostgreSQL 15 or later | A deployment that chooses it; the second end-to-end run in CI | At installation; CI has its own | Operations | `WORKSPACE_DATABASE_URL` |
| An S3-compatible bucket and a key for it: a cloud store, or SeaweedFS on one's own machines ([decision 0019](decisions/0019-licenses.md)) | N1, every cluster | When N1 starts | Operations | Settings N1 declares |
| Valkey 7.2 or later, or another server of the Redis protocol at 7.0 or later (a managed one, or Redis itself where a company already runs it) | Every cluster: the bus, the Univer SDK's pub/sub and session tickets (N3, N4) | When N3 starts | Operations | The cluster's settings, given to the roles that need them at joining |
| PostgreSQL with a standby and automatic failover, managed or Patroni | Every cluster (N6) | Before the first cluster in production | Operations | `WORKSPACE_DATABASE_URL` |
| A load balancer with a TLS certificate for the workspace's address | Every cluster (N7) | Before the first cluster | Operations | Its own configuration; examples come with N7 |
| A Univer license for several nodes, for development and CI | N4, and every test of collaboration on more than one node | Before N4 | The owner, with `pnpm license:sync` | The generated `license.ts` files, as today |
| The npm scope to publish the server and the optional services under (`@open-workspace` is free of packages today) | Installing with npm on machines of one's own (N0) | Before the first published release | The owner | The packages' names |
| A Nextcloud to test against, with an account | W11 | When W11 starts | The owner | Settings W11 declares |
| An account with at least one model provider or relay (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, Qwen and the like), or the address of a model server the company runs; for translation in volume, a key for a machine translation service | A1, then Copilot (C1), minutes (R7), translation (A3), AI steps in flows | When A1 starts | The owner | Connections made in Admin › Apps › AI models, their keys sealed in the database ([design/models.md](design/models.md)) |
| A TURN server, and a host with open UDP and TCP ports for the media service | R4 (calls across networks), every deployment with calls beyond one network | Before calls are tried across networks | Operations | `WORKSPACE_RTC_*` ([requirements](requirements-rtc-meet.md#92-environment-variables)) |
| A speech recognition service with an OpenAI-compatible API, and its key: a cloud one allowed by the region policy, one the company runs, or the optional local speech service with its models | R6 | When R6 starts | The owner or operations | A connection in Admin › Apps › AI models, assigned to `transcription.speech` |
| Real meeting recordings in Chinese, English and both mixed, with consent, and people to check transcripts and minutes against them | R6, R7: the quality baseline | Before R6 fixes its thresholds | The owner | Kept outside the repository |
| A mailbox to connect to, over IMAP and SMTP or JMAP | Mail (P1) | When mail is scoped | The owner | Settings the mail module declares |
| A container registry | Publishing the image | When images are published; CI only builds it today | The owner | The repository's settings |
| An Apple developer team, and the app's bundle id | The iOS app; the association file that lets it open the workspace's links | When the iOS repository starts | The owner | `WORKSPACE_APPLE_APPS` as `TEAMID.bundle.id`; the signing material stays in the iOS repository's secrets |
| A Google Play developer account, the app's package and its signing certificate's SHA-256 fingerprint | The Android app; its association file | When the Android repository starts | The owner | `WORKSPACE_ANDROID_APPS` as `package@fingerprint` |
| An APNs key, with VoIP pushes allowed for the iOS app, and a Firebase project for FCM | Push to the apps (K3), incoming calls (R10) | Before the apps are tried on a device; K3 is built against a stand-in | The owner | `WORKSPACE_NOTIFICATIONS_APNS_KEY_ID`, `_APNS_TEAM_ID`, `_APNS_KEY` (the .p8 file's content) and `WORKSPACE_NOTIFICATIONS_FCM_SERVICE_ACCOUNT` (the JSON key file's content), or the same in Admin › Apps › Notifications |
| Accounts with the phone makers' push services (Huawei, Honor, Xiaomi, OPPO, vivo) | Push to Android phones without Google's messaging, mainland China above all (K3, R10) | Before the Android app ships there | The owner | The settings `notifications.huawei.*`, `notifications.honor.*`, `notifications.xiaomi.*`, `notifications.oppo.*` and `notifications.vivo.*`, each with its secret; K3 runs them against a stand-in only |

The verification for Chat (M1.0) needs none of these: it runs Tuwunel and `matrix-js-sdk` on one machine and ends in a report.

## 3. Machines

| Where | What it needs |
| --- | --- |
| A developer's machine | Node 22.12 or later and pnpm 10.33.4 (`corepack enable` picks it from package.json); Google Chrome for the end-to-end tests; 8 GB of memory for the production build. PostgreSQL is optional: the tests start their own, and `pnpm postgres` starts one for development. No Docker is needed |
| CI | GitHub Actions on `ubuntu-latest`, as [ci.yml](../.github/workflows/ci.yml) says: a PostgreSQL 15 service for `check` and `e2e`, Docker with the Actions cache for `image` |
| A deployment | The container image (`Dockerfile`, with `compose.yaml` for PostgreSQL beside it), or Node with the built page and `WORKSPACE_WEB_ROOT`; a volume for the data directory; a proxy with TLS in front; backups of the database, the data directory and the secret key together. Its health is at `/workspace-api/health/live` and `/health/ready` ([installation](guides/installation.md#health-and-request-ids)) |

Not there yet, and not needed to start: a staging deployment, monitoring beyond the health endpoints, published images.

## 4. Decisions still open

The open rows of [architecture.md, section 21](architecture.md#21-decisions-and-open-parameters), by the package each holds up. A package does not start on a decision that is still open for it; it settles it first, with a record in [decisions/](decisions/).

| Decision | Holds up | Settled by |
| --- | --- | --- |
| How long a revoked permission may still hold, per source | W5, W11 | The owner, with W5's design review |
| Taking a file over: on or off by default, the reason, the approval | W13 | The owner, before W13 |
| How schemas are authored, so that types follow from them | The models' runtime schemas (W2's follow-up) | A trial in `platform/core` |
| The first MCP clients to test against | K1, W9 | K1 |
| The agent runtime for Copilot, and whether AG-UI is used | C1 | A comparison in C1 |
| Chat on Matrix or written here | M1 after M1.0 | The verification M1.0 |
| The models of the optional local speech service for Chinese and English, among those whose license allows commercial use ([licenses.md](licenses.md#models)) | R6 | The evaluation in R6 |
| Patents on the codecs a recording is exported in (H.264, AAC), apart from their software licenses | R5's export | The owner, before an export other than WebM is offered |
| The project's own license: the repository has none yet | Publishing (N0) | The owner ([decision 0019](decisions/0019-licenses.md#open)) |
| The entry inside Nextcloud, a Nextcloud app under AGPLv3 in a repository of its own | W11 | W11, with the owner ([decision 0019](decisions/0019-licenses.md#open)) |
| Whether `api` and `collab` stay one role in a cluster or are split from the start | N5 | Measurements, with the owner ([design/cluster.md](design/cluster.md#open)) |
| The wrapper of libmediasoupclient the apps start from | R10 | The app repositories |
| The Temporal implementation | G4 | The support matrix in G4 |
| Retention of content and trash | Trash rules and version history (W8, W11) | Per delivery tier, with the owner |
| Performance and recovery targets | W8 | Measurement in W8 |

## 5. Where every part stands

**Built** works end to end for what it covers today; **partly** has code and misses parts of its plan; **place** has its plan and its packages registered, listed by the server as planned and, for an app, greyed in the launcher, and nothing else; **plan** has only its documents. Each part's README says more in its "Today" line.

| Part | State | Next |
| --- | --- | --- |
| `platform/core` | Built: wire types, the file model, capabilities, events, settings, localization contracts | Runtime schemas |
| `platform/server-core` | Built: settings and secrets, identity seam, manifests and their checks, host, capability pipeline | W5 (authorization stage), W7 (outbox) |
| `platform/client-core` | Built: shell, launcher, product bar, editor shell, storage, planned apps' page, form factors, the Admin contribution point | U1, U2, MW1 |
| `platform/intl` | Built: negotiation, context, formats, ICU messages | G2, G4, G5 |
| `platform/database` | Built: SQLite and PostgreSQL, migrations, contract tests, ping | W4 (a workspace in every table) |
| `modules/drive` | Built for one person per account | W5, W11 |
| `modules/office` | Built: seven editors, on a phone in Univer's mobile interface but PDF; conversion, covers, document tools | W8, T1, MW2 |
| `modules/identity` | Built: OpenID Connect, sessions | W4, K1 |
| `modules/admin` | Partly: the console laid out as Google's, with modules' pages and greyed places for what is not built; the deployment's administrators change the organization's settings | W4, W13 |
| `modules/organization`, `authorization`, `localization`, `region`, `automation`, `copilot`, `media` | Place: server side | W4; W5; G2; G9; W7; C1; P1 |
| `modules/mail`, `calendar`, `chat`, `meet`, `contacts`, `sites` | Place: server side and app | P1; G4 and P1; M1; R2; P1; S1 |
| `modules/rtc`, `recording`, `transcription`, `minutes` | Planned in [the requirements on calls](requirements-rtc-meet.md); no place yet | R1 makes them |
| `protocols/http`, `protocols/mcp` | Built | W9 |
| `protocols/ag-ui` | Plan | C1 |
| `connectors/storage`, `connectors/nextcloud` | Plan | W11 |
| `apps/api` | Built: one process, health, request ids, the page when asked | W7 (`apps/worker`) |
| `apps/web` | Built | |
| `apps/collab` | Partly: the SDK's endpoint is mounted and the editors do not use it | W8 |
| `apps/worker`, `apps/cli` | Plan | W7; W9 |
| `services/media`, `services/recorder`, `services/speech` | Optional services ([decision 0016](decisions/0016-heavy-work-optional-and-queued.md)), planned in [the requirements on calls](requirements-rtc-meet.md#2-runtime-architecture-and-package-boundaries); no place yet | R3; R5; R6 |
| `engines`, `interfaces` | Plan | A Rust engine when one is chosen; U1 |

## 6. What a package starts from

Every package gets the same scaffold, so its first commit is its own work and not wiring:

| To | Use | Guide |
| --- | --- | --- |
| Start a module, or a side of one | `pnpm new:module`, which makes the plan, the packages and their registration; a planned place is turned into the module by removing `state: "planned"` | [extending](guides/extending.md#registering-a-module) |
| Offer something to programs and flows | A capability in the module's `start`, through the one pipeline | [extending](guides/extending.md#capabilities) |
| Store something | A repository interface with contract tests in the module, its SQL for both databases in `platform/database` | [extending](guides/extending.md#a-server-module) |
| Make something configurable | A setting in the manifest; Admin shows it | [extending](guides/extending.md#a-server-module) |
| Tell others something happened | An event declared in the manifest; published once W7 is in | [extending](guides/extending.md#a-server-module) |
| Show text | Messages with ids in the module's catalogs, English and Chinese | [globalization](design/globalization.md) |
| Be usable on a phone | A `mobile` part beside the desktop one, or Univer's mobile plugins for an editor | [extending](guides/extending.md#on-a-phone) |
| Add to the Admin console | An Admin page registered in the package.json | [extending](guides/extending.md#a-page-in-the-admin-console) |
| Prove it | `pnpm verify`; CI runs the same and builds the image | [AGENTS.md](../AGENTS.md#done-means) |

The packages that can start once section 1 is done:

| Package | Starts from | Needs from outside |
| --- | --- | --- |
| W4, workspaces and members | D1's repositories on both databases; the `organization` place; identity | Nothing; an OpenID Connect provider for a shared trial |
| W7, events and one automation | The event contracts and the manifest's `events`; the capability registry; the `automation` place | Nothing |
| T1, document tools | `modules/office/server/tools` | Nothing |
| U1, tokens | The stylesheets and the Univer theme | Nothing |
| M1.0, the Chat verification | Nothing in the repository | Nothing |
| K1, sign-in for apps and programs | `modules/identity`, the capability pipeline | Nothing for the server; an iOS or Android project to try it with |
| MW1, Drive and the home pages on a phone | The form factors and the `mobile` part of a manifest | Nothing |
