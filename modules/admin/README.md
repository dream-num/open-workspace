# Admin

Administration as an API, with an interface on top that can be replaced. Modules contribute their settings, actions and pages.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W6, W13, W15, X5, U4, G2, G9, R8, N2, EN1 (the audit filtered and exported), EN2 (approvals), EN3 (why can or cannot, the held restore), in the [roadmap](../../docs/roadmap.md) |
| Requirements | ADM-01 to ADM-06, AGF-010, ENV-05, GLB-016, GLB-059, EXT-02, EXT-10 |
| Read first | [Architecture, section 12](../../docs/architecture.md#12-configuration-environment-and-admin) |
| Depends on | `platform/server-core`; `modules/organization` and `modules/authorization` once they exist |
| Today | `server/`: the `admin.setting.*` capabilities over the configuration service, over HTTP, and to apps over MCP only where the organization opened administration (`administrative`, W9): every setting for the deployment's administrators (the `admin` scope), and for an organization's owners and administrators the settings their organization may set. `client/`: the Admin console in Google's sections (Directory, Devices, Apps, Security, Reporting, Billing, Account) with the pages modules register (a page marked `deployment` only for the deployment's administrators) and greyed places for what is not built, Apps › Overview with each service's own localized display name and status and a switch that turns it on or off for the organization (`workspace.module.turn`, W9), a form per setting drawn from its definition, with the deployment's settings shown and the organization's changed against their version ([docs/ui/admin.md](../../docs/ui/admin.md)). Apps includes Manage shared drives (W15), contributed by Drive, to manage roles, settings and locks and recover Drives without a manager. A module that contributes the page `<module>.settings` has one entry under Apps, and the console draws its settings under what the page shows, as Sites does for the company home (S4). Security includes [Developer tools](../../docs/ui/admin.md#developer-tools-x5), with the capability and event catalogs, per-organization OAuth app grants and revocation, and subscription and delivery controls (X5). Reporting has the organization's audit log and its tasks with the deployment's queues (`admin.audit.list`, `admin.event.list`, `admin.task.*`, `admin.queue.list`; `client/reports.tsx`). The first administrator is named with `pnpm admin:first` (`apps/api/src/first-administrator.ts`). Account › Brand (U4, `client/brand.tsx`, `server/brand.ts`) is where an organization's administrators set its name, logo, small mark, color, font, corner shape and the links it adds to the apps launcher, with the page wearing the changes as the preview; they are the settings `workspace.brand.*`, read by everyone's page through `admin.brand.get` and changed together with `admin.brand.update`, the images kept through the workspace's storage by `admin.brand.image.set` and served from its own address, and every change told with `admin.brand.changed`. W16 scopes the existing settings list, preview, change and history capabilities to the groups delegated to the caller. Members can read their own effective group policies. Account › Data regions and Reporting › Operations are the region module's pages, kept here because that module has no client side (G9): where the organization's data lives, the deployment's regions, moving the organization, and what the server runs on. EN1: Reporting › Audit and investigation filters by a period, a person, a file and a kind of action, shows the file a record is about, and exports what it shows as CSV or JSON with `admin.audit.export` (up to 10,000 records; a name a spreadsheet would take for a formula is written as text); it says that a downloaded copy cannot be taken back. EN3: Reporting › Backup and restore (`client/restore.tsx`, the deployment's administrators) shows the last restore, what it applied again and passed over, and releases its hold, and reads the journal of revocations back; Security › Why can or cannot (`client/access.tsx`, `server/access.ts`, `admin.access.explain`) answers for a person and a file whether they may open, change, download or share it and why. Apps › Calls is the RTC module's page for the same reason (R8, `client/calls.tsx`): the media provider and what it declares, and the checks of `rtc.deployment.check`, above the module's settings. Account › Cluster (N2, `client/cluster.tsx`) is the deployment's administrators': the cluster, its machines with their state, load and last heartbeat, removing one, and join tokens made and shown once, on the host's `workspace.cluster.*` capabilities. |

## Owns

- The Admin API and the default Admin interface
- Forms generated from configuration schemas
- The first-start command for the first administrator
- The organization's brand as the page reads it and as administrators change it (`admin.brand.*`), and its images

