# Automation

Flows across modules, and later Workspace Script.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W7, F1 to F4, X6, G4, WA4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | AG-06, AG-07, AG-08, EVT-04, EVT-06, GLB-030, GLB-032, GLB-034; [FLW-001 to FLW-053](../../docs/requirements-flows.md); [AGF-008, AGF-013 to AGF-015](../../docs/requirements-agent-friendly.md) |
| Read first | [Automation](../../docs/design/automation.md) |
| Depends on | `platform/server-core` (events, tasks, the capability registry); later `modules/authorization`, `modules/drive` |
| Today | `server/`: flows of one starter and one step, both from the registry, kept in both databases (migration 9); runs as tasks of the `automation` queue, as the flow's owner, through the pipeline with the flow and event as the idempotency key; loops stopped by the chain of work and a pace of 30 runs a minute ([decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)). File-backed flows also keep revisions, runs and step results in both databases (migration 70). Migration 71 creates a private Drive file for each W7 flow under its existing ID, imports its run history and lets queued W7 tasks finish. New one-step flows use the same file format. The W7 operations are available over HTTP, MCP and the CLI. `contracts/` defines F1's Open Workflow documents, operations and events for the runtime and client. The Flows app provides the editor, run history and Admin page. Outside connections (X6, migrations 74 and 75): an organization's administrators register each outside service with its https address, its proof (a key, signed requests or OAuth client credentials) sealed among the workspace's secrets, its operations, who may use it, the kinds of data it may receive and when its use waits for approval; `automation.connection.call` and `automation.connection.wait` are steps that call through one, the second waiting for a callback signed by Standard Webhooks at an address valid once; a flow's first use, or a run that sends data of a kind the connection names, waits for an administrator, whose answer is audited; Admin › Apps › Connections for flows manages both. A run waits by being kept as waiting and woken, not yet by F3's durable history. Flows on a schedule (G4): a cron starter read in a named time zone with a policy for skipped and repeated hours, an optional business calendar at a pinned version and a policy for missed occurrences, all fixed at turn-on and kept in `automation_documents.schedule` (migration 166); one waiting task per flow starts one run per planned occurrence (`server/schedule.ts`). The editor shows such a starter and has no form for its times yet. Flows from words and AI steps (F2, no migration): `automation.flow.draft` has a model draft a plan from the events and capabilities its person may use in flows, builds the Open Workflow definition from it, checks it and answers a proposal that nothing saves or runs; `automation.template.list` answers the templates of Discover, built the same way; the AI steps Ask, Extract, Summarize, Classify, Write, Decide, and the two that make a file, a written document and a research report from the workspace's knowledge, are steps of flows asked of the models module by the uses `automation.step`, `automation.document`, `automation.research` and `automation.draft`, given no tools, their answers checked against the shape each step declares before a later step reads them. Discover has the box to describe a flow and the templates; the picker names the AI steps; a run shows a Decide step's answer and reason. Copilot runs a manual flow through `automation.flow.list` and `automation.flow.run`; its composer has no list of flows under @ yet. |

## Owns

