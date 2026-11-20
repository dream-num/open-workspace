# Region

Where an organization's data lives and may go: the regions the operator registered, which one an organization belongs to, residency policies for storing, processing and sending, the checks before protected data is handled, and moving an organization to another region as a process of its own.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | G9, in the [roadmap](../../docs/roadmap.md#globalization) |
| Requirements | GLB-055 to GLB-060 |
| Read first | [Globalization, section 10](../../docs/design/globalization.md#10-regions-and-residency), [decision 0009](../../docs/decisions/0009-globalization-baseline.md) |
| Depends on | `platform/*`, `modules/organization`, `modules/admin` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started. Every deployment is one place: its `.data` directory. |

## Owns

- `DeploymentRegion`, `WorkspaceRegionAssignment`, `ResidencyPolicy`
- The check other modules call before they store, process or send protected data
- Moving an organization: the check, the plan, the cut-over, the old copies

## Offers to others

- `IRegionPolicyService`
- `region.assignment.get`, `region.migration.plan`, `region.migration.execute`, administrative and not offered over MCP
- The event `region.policy.changed`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| G9.1 | Regions, the organization's region, policies, `local-primary` for a deployment on one machine; the Admin pages | planned |
| G9.2 | The checks in the API, the queue, the worker, search, exports and outside connections (GAT-30) | planned |
| G9.3 | Moving an organization (GAT-31); the operations view of versions and providers (GAT-32) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A region is a fact the operator registers, never something a client reports
- Changing a language, a format region or a time zone moves no data
- When the check cannot be made, the work stops; it is not done in an unknown place
- A policy is a technical limit. It does not claim that any law is met
