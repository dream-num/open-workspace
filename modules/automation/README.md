# Automation

Flows across modules, and later Workspace Script.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, F1 to F4, G4, WA4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AG-06, AG-07, AG-08, EVT-04, EVT-06, GLB-030, GLB-032; [FLW-001 to FLW-053](../../docs/requirements-flows.md) |
| Read first | [Automation](../../docs/design/automation.md) |
| Depends on | `platform/server-core` (events, tasks, the capability registry and its dry check, the documents port, the models port, configuration); `platform/client-core` (the panels); later `modules/authorization` |
| Today | `server/`: W7's flows of one starter and one step stay as they were (migration 9). F1: a flow is a Drive file of kind `flow` whose content is an Open Workflow document; beside it the module keeps what runs, each revision it was shown, the runs and each step of each run (migration 70). `automation.flow.verify` checks a revision against the DSL subset F1 runs and the registry as its owner sees it now, through the pipeline's dry check (`registry.check`); turning on records the verified revision and whom it runs as. Runs are tasks of the `automation` queue that interpret the revision step by step through the pipeline, keyed by run and step, with Check if, loops and limits; test runs preview or wait for a confirmation; a failed step says what fixes it and a run resumes from it; a flow that keeps failing tells its owner once and is paused. F2: the AI steps (Ask, Extract, Summarize, Classify, Write, Decide) through the models module, `automation.flow.draft` from words, templates. `client/`: the Flows app at `#/flows` (Discover, My flows, Activity), the panel beside every page, the flowchart editor, run pages and Admin › Apps › Flows. `server/fixture.ts` stands in for mail, sheets and chat in the tests. |

## Owns

- The flow definition and its schema; flows as a resource type
- The engine: starters, steps, conditions, AI steps, runs and their history
- Workspace Script and its isolated runtime, when that exists
- The Flows app: the launcher entry and the panel beside Copilot's in every app, Discover, My flows and Activity, the flowchart editor and the checks before turning on ([decision 0034](../../docs/decisions/0034-flows.md))

## Offers to others

- `automation.flow.create`, `get`, `list`, `update`, `verify`, `turnon`, `turnoff`, `run`, `delete`, `draft`, `revision.list`; `automation.run.list`, `get`, `resume`, `cancel`; `automation.function.list` and `automation.starter.list`, the step and starter lists built from the registry; `automation.template.list`; the AI steps `automation.ai.*`; Admin's `automation.admin.flow.list` and `pause`
- The events `automation.flow.*` (created, updated, enabled, disabled, deleted, failing, paused) and `automation.run.*` (queued, started, completed, failed, cancelled)
- The Flows panel beside every app's page, through client-core's panels

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | One starter from a module's event running a capability of another, with loop control (AT-33, AT-34) | done |
| F1 | The Flows app and its client; the flow as a file with versions; the flowchart editor by insertion; Check if, branches and loops; the checks before turning on; test runs; run history and Activity; failures people can act on (FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12) | done; Workspace Studio not measured yet |
| F2 | Describing a flow in words; AI steps (Ask, Extract, Summarize, Classify, Write, Decide); Discover's templates; running from Copilot with @ (FAT-02, FAT-07, FAT-09, FAT-10) | done; Copilot's @ is the capability it calls, tested over MCP |
| F3 | Durable runs with Temporal's semantics on the workspace's queues: waits, approvals, schedules, resuming from a failed step; organization flows | planned |
| F4 | Smart tables, outside connections, agents over A2A | planned |
| WA4 | The agent starter and the agent step; flows the Workspace Agent proposes; approvals it answers by rule ([decision 0033](../../docs/decisions/0033-flows-and-the-agent.md)) | planned |
| Later | Workspace Script | planned |
| G4 | Zoned schedules with their daylight saving policy, business calendar and versions; one run per planned occurrence (GAT-16) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A flow is data, never code
- A reference passed between steps passes no permission
- A model drafts a definition and runs nothing
