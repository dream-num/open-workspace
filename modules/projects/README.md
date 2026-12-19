# Projects

A person can start with a name, collect material, work with colleagues and prepare a report. They can archive the result without configuring a model or sending a request for approval.

[Design](DESIGN.md) · [Plan](PLAN.md) · [Project ownership](../../docs/decisions/0122-projects.md)

| | |
| --- | --- |
| Requirements | MOD-01, AGF-011, AGF-018, AGP-031, GLB-021, GLB-045, DEC-BP-001, DEC-AT-117 |
| Today | One app, project store and authorization path. Project assembly and project-linked records run in the same optional module. |
| Depends on | Shared contracts, server and client hosts, localization, SQL repositories and blob storage. Source modules participate through ports and their registered capabilities. |

## Entry points

Open `#/projects` to search and filter projects. Select **New project** to start from scratch or consult an archived project. Select the people to involve. Creating a team calendar, group, group mail address or Chat space is optional. Check every selected integration after a partial failure before retrying it.

A project at `#/projects/p/<id>` has an overview, communication, stakeholders, progress, related projects, approvals, review, past projects and automation. The list links to the secondary [outcome register](client/Records.tsx) at `#/projects/records`. Start a request in the project’s Approvals tab. The register and Chat no longer start standalone decisions. Existing decisions, rationale, proposals, policies and execution records retain their business meaning. There is no second application or legacy tool namespace.

The overview opens with the next action and the current status of readable project tasks, including undated ones. Select a task state for its list. Materials show the Drive thumbnail when it matches the linked version. The dashboard also shows the latest linked approvals, follow-ups and the next 30 days of events. A linked group or space displays recent messages for members with Chat access. People with posting rights can reply in an active project.

Communication, stakeholders, progress and approvals are direct tabs. More opens related projects, prior examples, retrospective and automation. In Progress, Link schedule lets a person choose one event or recurring series, or follow an entire calendar. Events linked both ways appear once.

When a linked Office file changes, **Compare versions** opens the linked revision beside the latest version. If additional revisions are available, use **Compare with** to choose another one. The project keeps its original link. Opening and closing the comparison leaves the file unchanged.

A department administrator with `projects.policies.draft` may prepare their own policy drafts for the assigned departments. The service checks the old and new scope on edits. This grant leaves other authors' drafts, Drive permissions and the separate publication check unchanged.

## Ownership

[Project operations](server/project-capabilities.ts) expose the same checks to the page and programs. See the [project contract](../../platform/core/src/projects.ts) and [record contract](../../platform/core/src/project-records.ts). [Authorization](../authorization/README.md) controls initiation and sharing. Groups and project access are independent. [Approvals](../approvals/README.md) owns templates and routing. [Calendar](../calendar/README.md) owns event edits. [Knowledge](../knowledge/README.md) stores schedule history when installed. [Studio](../automation/README.md) runs automations. Every operation runs as the acting person or delegated agent.
