# Admin

Administration as an API, with an interface on top that can be replaced. Modules contribute their settings, actions and pages.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W6, W13, W15, G2, G9, EN1 (the audit filtered and exported), EN2 (approvals), EN3 (why can or cannot, the held restore), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ADM-01 to ADM-06, ENV-05, GLB-016 |
| Read first | [Architecture, section 12](../../docs/architecture.md#12-configuration-environment-and-admin) |
| Depends on | `platform/server-core`; `modules/organization` and `modules/authorization` once they exist |
| Today | `server/`: the `admin.setting.*` capabilities over the configuration service, over HTTP, and to apps over MCP only where the organization opened administration (`administrative`, W9): every setting for the deployment's administrators (the `admin` scope), and for an organization's owners and administrators the settings their organization may set. `client/`: the Admin console in Google's sections (Directory, Devices, Apps, Security, Reporting, Billing, Account) with the pages modules register (a page marked `deployment` only for the deployment's administrators) and greyed places for what is not built, Apps › Overview with each service's status and a switch that turns it on or off for the organization (`workspace.module.turn`, W9), a form per setting drawn from its definition, with the deployment's settings shown and the organization's changed against their version ([docs/ui/admin.md](../../docs/ui/admin.md)). Apps includes Manage Team Drives (W15), contributed by Drive, to manage roles, settings and locks and recover Drives without a manager. Reporting has the organization's audit log and its tasks with the deployment's queues (`admin.audit.list`, `admin.event.list`, `admin.task.*`, `admin.queue.list`; `client/reports.tsx`). The first administrator is named with `pnpm admin:first` (`apps/api/src/first-administrator.ts`). Settings per group (W16, [decision 0047](../../docs/decisions/0047-group-settings-are-limits.md)): `admin.setting.*` take scope `group` with the group's id, for the organization's administrators and the group's own, and `admin.setting.explain` says where a value in effect comes from, layer by layer and group by group; a module's settings page chooses the whole organization or a group in a column beside the settings, as Google's console chooses a unit or a configuration group, shows which group a value or lock comes from and what a change would do before it is saved, and lets a place lock a setting for those below; a group's administrators see their groups' settings and the Groups page alone. |

## Owns

- The Admin API and the default Admin interface
- Forms generated from configuration schemas
- The first-start command for the first administrator

## Offers to others

- The admin contribution point; `admin.*` capabilities, not offered to MCP by default

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W6.1 | The Admin API over the configuration service; effective values with source and lock (AT-41, AT-42, AT-45, AT-46) | done |
| W6.2 | Generated forms; a module's contribution appears without editing a central router (AT-39, AT-40) | done: settings as forms, and pages a module registers (`AdminPage`, platform/client-core/src/admin.ts) in Google's sections. Actions a module contributes come with the first module that needs one. AT-40 holds for the deployment's administrators until W4 |
| W13 | The files page that `modules/drive` contributes (Apps › Files) | done |
| W15 | Manage Team Drives and recover a managerless Drive without opening a file | implemented; reference measurements pending |
| W16 | Settings per group: the group scope in the `admin.setting.*` capabilities, `admin.setting.explain`, the column that chooses the organization or a group, a group's administrators' console (WAT-25) | done |
| G2 | The pages of `modules/localization`: the organization's interface language, format region and time zone with their locks, the languages members may choose, translation overrides; the deployment's supported languages, fallback and font provider | planned |
| G9 | The pages of `modules/region`: the deployment's regions, an organization's region and its residency policies | planned |
| X5 | The developer page: the catalog of capabilities and events, the organization's apps with their grants, subscriptions with their deliveries. Builds on `workspace.subscription.*` (list, get, update to pause and resume, delete), `workspace.delivery.list` and `workspace.event.list`, which give administrators every subscription of the organization (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)); the queue `events.outside` already shows in Reporting › Tasks | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Managing a module does not mean reading its content
- Never writes host files or pretends to change the environment
