# Server core

What runs modules on the server: dependency injection, the module lifecycle, the registries, the execution pipeline, configuration, the outbox and the audit record.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W2, W3, W6, W7, W14, N2, N3, G2, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DI-01 to DI-04, CAP-01 to CAP-06, EXT-03, EXT-11, CFG-01 to CFG-08, ENV-01 to ENV-06, EVT-01, EVT-02, EVT-05, EVT-06, GLB-008, GLB-010, GLB-018 |
| Read first | [Architecture, sections 6, 7, 12 and 16](../../docs/architecture.md#6-server-composition) |
| Depends on | `platform/core`, `platform/database` |
| Today | `platform/server-core/src/`: the process's settings (`config.ts`) and the configuration service with its loader, definitions, store contract and sealed secrets (`config/`), the identity seam, the module contract with manifests and tokens, the checks of every manifest (`manifest.ts`), the host that checks and starts modules, the capability registry and its pipeline, ports between modules. |

## Owns

- Module manifests, injection tokens, start-up checks, lifecycle
- The capability registry and the eight stages every call goes through
- Configuration definitions, the environment loader, the store, secrets
- The outbox, the event envelope, delivery, and the audit record written with each command

## Offers to others

- `registerModule`, the registries, `ExecutionContext` construction, `IConfigService`, `ISecretStore`, the event bus

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W2 | Registry and pipeline; the tools become capabilities (AT-27, AT-37). The page's routes follow in W5 | done |
| W3 | Manifests, tokens, scopes, start-up checks; a host that starts without Office and Drive (AT-25, AT-31, AT-32) | done. Audit joins with W7, per-organization enablement with W6 |
| W6 | Configuration definitions, loader, store, secrets (AT-39 to AT-46, AT-48, AT-49); with `modules/admin` | done in `src/config/` ([decision 0012](../../docs/decisions/0012-settings-and-secrets.md)). AT-48 waits for a module that changes a setting's meaning |
| W7 | Outbox, envelope, delivery, loop control (AT-21, AT-33, AT-34); with `modules/automation` | planned |
| G2 | The localization context resolved from the session and carried in the `ExecutionContext` of requests and tasks; the `WORKSPACE_I18N_…` and `WORKSPACE_TIME_DEFAULT_ZONE` definitions (GAT-05) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The execution context is passed, never stored: no singleton knows a current user
- Imports no domain
- Settings are read here and nowhere else