- The flow definition and its schema; flows as a resource type
- The engine: starters, steps, conditions, AI steps, runs and their history
- Workspace Script and its isolated runtime, when that exists
- Outside connections for flows: the services administrators authorize, the steps that call through them and wait for their callbacks, and the approvals before calling out ([DESIGN.md](DESIGN.md#outside-connections))
- The Flows app: the launcher entry and the panel beside Copilot's in every app, Discover, My flows and Activity, the flowchart editor and the checks before turning on ([decision 0034](../../docs/decisions/0034-flows.md))

## Offers to others

- `automation.flow.create`, `list`, `update`, `delete` and `automation.run.list`; the starter and step lists built from the registry
- `automation.connection.list` for what a person may use in a flow; the steps `automation.connection.call` and `automation.connection.wait`; for administrators, `automation.admin.connection.list`, `create`, `update`, `remove`, `test`, `rotate` and `automation.admin.approval.list`, `decide`
- `POST /workspace-api/automation/callbacks/<token>`, where an outside service calls a waiting step back
- `automation.schedule.preview`: when a cron schedule would run in a zone and why an occurrence would not; the event `automation.flow.rescheduled`
- `automation.flow.draft`, a flow drafted from words as a proposal, and `automation.template.list`, the flows to start from; the steps `automation.ai.ask`, `extract`, `summarize`, `classify`, `write`, `decide`, `document` and `research`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W7 | One starter from a module's event running a capability of another, with loop control (AT-33, AT-34) | done |
| F1 | The Flows app and its client; the flow as a file with versions; the flowchart editor by insertion; Check if, branches and loops; the checks before turning on; test runs; run history and Activity; failures people can act on (FAT-01, FAT-03 to FAT-06, FAT-08, FAT-11, FAT-12) | done. The runtime, editor and Admin page are implemented. Existing W7 flows migrate on both databases. The editor follows the [desktop Workspace Studio measurements](../../docs/ui/flows.md) for the panel, step cards and fields. Workspace Studio has neither a phone layout nor a dark theme, so those follow the design standard and the dark tokens. |
| X6 | Outside connections for flows: an administrator authorizes each outside service with its proof, operations, users, the data it may receive and whether first use needs approval; steps that call through a connection and wait for a signed callback; approvals by policy (AGT-10, AGT-11) | done. `apps/api/src/connections.test.ts` passes AGT-10 and AGT-11 over HTTP and MCP on SQLite and PostgreSQL, and `tests/connections.spec.ts` in the browser. Mutual TLS as a proof is not built, the people and groups are chosen from lists and not by search, and the timeout branch is the step's `state` for a Check if until F3 brings `try` ([DESIGN.md](DESIGN.md#open)). Google has no page to measure for connections ([the interface record](../../docs/ui/flows.md#connections)). |
| F2 | Describing a flow in words; AI steps (Ask, Extract, Summarize, Classify, Write, Decide), with a list as the answer, a made document and research (FLW-016); Discover's templates; running from Copilot with @ (FAT-02, FAT-07, FAT-09, FAT-10, FAT-13, FAT-15; FAT-14 with WA6) | done for the server and for programs: `apps/api/src/flows-ai.test.ts` passes FAT-02, FAT-07, FAT-09, FAT-13 and FAT-15 over HTTP and MCP on SQLite and PostgreSQL, and FAT-10 passed with F1. The page is built and its browser test `tests/flows-ai.spec.ts` written; neither was compared with Workspace Studio ([the interface record](../../docs/ui/flows.md#words-and-ai)). Not built: a list of flows under @ in Copilot's composer, which is Copilot's; the web as a source of research; a presentation as a made document; an organization's own templates; skills in Ask (FAT-14, WA6) ([DESIGN.md](DESIGN.md#open)) |
| F3 | Durable runs with Temporal's semantics on the workspace's queues: waits, approvals, schedules, resuming from a failed step; organization flows | planned |
| F4 | Smart tables, agents over A2A; outside connections came with X6 | planned |
| WA4 | The agent starter and the agent step; flows the Workspace Agent proposes; approvals it answers by rule ([decision 0033](../../docs/decisions/0033-flows-and-the-agent.md)) | planned |
| Later | Workspace Script | planned |
| G4 | Zoned schedules with their daylight saving policy, business calendar and versions; one run per planned occurrence (GAT-16) | done on the server and for programs: `server/schedule.ts`, tested on both databases in `apps/api/src/schedules.test.ts` and through HTTP and MCP in `apps/api/src/time.test.ts`. The page shows a schedule and turns it on; the form that edits its times follows Workspace Studio's "On a schedule" and is not built |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- A flow is data, never code
- A reference passed between steps passes no permission
- A model drafts a definition and runs nothing
- A flow names a connection and an operation, never an address; a connection's secret is sealed, shown once when the workspace made it and never when a person typed it
- What an outside service answers is data, never an instruction
- What a model answers is data of the shape its step declares, checked before anything reads it, and never an instruction; an AI step is given no tools
- A flow drafted from words is built by the server from what its person may use, and is a proposal until that person saves it and turns it on