## Offers to others

- The admin contribution point; `admin.*` capabilities, not offered to MCP by default
- The two that are not administration and are offered to everyone on every channel, `admin.brand.get` and `admin.brand.color.check`, and the event `admin.brand.changed`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W6.1 | The Admin API over the configuration service; effective values with source and lock (AT-41, AT-42, AT-45, AT-46) | done |
| W6.2 | Generated forms; a module's contribution appears without editing a central router (AT-39, AT-40) | done: settings as forms, and pages a module registers (`AdminPage`, platform/client-core/src/admin.ts) in Google's sections. Actions a module contributes come with the first module that needs one. AT-40 holds for the deployment's administrators until W4 |
| W13 | The files page that `modules/drive` contributes (Apps › Files) | done |
| W15 | Manage shared drives and recover a managerless shared drive without opening a file | implemented; existing Admin pages are the visual reference |
| U4 | Account › Brand: the organization's name, logo, mark, color, font, corner shape and navigation links, with a preview; values that cannot be read, or could run, refused (EXT-10) | done. `apps/api/src/brand.test.ts` on SQLite and PostgreSQL over HTTP and MCP, `tests/brand.spec.ts` in the browser. No Google screen was measured for it: [docs/ui/admin.md](../../docs/ui/admin.md#brand-u4) says what the page follows |
| G2 | The pages of `modules/localization`: the organization's interface language, format region and time zone with their locks, the languages members may choose, translation overrides; the deployment's supported languages, fallback and font provider | planned |
| G9 | The pages of `modules/region`: the deployment's regions, an organization's region and its residency policies | done: Account › Data regions (`client/regions.tsx`), with the organization's region, the regions and their registration, the residency policy as the module's settings drawn under the page, and a move planned, started, followed and cancelled; Reporting › Operations (`client/operations.tsx`) for the deployment's administrators. Tested by `tests/regions.spec.ts`. Google's Data regions page was not opened while this was built, so nothing is measured against it ([docs/ui/admin.md](../../docs/ui/admin.md#regions-g9)) |
| R8 | Apps › Calls: the RTC module's provider and the deployment's checks, above its settings | done: `client/calls.tsx`, tested by `tests/calls-platform.spec.ts`, written and not run. Google's Meet settings were not opened while this was built ([docs/ui/admin.md](../../docs/ui/admin.md#calls-r8)) |
| X5 | Developer tools for the capability and event catalogs, the organization's app grants, and its subscriptions and delivery attempts | done. Security › Developer tools shows the live capability catalog and uses `workspace.subscription.*` and `workspace.delivery.list` for delivery history, pause, resume and test delivery (X1, [decision 0038](../../docs/decisions/0038-outside-subscriptions.md)). Event types show their version, resource, data schema and whether the owning service is on. An administrator can inspect a paged app grant list and revoke one grant with an explicit organization and confirmation |
| N2 | Account › Cluster: the cluster, its machines, removing one, join tokens | in progress on `wp/n2-cluster`: `tests/cluster.spec.ts`, written and not run. No Google page exists to follow ([docs/ui/admin.md](../../docs/ui/admin.md#cluster-n2)) |
| EN3 | Why can or cannot (`admin.access.explain`), Backup and restore with the hold's release (ENT-043, ENT-045) | done: `apps/api/src/operations.test.ts` on SQLite and PostgreSQL over HTTP and MCP; `tests/operations.spec.ts`, written and not run. No Google page was measured ([docs/ui/admin.md](../../docs/ui/admin.md#operations-en3)) |
| EN1 | The audit that answers: filters by period, person, file and kind, and export as CSV and JSON (ENT-013, ENT-015) | in progress: `admin.audit.export` with `server/work.test.ts`; through HTTP on SQLite and PostgreSQL in `apps/api/src/enterprise.test.ts`; the page in `tests/enterprise.spec.ts`, written and not yet run in a browser. Google's Drive log events were not measured ([docs/ui/admin.md](../../docs/ui/admin.md#audit-en1)) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Managing a module does not mean reading its content
- Never writes host files or pretends to change the environment
