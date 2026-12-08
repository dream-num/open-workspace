# 0088 Time in decisions: six times, availability, and no project-management module in Phase 1

Date: 2026-12-08. Status: accepted (BP71, Plan 2026-12-08 Part Z.15). Extends [decision 0029](0029-calendar-and-todos.md), [decision 0081](0081-bitemporal-knowledge-access.md), and [decision 0084](0084-phase-1-boundary.md).

## Context

Real organizational decisions unfold across time: vendor quotes expire before a nominal deadline, underlying data goes stale, temporary approvals lapse and must be re-decided or superseded, execution plans slip past milestones, assumptions break when external facts shift, recurring reviews follow fiscal cadences, outcomes lag weeks behind execution, and key people may be unavailable before an option closes.

Open Workspace already has bitemporal knowledge (`BP68`), calendars and free/busy (`L1`, `L2`, `CL`), to-dos with due dates and planned blocks (`L2`), Univer Bases smart tables with a Gantt view (`modules/office`), and the ontology's `Project` entity. Adding a standalone project-management module in Phase 1 would duplicate smart tables, Gantt views, and to-dos while breaching the Phase 1 boundary ([decision 0084](0084-phase-1-boundary.md)).

## Decision

1. **Six times and one availability constraint modelled as fields and checks on `modules/decisions` (Part Z.15).**
   - **When to decide:** each option may carry a closing time; the decision carries its **last responsible moment** (latest time to decide without losing an option) and **cost of delay** (a sentence or amount per period), driving Part K attention priority (up to `P0` when configured for the decision type).
   - **Information freshness:** each decision type declares maximum freshness for its materials; briefs warn when pinned materials are older than that threshold and offer to refresh refreshable sources while preserving the pinned `knownAt` snapshot (`BP68`).
   - **Validity and supersession:** decisions carry `effectiveFrom` and optional `effectiveUntil`; lapsing decisions raise advance re-decision items by the type's lead time; newer decisions link via `supersedes` so bitemporal precedent searches know which decision was in force on any historical date.
   - **Execution over time:** no project-management module is built in Phase 1. A decision's execution plan is its linked `modules/todos` tasks (with due dates and planned blocks), a Univer Bases smart table created from the `"execution plan"` template (columns: milestone, start, end, owner, depends on, status, actual end; viewed as a Gantt chart), or both.
     - Any project's schedule smart table can serve decisions in three ways at once under live reader rights: as pinned **material** (cited down to record and field, highlighting diffs when the cited record later moves), as a **watch condition** on chosen fields, or as the decision's own **execution plan**. A reader without access to the schedule sees that a schedule was cited, never its dates or content.
     - The ontology's `Project` type links a project's schedule table, decisions (`partOf` filter gives the project's decision log), tasks, meetings, and Drive folder.
     - Milestones slipping past a configurable threshold raise a review item (`"the plan has slipped by N days; review the decision?"`), critical milestones act as watch conditions, and slipped dependent decisions surface on downstream decisions.
   - **Cadence:** recurring decision types align to the organization's calendar (fiscal year, quarters, sprints); before each occurrence, the secretary opens the decision, gathers the period's materials and precedents, and prepares the brief ahead of the linked calendar meeting.
   - **Outcome lag and leading indicators:** each decision type declares its expected **outcome lag** (setting the default review date, `Z.7`) and earlier **leading indicators** (measures or external record fields watched like assumptions).
   - **Availability constraint:** briefs and execution plans surface whether deciders and executors are free or busy before an option closes, read from Calendar free/busy (`L1`, `CL`) and open to-dos under each person's privacy settings — busy or free only, never calendar event titles or content.

2. **Reversibility, assumptions, watch conditions, and dependencies.**
   - Each decision records **reversibility** (`reversible`, `costly to reverse`, `irreversible`), governing required rigor (materials, consulted people, rationale).
   - **Assumptions** attach typed **watch conditions** (a knowledge fact, a business record field from `Y.4`, a smart-table record field from any project schedule, a date, or a measure); when a watch condition trips, the decision's review is brought forward with the reason.
   - **Dependencies** link decisions to upstream and downstream decisions so reopening or superseding an upstream decision raises a review item on its dependents.

3. **Model-free operation and aggregate measures.**
   - Every time field, freshness check, validity reminder, slip detection, watch trigger, availability flag, and `Z.11` aggregate time measure (decisions past last responsible moment, lapsed without re-decision, slipped plans, time from assumption change to review — under `S.1`) works with zero model configured. Only narrative brief wording and plan summaries require a model.

## Alternatives

- **Build a dedicated `modules/projects` project-management module in Phase 1 (refused).** Duplicates Univer Bases' existing Gantt chart, `modules/todos` tasks/schedules, and the ontology's `Project` container; violates the Phase 1 boundary ([decision 0084](0084-phase-1-boundary.md)).
- **Treat deadlines as the only time field on a decision (refused).** Misses expiring options, lapsing temporary approvals, stale evidence, slipping execution milestones, and delayed business outcomes.

## Consequences

- `BP83` implements the time fields, `"execution plan"` smart-table template and record-level diff reading in `modules/office`, watch-condition monitoring in `modules/knowledge`, availability checks across `modules/calendar` and `modules/todos`, cadence scheduling, and `Z.11` time measures.
- `docs/glossary.md` defines `last responsible moment`, `cost of delay`, `reversibility`, `validity window`, `supersession`, `execution plan`, `cadence`, `outcome lag`, `leading indicator`, and `assumption and watch condition`.
