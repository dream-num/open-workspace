# Localization

Which language, format region and time zone apply, for whom, and why: the setting definitions and their resolution layer by layer, the localization context of every request and task, and the language packs of every module with their overrides, validation and publishing. A person sets their own in Settings; an administrator sets the organization's and the deployment's in Admin.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | G2, G3, in the [roadmap](../../docs/roadmap.md#globalization) |
| Requirements | GLB-001 to GLB-003, GLB-008, GLB-011, GLB-013 to GLB-018, GLB-021 to GLB-026 |
| Read first | [Globalization](../../docs/design/globalization.md), [decision 0009](../../docs/decisions/0009-globalization-baseline.md), [architecture, section 12](../../docs/architecture.md#12-configuration-environment-and-admin) |
| Depends on | `platform/*`, `modules/organization`, `modules/admin` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. Nothing here yet. The page's messages are in catalogs per module (G3.1, in `platform/client-core/src/i18n` and each module's client), and the page keeps its language, of two, in the browser. |

## Owns

- The definitions of the interface language, format region, time zone and their details, with their scopes and locks
- Resolving them into a `LocalizationContext` with its trace, for requests, sessions and tasks
- Language packs: their manifests, versions, states (`complete`, `partial`, `fallback`), an organization's overrides and glossary, validation, publishing and rolling back
- The Settings page "Language and region" and the Admin pages for the organization and the deployment

## Offers to others

- `ILocalizationService`, `IMessageCatalogRegistry`, the context in `ExecutionContext`
- `localization.preferences.get`, `localization.preferences.update`, `localization.context.resolve`, `localization.catalog.list`, `localization.catalog.validate`, `localization.catalog.publish`
- The events `localization.preferences.changed` and `localization.catalog.published`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| G2 | The definitions on the configuration service, resolution with its trace, the context in requests and tasks, Settings and Admin pages (GAT-01, GAT-05 to GAT-08) | planned |
| G3.1 | Messages with ids in catalogs per module; English and Chinese complete; the other 17 of Univer's languages in place, falling back to English (GAT-09, GAT-10) | done on the page; the server's messages come with the first server text a person reads (W8) |
| G3.2 | Packs an administrator publishes, overrides and glossary, rollback; the other 17 finalized at once (GAT-03, GAT-08, GAT-11) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No table of settings of its own: the configuration service keeps the values
- A language is offered only with packs; a language without them is not listed as supported
- An override changes texts, never an id, an error code, an action or a policy
- Nothing about a person's language or time zone moves data or changes a stored document
