# Automation

Flows across modules, and later Workspace Script.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, F1 to F4, G4, WA4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AG-06, AG-07, AG-08, EVT-04, EVT-06, GLB-030, GLB-032 |
| Read first | [Automation](../../docs/design/automation.md) |
| Depends on | `platform/server-core` (events, tasks, the capability registry); later `modules/authorization`, `modules/drive` |
| Today | `server/`: flows of one starter and one step, both from the registry, kept in both databases (migration 9); runs as tasks of the `automation` queue, as the flow's owner, through the pipeline with the flow and event as the idempotency key; loops stopped by the chain of work and a pace of 30 runs a minute ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). `automation.flow.*` and `automation.run.list` over HTTP and MCP. No builder and no page yet (F1). |

## Owns

- The flow definition and its schema; flows as a resource type
- The engine: starters, steps, conditions, AI steps, runs and their history
- Workspace Script and its isolated runtime, when that exists

## Offers to others

- `automation.flow.create`, `list`, `update`, `delete` and `automation.run.list`; the starter and step lists built from the registry

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | One starter from a module's event running a capability of another, with loop control (AT-33, AT-34) | done |
| F1 | The flow as a file; putting it together from steps; running as the person; run history | planned |
| F2 | Describing a flow in words; AI steps; templates | planned |
| F3 | Durable runs, approvals, schedules; organization flows | planned |
| F4 | Smart tables, outside connections, agents over A2A | planned |
| WA4 | The agent starter and the agent step; flows the Workspace Agent proposes; approvals it answers by rule ([decision 0033](../../docs/decisions/0033-flows-and-the-agent.md)) | planned |
| Later | Workspace Script | planned |
| G4 | Zoned schedules with their daylight saving policy, business calendar and versions; one run per planned occurrence (GAT-16) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A flow is data, never code
- A reference passed between steps passes no permission
- A model drafts a definition and runs nothing
