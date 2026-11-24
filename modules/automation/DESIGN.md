# Automation: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/automation.md`.

## Contracts

[`@open-workspace/automation-contracts`](contracts/index.ts) defines the authoring types, operation schemas and events shared by the client and server. The operation schema checks the document envelope. The verifier checks the full document against the pinned Open Workflow schema first, then checks the F1 subset, the registry, permissions, control flow and limits. [Open Workflow DSL v1.0.0 reference](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl-reference.md), [v1.0.0 schema](https://github.com/open-workflow-specification/specification/blob/v1.0.0/schema/workflow.yaml).

The server ships the unmodified [schema at v1.0.0, commit 9de4c031](https://github.com/open-workflow-specification/specification/blob/9de4c031fa08023e7a6863a2769910c6654f7df3/schema/workflow.yaml) with its [Apache 2.0 license](server/schema/LICENSE). The upstream schema's internal identifier retains the older `1.0.0-alpha5` label. The pinned file has SHA-256 `a19a40721ae76a0a8a627a5d955b282e6ec36a04775988d18c062fe1133179c4`. Validation uses JSON Schema 2020-12 with local references.

- Omit `schedule` for a manual flow. `schedule.cron` names local times, read by `document.metadata.schedule` (below). `schedule.on.one.with` filters a single CloudEvent by its registered type and optional attributes or data. Event-driven input is an array of events. The migrated W7 event is available at `$workflow.input[0]` in DSL expressions. [Event-driven schedules](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl.md#event-driven-scheduling).
- Each entry in `do` names one task. A `switch` case's `then` names the next task or supplies a flow directive. A nested `do` groups a branch into a sequence. A `for` defines its item, collection and task sequence. The runtime applies the organization's loop limit. The editor derives its layout from these tasks.
- `automation.function.list` describes capabilities offered to the caller over the automation channel. The workspace registers those functions in the runtime's `default` catalog using the capability id and version, for example `office.document.create:1@default`. Tasks use this reference in `call` and pass arguments in `with`. The catalog includes input and output schemas, availability, effects and preview support. [Cataloged functions](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl.md#using-cataloged-functions).
- A document flow starts as a draft. Updates give the Drive content revision they read. Verification and `automation.flow.turnon` name the exact draft revision, and turning on checks it again before making it active. Subsequent runs use the active revision until another revision is verified and turned on. The lowercase ids `automation.flow.turnon` and `automation.flow.turnoff` follow the capability registry's naming rule.
- Test runs name their draft revision and take chosen input. They preview tasks whose capabilities declare `preview: true`. A task that would act for real requires the caller's confirmation for its path at that revision before it runs. Run details use authorized references for inputs and outputs. Events carry identifiers and revisions. Resuming from a failed task comes with F3.

The server keeps accepting W7's `{name, starter, step}` create and `{id, enabled}` update. Those forms return the one-step view, and creation through that form turns the flow on as before. The default lists keep the W7 flow and run projections. Document clients pass `format: "document"` to list document flows and runs. The migration must preserve W7 identifiers, filters, placeholder behavior and run history on both databases.

**Schedules** (G4; GLB-030 to GLB-032, GLB-034). The DSL's `schedule` takes the rule and nothing else, so how the rule is read is kept in the document at `document.metadata.schedule` (`FlowScheduleSettings`), where export and import carry it:

| Setting | Is | Left out |
| --- | --- | --- |
| `timeZone` | The IANA zone the cron expression's times are in | The time zone of whoever turns the flow on, as it resolves then (FLW-014) |
| `dst` | `{ skipped: "skip" \| "shiftForward", repeated: "earlier" \| "later" }` | Skip a skipped time, run at the earlier of two (GLB-030). `reject` is no choice: nobody is there to ask |
| `calendar` | `{ id, version }` of a business calendar: run only on its working days | Every day the rule names |
| `expired` | `cancel` or `keep`: what becomes of an occurrence whose time passed unrun once a later one is due | `cancel`: it is recorded as a run that was suppressed, with the reason `expired` |

Turning on fixes every setting, names the ones that took a default (`FlowSchedule.defaults`), plans the first occurrence and keeps all of it beside the flow (`DocumentFlow.schedule`); the flow's view shows it. Nothing later reads the owner's settings or a newer version of the calendar: changing a schedule is a new revision turned on. `automation.schedule.preview` answers the same plan for a rule that is not saved, each occurrence with its instant or with why it does not run (`skip`, `nonWorkingDay`), so a default is never a surprise.

- **One run per planned occurrence.** An occurrence is named by the local time the rule gives it. Its run's event is `schedule:<local time>`, and a flow has at most one run per event, so the store itself refuses a second. One task (`automation.schedule.fire`) waits for the next occurrence with `runAfter` at its instant; when it runs it adds the run and queues the task for the occurrence after it in one change. A task whose flow no longer waits for its occurrence (another revision, another arming, turned off) does nothing; turning on and off cancels the task that waited.
- **Missed occurrences.** When the task runs and the occurrence after its own is due too, its own expired: it is cancelled or kept by `expired`. The newest missed occurrence is not yet followed by a due one and runs late under either policy.
- **Time zone rules.** The release of the IANA database each instant was worked out with is kept (`tzdb`). When the server starts with another, each schedule's next occurrence is worked out again from its local time; where the instant moved, `automation.flow.rescheduled` says from when to when and under which releases. What ran is untouched. While servers are replaced one by one, one with the older data may still plan an occurrence; a server with the newer data checks such a plan before it runs anything by it, and one with older data than a plan's leaves the plan alone, so the newer release wins and nothing flips back. Where the zones fail their checks or their release is unknown, nothing is turned on or planned (GLB-060).
- **The clock** is the time service's (`TIME`, or the system's). The runner records by it too, so a test moves one clock.
- `schedule.every` and `schedule.after` are lengths of time, not times of the day (a natural day is not 24 hours, GLB-032): they stay with durable runs (F3) and fail the checks until then.

Create, update and run use plain object input schemas for MCP clients. Their handlers call `checkFlowCreate`, `checkFlowUpdate` and `checkFlowRun` after schema validation and before changing any state.

`automation.flow.delete` keeps its W7 request `{id}` and response `{deleted: id}`. It removes the flow and prevents new runs from its starter. Run history stays available. The F1 handler records `automation.flow.deleted` with `{id}` in the same transaction as the authorized deletion.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Migration 166 adds `automation_documents.schedule`: what a flow on a schedule runs by and its next occurrence, as JSON text. Existing rows have none.
- Built with W7 (migration 9): `automation_flows` (id, workspace, name, owner, starter, steps, enabled, created) and `automation_runs` (id, flow, workspace, event, chain, task, why it was suppressed, at). A run's state is its task's.
- Migration 71 makes each existing W7 flow a private Drive file of kind `flow`. Its first revision has the original owner, ID, timestamp, starter filter and ordered steps. W7 stored no function version, so this revision keeps using the registered capability and treats filled input as data. Subsequent revisions use their pinned functions and DSL expressions.
- W7 clients can still list, switch and delete an imported flow and read its historical runs. The original one-step configuration remains available through that API after a draft is edited. The active file revision determines what runs. A pending W7 task finishes under its original task ID and idempotency keys. A delivery pending at upgrade reaches the document runner, which reserves the same unique flow and event pair as a new subscription. If an old flow was deleted, the task identifies whose Activity includes its run. When both the flow and its task are gone, its W7 history remains available with its original identifiers.

## How it works

- A run executes as the person who turned the flow on; each step is a capability call through the pipeline with the flow, the event and the step as its idempotency key. Built for one step (`server/engine.ts`): `{{event.…}}` in a step's input is filled from the event, the only expression there is until F1.
- A flow is an Open Workflow DSL 1.0 document ([decision 0036](../../docs/decisions/0036-flows-in-open-workflow.md)). The runtime uses the DSL's jq expressions and carries over W7's `{{event.…}}` placeholders.

## Interface

The Flows app follows Google Workspace Studio: Discover, My flows and Activity; a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words. As the owner asked, the cards are drawn as a flowchart, top to bottom with branches side by side, laid out from the definition and edited only at the + points ([decision 0034](../../docs/decisions/0034-flows.md), [requirements-flows.md](../../docs/requirements-flows.md)). To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Whether `expired: "cancel"` should also drop the newest missed occurrence when it is late by more than some time. Today it runs late; a limit would be a setting with a published default, and none was found for "how late is too late"
- Whether a schedule should follow its calendar's newest version when its owner asks for that (`version` left out). Today a version is always named, which is what GLB-032 and GLB-033 ask; following the newest would need the effects shown before each change
- The form for "On a schedule" in the editor, after Workspace Studio ([docs/ui/flows.md](../../docs/ui/flows.md)): quick choices, repeat, ends, time zone. It writes a cron expression and `document.metadata.schedule`; "ends" has no place in cron and needs one
- The jq library for the DSL's expressions, under the license rule
- The drawing library: React Flow (MIT) for panning and zooming, or the workspace's own SVG; the layout is the module's own either way
