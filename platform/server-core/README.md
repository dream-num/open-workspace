# Server core

What runs modules on the server: dependency injection, the module lifecycle, the registries, the execution pipeline, configuration, the outbox and the audit record.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W3, W6, W7, W14, K2, N2, N3, G2, X1, X4, EN3 (the journal of revocations outside the machine), in the [roadmap](../../docs/roadmap.md) |
| Requirements | DI-01 to DI-04, CAP-01 to CAP-06, EXT-03, EXT-11, CFG-01 to CFG-08, ENV-01 to ENV-06, EVT-01, EVT-02, EVT-05, EVT-06, AUTH-08, AUTH-09, GLB-008, GLB-010, GLB-018, AGF-001, AGF-004, AGF-005 |
| Read first | [Architecture, sections 6, 7, 12 and 16](../../docs/architecture.md#6-server-composition) |
| Depends on | `platform/core`, `platform/database` |
| Today | `platform/server-core/src/`: the process's settings (`config.ts`) and the configuration service with its loader, definitions, store contract and sealed secrets (`config/`), among whose own settings are an organization's brand with what it may hold (`config/brand.ts`, U4: name, marks, one color and the ramp worked out from it, font, corner shape, navigation links; a color text cannot be read in is refused with its contrast), the identity seam, the module contract with manifests and tokens, the checks of every manifest (`manifest.ts`), among them what a module declares for the knowledge graph (`knowledge`, KG2), the host that checks and starts modules, the capability registry and its pipeline with idempotency keys and the audit record, whose catalog gives each capability's reason for a channel it leaves out and none for one it serves (X4), ports between modules, among them the authorization service's (`authorization.ts`, W5), which the pipeline asks for a capability that names its resources, and the residency check's (`region.ts`, G9), which a module asks before it stores, processes or sends an organization's data somewhere; tasks and their queues (`tasks/`), events with the outbox and delivery (`events/`), with listeners told of each event once it is committed and the live channel's connections, filtered and resumed from the outbox (`events/live.ts`, K2, [decision 0037](../../docs/decisions/0037-live-channel.md)), a WebSocket server for upgraded connections (`websocket.ts`), the audit log (`audit.ts`) and the worker (`worker.ts`), with their stores' contracts ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). Outside subscriptions (`subscriptions/`, X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)): an app's grant or an administrator subscribes an address to kinds of event narrowed by a resource; each event goes as a task of the queue `events.outside`, as a CloudEvent signed by Standard Webhooks, after asking the owner's access as it is now; retries honour `Retry-After` and end in a pause that tells the owner; each attempt is logged, a cursor reads what was missed (the outbox's `following`), and a capability that runs as a task takes a `callback` address, told once when the task ends (`tasks/events.ts`). Each organization's services (`modulesOff`) are asked by the registry, the queues, the events and each module's own `allow` ([decision 0024](../../docs/decisions/0024-services-per-organization.md)). The `ModelService` port and the manifest's `models`, the uses of models a module declares (`models.ts`, A1), grouped into the AI features an administrator turns on (`aiFeatures`, A6); `SECRETS`, the sealed secrets for a module's own keys; a capability's availability asked with the caller's context; the loaded manifests handed to each module (`modules`); and `testing`, a module the server has only for the tests. W16 resolves group-scoped limits across a person’s direct and nested groups, including ordered enums and indexed setting history.. K3 adds the notification contracts and module integration ([decision 0052](../../docs/decisions/0052-notifications-rendered-per-reader.md)). K6 adds the port `SERVICE_ACCOUNTS` (`service-accounts.ts`), by which a module asks whether an id is a service account of an organization, and `grantedTo` on the authorization port ([decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)). PE1 adds `DIRECTORY` (`directory.ts`): the organization's directory, where modules register the places guests share and the members' agents. L2 adds `BUSY_TIME` (`busy.ts`): the calendar's registry of busy time other modules keep, which the to-dos fill with their planned blocks; the calendar asks it only for people whose free and busy the caller may see, and it answers when, never what. N2 adds the cluster (`cluster/`, [docs/design/cluster.md](../../docs/design/cluster.md)): every installation is a cluster of one with a certificate authority made at first start, its version and features; join tokens; joining with each refusal said and audited, a certificate the authority signs (`x509.ts`, written with Node's crypto) and only the configuration each role needs, sealed to the machine (`join.ts`); the roster with heartbeats and who may be given work; removal that is refused at once and gives the machine's tasks back (`TaskRepository.releaseHeld`); the control listener and the agent over TLS with certificates on both sides (`control.ts`); the node file `init` and `join` leave, read beneath the environment by `config.ts` (`node-file.ts`). |

## Owns

- Module manifests, injection tokens, start-up checks, lifecycle
- The capability registry and the eight stages every call goes through
- Configuration definitions, the environment loader, the store, secrets
- The outbox, the event envelope, delivery, and the audit record written with each command
- The live channel's connections: what each subscribed to, which events each may be sent, and what one that reconnects missed
- Outside subscriptions, their signed deliveries, their log, the cursor, and callbacks

## Offers to others

- `registerModule`, the registries, `ExecutionContext` construction, `IConfigService`, `ISecretStore`, the event bus
- `createLiveHub` for whatever serves the live channel, and `acceptWebSocket` for a module that upgrades a connection
- The `workspace.subscription.*`, `workspace.delivery.list` and `workspace.event.list` capabilities, and `verify` for a receiver's check of a signature (`subscriptions/webhooks.ts`)

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Registry and pipeline; the tools become capabilities (AT-27, AT-37). The page's routes follow in W5 | done |
| K3 | The `NOTIFICATIONS` port (`notifications.ts`): a module registers its texts and tells people once per business key; the notifications module provides it | done |
| W3 | Manifests, tokens, scopes, start-up checks; a host that starts without Office and Drive (AT-25, AT-31, AT-32) | done. Per-organization enablement with W9 |
| W6 | Configuration definitions, loader, store, secrets (AT-39 to AT-46, AT-48, AT-49); with `modules/admin` | done in `src/config/` ([decision 0012](../../docs/decisions/0012-settings-and-secrets.md)). AT-48 waits for a module that changes a setting's meaning |
| W7 | Outbox, envelope, delivery, loop control (AT-21, AT-33, AT-34); with `modules/automation` | done ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)) |
| W14 | Tasks and queues: states, leases, limits, shares, quotas, retries, `Retry-After`, circuit breakers, cancelling; the worker beside the API or apart | done ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)) |
| W9 | Per-organization enablement (`modulesOff` for the registry, the queues and the events; a module's own context whose `allow` and `isOn` refuse it where it is off; `essential` modules), administration over MCP opened per organization, long capabilities deferred to tasks, task contexts that re-check an app's grant through `Identity.delegation` (AT-13, AT-28, AT-29, AT-50) | done ([decision 0024](../../docs/decisions/0024-services-per-organization.md)) |
| K2 | The live channel: listeners told of each event after its commit, in this process (`Events.listen`); the connections' hub with the filter by readable subject, replay from the outbox and rechecks (`events/live.ts`); the WebSocket server (`websocket.ts`). Fed from the bus between machines by N3 | done ([decision 0037](../../docs/decisions/0037-live-channel.md)) |
| A1 | The `ModelService` port and `MODELS`, the manifest's `models` checked at start, `SECRETS`, availability per caller, the loaded manifests in each module's context, modules made for the tests | done, with `modules/models` |
| A6 | The manifest's `aiFeatures` (`ModelFeatureDeclaration`: name, description, uses, what it sends, when it runs, whether the quick set-up proposes it), checked at start: every use in exactly one feature of its module ([decision 0054](../../docs/decisions/0054-ai-features-are-turned-on.md)) | done, with `modules/models` |
| X4 | The catalog lists, for each channel a capability leaves out, its reason, and drops the reason where the organization opened administration to MCP; the task capabilities say why they are not steps of flows (AGT-01). The check of every definition is `scripts/capabilities.mjs` | done |
| G2 | The `LOCALIZATION` resolver supplies the context for authenticated calls. The queue stores a snapshot at enqueue and rechecks permissions at run time. The module supplies the configuration definitions. | implemented with [localization](../../modules/localization/README.md) |
| X1 | Outside subscriptions: capabilities, signed deliveries on `events.outside`, access before each attempt, retries, pausing, the log, the test delivery, the cursor, task events and callbacks (AGT-03, AGT-04, AGT-06's callback) | done ([decision 0038](../../docs/decisions/0038-outside-subscriptions.md)) |
| N2 | The cluster: its row, authority, version and features; tokens; joining (CL-02, CL-08); what each role is given (CL-03); the roster and heartbeats; removal (CL-04); the control listener and the agent; the node file | in progress on `wp/n2-cluster`. The bus (N3), roles as processes and the gateway (N5) build on it |
| U4 | The brand's settings (`workspace.brand.*`, `config/brand.ts`): definitions, limits and defaults, the ramp a color gives and the contrast rule every interface pack is checked against; with `interfaces` and `modules/admin` | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The execution context is passed, never stored: no singleton knows a current user
- Imports no domain
- Settings are read here and nowhere else
