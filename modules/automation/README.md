# Automation

Flows across modules, and later Workspace Script.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, F1 to F4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AG-06, AG-07, AG-08, EVT-04, EVT-06 |
| Read first | [Automation](../../docs/design/automation.md) |
| Depends on | `platform/server-core`, `modules/authorization`, `modules/drive` |
| Today | Nothing. Pages tell each other about changes inside one browser. |

## Owns

- The flow definition and its schema; flows as a resource type
- The engine: starters, steps, conditions, AI steps, runs and their history
- Workspace Script and its isolated runtime, when that exists

## Offers to others

- `automation.flow.*` capabilities; the starter and step lists built from the registry

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | One starter from a module's event running a capability of another, with loop control (AT-33, AT-34) | planned |
| F1 | The flow as a file; putting it together from steps; running as the person; run history | planned |
| F2 | Describing a flow in words; AI steps; templates | planned |
| F3 | Durable runs, approvals, schedules; organization flows | planned |
| F4 | Smart tables, outside connections, agents over A2A | planned |
| Later | Workspace Script | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A flow is data, never code
- A reference passed between steps passes no permission
- A model drafts a definition and runs nothing
