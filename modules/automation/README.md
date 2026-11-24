# Automation

Flows across modules, and later Workspace Script.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, F1 to F4, G4, WA4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AG-06, AG-07, AG-08, EVT-04, EVT-06, GLB-030, GLB-032, GLB-034; [FLW-001 to FLW-053](../../docs/requirements-flows.md) |
| Read first | [Automation](../../docs/design/automation.md) |
| Depends on | `platform/server-core` (events, tasks, the capability registry); later `modules/authorization`, `modules/drive` |
| Today | `server/`: flows of one starter and one step, both from the registry, kept in both databases (migration 9); runs as tasks of the `automation` queue, as the flow's owner, through the pipeline with the flow and event as the idempotency key; loops stopped by the chain of work and a pace of 30 runs a minute ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). File-backed flows also keep revisions, runs and step results in both databases (migration 70). Migration 71 creates a private Drive file for each W7 flow under its existing ID, imports its run history and lets queued W7 tasks finish. New one-step flows use the same file format. The W7 operations are available over HTTP, MCP and the CLI. `contracts/` defines F1's Open Workflow documents, operations and events for the runtime and client. The Flows app provides the editor, run history and Admin page. Flows on a schedule (G4): a cron starter read in a named time zone with a policy for skipped and repeated hours, an optional business calendar at a pinned version and a policy for missed occurrences, all fixed at turn-on and kept in `automation_documents.schedule` (migration 166); one waiting task per flow starts one run per planned occurrence (`server/schedule.ts`). The editor shows such a starter and has no form for its times yet. |

## Owns

- The flow definition and its schema; flows as a resource type
- The engine: starters, steps, conditions, AI steps, runs and their history
- Workspace Script and its isolated runtime, when that exists
- The Flows app: the launcher entry and the panel beside Copilot's in every app, Discover, My flows and Activity, the flowchart editor and the checks before turning on ([decision 0034](../../docs/decisions/0034-flows.md))

## Offers to others

- `automation.flow.create`, `list`, `update`, `delete` and `automation.run.list`; the starter and step lists built from the registry
- `automation.schedule.preview`: when a cron schedule would run in a zone and why an occurrence would not; the event `automation.flow.rescheduled`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | One starter from a module's event running a capability of another, with loop control (AT-33, AT-34) | done |
| F1 | The Flows app and its client; the flow as a file with versions; the flowchart editor by insertion; Check if, branches and loops; the checks before turning on; test runs; run history and Activity; failures people can act on (FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12) | done. The runtime, editor and Admin page are implemented. Existing W7 flows migrate on both databases. The editor follows the [desktop Workspace Studio measurements](../../docs/ui/flows.md) for the panel, step cards and fields. Workspace Studio has neither a phone layout nor a dark theme, so those follow the design standard and the dark tokens. |
| F2 | Describing a flow in words; AI steps (Ask, Extract, Summarize, Classify, Write, Decide); Discover's templates; running from Copilot with @ (FAT-02, FAT-07, FAT-09, FAT-10) | planned |
| F3 | Durable runs with Temporal's semantics on the workspace's queues: waits, approvals, schedules, resuming from a failed step; organization flows | planned |
| F4 | Smart tables, outside connections, agents over A2A | planned |
| WA4 | The agent starter and the agent step; flows the Workspace Agent proposes; approvals it answers by rule ([decision 0033](../../docs/decisions/0033-flows-and-the-agent.md)) | planned |
| Later | Workspace Script | planned |
| G4 | Zoned schedules with their daylight saving policy, business calendar and versions; one run per planned occurrence (GAT-16) | done on the server and for programs: `server/schedule.ts`, tested on both databases in `apps/api/src/schedules.test.ts` and through HTTP and MCP in `apps/api/src/time.test.ts`. The page shows a schedule and turns it on; the form that edits its times follows Workspace Studio's "On a schedule" and is not built |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A flow is data, never code
- A reference passed between steps passes no permission
- A model drafts a definition and runs nothing
