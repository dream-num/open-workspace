# Region

Where an organization's data lives and may go: the regions the operator registered, which one an organization belongs to, residency policies for storing, processing and sending, the checks before protected data is handled, and moving an organization to another region as a process of its own.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | G9, BP38 (Phase 1 at-rest service coverage, department/OU data regions & compliance summary), in the [roadmap](../../docs/roadmap.md#globalization) |
| Requirements | GLB-043 (reported only), GLB-054 to GLB-060 |
| Read first | [Globalization, section 10](../../docs/design/globalization.md#10-regions-and-residency), [decision 0009](../../docs/decisions/0009-globalization-baseline.md) |
| Depends on | `platform/*`; its pages are in `modules/admin` |
| Today | `server/`: the deployment's own region from `WORKSPACE_REGION_ID` (`local-primary` without it) and the regions its administrators register (`region.region.list`, `.register`, `.remove`); each organization's region, which only a completed move changes (`region.assignment.get`); the residency policy as three settings that narrow from the deployment to the organization (`region.storeRegions`, `region.processRegions`, `region.sendDestinations`); the check, asked without doing anything by `region.residency.check` and provided to the other modules as the `REGION_POLICY` port of `platform/server-core`, which refuses before anything runs and writes each refusal to the audit log; moving an organization (`region.migration.plan`, `.get`, `.list`, `.execute`, `.cancel`) as a task of the `region` queue that goes on from where it stood, with the transport to another region as a port nothing provides yet; and the operations view (`region.operations.get`). The queries are on HTTP, MCP, the command line and flows; the rest is administration. Its pages are Admin's Account › Data regions and Reporting › Operations. Two fixtures for the tests stand for the services that ask the check and for a second region (`server/fixture.ts`). **No other module asks the check yet**: each does in its own package ([DESIGN.md](DESIGN.md#who-asks-the-check)). No font set is managed: the operations view says so. X9: its runbook for an administrator's agent, `skills/admin-regions`, is added to the server's skills as it starts. |
## Owns

- `RegionRecord` (the design's `DeploymentRegion`), `AssignmentRecord` (`WorkspaceRegionAssignment`), the residency policy as settings, `MigrationRecord`
- The check other modules call before they store, process or send protected data
- Moving an organization: the checks, the plan, the cut-over, the switch, the old copies
- The operations view of what the server runs on

## Offers to others

- `REGION_POLICY` (`platform/server-core/src/region.ts`): `check`, `decide`, `regionOf`, `declareProviders`
- `REGION_TRANSPORT` (`server/transport.ts`): what carries an organization's data to another region, for whoever runs several to provide
- `region.region.list`, `region.assignment.get`, `region.residency.check`, on every channel
- `region.region.register`, `.remove`, `region.migration.plan`, `.get`, `.list`, `.execute`, `.cancel`, `region.operations.get`: administration, on MCP only where an organization opened it
- The events `region.policy.changed`, `region.region.registered`, `region.region.removed`, `region.assignment.changed`, `region.migration.changed`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| G9.1 | Regions, the organization's region, policies, `local-primary` for a deployment on one machine; the Admin pages | done (GAT-01 for the region, in `apps/api/src/regions.test.ts`) |
| G9.2 | The check, and the port the API, the queue, the worker, search, exports and outside connections ask it through (GAT-30) | done for the check, the port and the region module's own operations; the other modules ask it in their own packages |
| G9.3 | Moving an organization (GAT-31); the operations view of versions and providers (GAT-32) | done with a second region stood in; a move between two real deployments waits for the transport of N9 |
| BP38 | Organization-wide at-rest data region coverage across all 10 Phase 1 services (`region.compliance.report`), capability pipeline residency gate, department/OU region assignments with subtree inheritance (`region.department.{list,set,clear}`, `region.department.changed`, migration 576), and Admin › Account › Data regions compliance/department/tester UI (ORG-BP-003) | done (`apps/api/src/org-region-sites-bp38.test.ts`, `tests/org-region-sites-bp38.spec.ts`) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A region is a fact the operator registers, never something a client reports
- Changing a language, a format region or a time zone moves no data; neither does writing another region's id anywhere
- When the check cannot be made, the work stops; it is not done in an unknown place
- A policy is a technical limit. It does not claim that any law is met
- Only a completed move changes which region an organization belongs to
