# Projects

A person can start with a name, collect material, work with colleagues and prepare a report. They can archive the result without configuring a model or sending a request for approval.

[Design](DESIGN.md) · [Plan](PLAN.md) · [Project ownership](../../docs/decisions/0122-projects.md)

| | |
| --- | --- |
| Requirements | MOD-01, AGF-011, AGF-018, AGP-031, GLB-021, GLB-045, DEC-BP-001, DEC-AT-117 |
| Today | One app, project store and authorization path. Project assembly and project-linked records run in the same optional module. |
| Depends on | Shared contracts, server and client hosts, localization, SQL repositories and blob storage. Source modules participate through ports and their registered capabilities. |

## Entry points

Open `#/projects` to search and filter projects. Select **New project** to start from scratch or consult an archived project. Select the people to involve. Each project includes a calendar. A group, group mail address or Chat space is optional. Check every selected integration after a partial failure before retrying it.

A project at `#/projects/p/<id>` has an overview, communication, stakeholders, progress, related projects, approvals, review, past projects and automation. The list links to the secondary [outcome register](client/Records.tsx) at `#/projects/records`. Start a request in the project’s Approvals tab. The register and Chat no longer start standalone decisions. Existing decisions, rationale, proposals, policies and execution records retain their business meaning. There is no second application or legacy tool namespace.

Open a project to see a private brief with recent progress, unresolved differences and risks. Each entry links to the underlying source. The next row shows the next action and the current status of readable project tasks, including undated ones. Select a task state for its list. Materials show the Drive thumbnail when it matches the linked version. The dashboard also shows the latest linked approvals, follow-ups and the next 30 days of events. A linked group or space displays recent messages for members with Chat access. People with posting rights can reply in an active project.

**Relationship graph** shows your readable links, their origin, time and version. The diagram groups paths by type. Choose a colored legend entry to isolate a type, then choose it again to restore all types. **List** offers the same paths on small screens. Choose **Find related projects I can see** to discover shared objects, members or direct references. Choosing **Compare** adds a temporary second root. Removing it drops its evidence. Nothing is shared by comparison.

**Review and share** opens the independent review document for inspection and then the standard Drive sharing dialog with viewer access selected. Sharing the document does not grant access to the project or its original sources.

**Ask about this project** opens a private secretary draft. Type `@` to choose another project or a skill. Follow-ups inherit the previous project selection until you exit or select a new project. Each original app still checks access. Opening the graph, asking a question or archiving never notifies a collaborator or grants them additional access.

The secretary automatically refreshes the discussion in **Overview** and **Communication** while the page is visible. Linked groups and spaces contribute recent messages the reader can open. Personal conversations, mail and comments contribute only explicitly saved, still readable excerpts. When model use is allowed, the secretary can condense linked group messages. The brief also works from direct quotes and task dates. Nothing in the brief changes a stance, creates a proposal or contacts other people.

Project history keeps old links, policies, formal approvals and open requests. New independent records require the optional project governance suite. Existing linked requests stay on their formal record. Ordinary chat, comment threads, assistant turns and minutes do not create new proposals or prompt participants to take a stance. Adding contributors to a project does not enroll them in an existing consultation.

Communication, stakeholders, progress, approvals and the relationship graph are direct tabs. More opens related projects, prior examples, retrospective and automation. In Progress, Link schedule lets a person choose one event or recurring series, or follow an entire calendar. Events linked both ways appear once.

In **New project** or **Edit project**, a manager can record an optional objective, acceptance criteria and deadline. In **Progress** a project editor can add a dated milestone, link readable tasks, mark it achieved and manage predecessor relationships. The percentage uses achieved milestones when present, otherwise completed visible tasks. Only the visible task counts appear under each milestone. The estimated finish is the end of the last scheduled unfinished task.

**Progress** opens a list. Use **Create** to start a task, event, milestone or instant meeting, or to link existing sources. The Calendar tab uses Calendar's own views, quick entry, full editor and drag controls. The project calendar and its task list are selected by default. **Show my calendar** overlays the current viewer's primary calendar locally. Selecting a task opens its schedule and related meetings. **Meet now** creates a room without a calendar entry. **Schedule meeting** starts a Calendar draft with the task title and a Meet link. Choose a repeat rule and add or remove guests before saving. **Add stakeholders** adds other project participants once. Inviting a guest grants no project or task access.

**Gantt** uses one compact track for appointments. Select a day with several events to choose one. Event details can promote a linked series to its own row. A video marker opens the corresponding occurrence on its task. Select a milestone diamond to edit it, or link an existing milestone in a task. Drag across dates in the header to start a new task. Expand Plan, Dependencies or Milestone as needed. Compare plan shows gray project-only dates. Dragging or resizing the colored bar changes the Calendar task, dragging the gray bar changes its baseline, and dragging a deadline diamond changes the due date. Drag a connector to a successor to add a dependency. A red arrow flags a conflict. Rescheduling leaves other tasks in place.

**Overview**, **Focus** and **All connections** control graph density. For a dense project, Overview shows totals by relationship and curves between types. Select a total to inspect that relationship. Selecting a node focuses on direct connections. Select a row in the side panel to move to that object or its link icon to inspect the source. Solid links come from readable records. A dashed match shows an explicit, unambiguous title in a readable quote as a possible mention. Neither matching nor navigation writes a link or notifies anyone.

When a linked Office file changes, **Compare versions** opens the linked revision beside the latest version. If additional revisions are available, use **Compare with** to choose another one. The project keeps its original link. Opening and closing the comparison leaves the file unchanged.

A department administrator with `projects.policies.draft` may prepare their own policy drafts for the assigned departments. The service checks the old and new scope on edits. This grant leaves other authors' drafts, Drive permissions and the separate publication check unchanged.

## Ownership

[Project operations](server/project-capabilities.ts) expose the same checks to the page and programs. See the [project contract](../../platform/core/src/projects.ts) and [record contract](../../platform/core/src/project-records.ts). [Authorization](../authorization/README.md) controls initiation and sharing. Groups and project access are independent. [Approvals](../approvals/README.md) owns templates and routing. [Calendar](../calendar/README.md) owns event edits. [Knowledge](../knowledge/README.md) stores schedule history when installed. [Studio](../automation/README.md) runs automations. Every operation runs as the acting person or delegated agent.
