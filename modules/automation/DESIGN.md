# Automation: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions, the expression interpreter `expression.ts` and the flowchart's reading and edits `tree.ts`), `server/`, `client/`. The detail is in `docs/design/automation.md`.

## Contracts

[`@open-workspace/automation-contracts`](contracts/index.ts) defines the authoring types, operation schemas and events shared by the client and server. The operation schema checks the document envelope. The verifier checks the full document against the pinned Open Workflow schema first, then checks the F1 subset, the registry, permissions, control flow and limits. [Open Workflow DSL v1.0.0 reference](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl-reference.md), [v1.0.0 schema](https://github.com/open-workflow-specification/specification/blob/v1.0.0/schema/workflow.yaml).

- Omit `schedule` for a manual flow. `schedule.cron` uses the owner's time zone. `schedule.on.one.with` filters a single CloudEvent by its registered type and optional attributes or data. Event-driven input is an array of events. The migrated W7 event is available at `$workflow.input[0]` in DSL expressions. [Event-driven schedules](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl.md#event-driven-scheduling).
- Each entry in `do` names one task. A `switch` case's `then` names the next task or supplies a flow directive. A nested `do` groups a branch into a sequence. A `for` defines its item, collection and task sequence. The runtime applies the organization's loop limit. The editor derives its layout from these tasks.
- `automation.function.list` describes capabilities offered to the caller over the automation channel. The workspace registers those functions in the runtime's `default` catalog using the capability id and version, for example `office.document.create:1@default`. Tasks use this reference in `call` and pass arguments in `with`. The catalog includes input and output schemas, availability, effects and preview support. [Cataloged functions](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl.md#using-cataloged-functions).
- A document flow starts as a draft. Updates give the Drive content revision they read. Verification and `automation.flow.turnon` name the exact draft revision, and turning on checks it again before making it active. Subsequent runs use the active revision until another revision is verified and turned on. The lowercase ids `automation.flow.turnon` and `automation.flow.turnoff` follow the capability registry's naming rule.
- Test runs name their draft revision and take chosen input. They preview tasks whose capabilities declare `preview: true`. A task that would act for real requires the caller's confirmation for its path at that revision before it runs. Run details use authorized references for inputs and outputs. Events carry identifiers and revisions. Resuming from a failed task comes with F3.

The server keeps accepting W7's `{name, starter, step}` create and `{id, enabled}` update. Those forms return the one-step view, and creation through that form turns the flow on as before. The default lists keep the W7 flow and run projections. Document clients pass `format: "document"` to list document flows and runs. The migration must preserve W7 identifiers, filters, placeholder behavior and run history on both databases.

Create, update and run use plain object input schemas for MCP clients. Their handlers call `checkFlowCreate`, `checkFlowUpdate` and `checkFlowRun` after schema validation and before changing any state.

`automation.flow.delete` keeps its W7 request `{id}` and response `{deleted: id}`. It removes the flow and prevents new runs from its starter. Run history stays available. The F1 handler records `automation.flow.deleted` with `{id}` in the same transaction as the authorized deletion.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Built with W7 (migration 9): `automation_flows` (id, workspace, name, owner, starter, steps, enabled, created) and `automation_runs` (id, flow, workspace, event, chain, task, why it was suppressed, at). A run's state is its task's.
- Built with F1 (migration 70): the definition is the content of a Drive file of kind `flow`, created and saved through the documents port, so Drive keeps its name, place, sharing, trash and saved revisions. Beside it: `automation_documents` (the flow's record: owner, whether it is on, the active revision, whom it runs as, the starter's event type, why it was paused, since when it fails), `automation_revisions` (each revision automation was shown, with its definition, so the one that is on stays as it was when the draft moves on), `automation_document_runs` (a run's own state, its revision, mode, actor, input, the steps confirmed in a test, its error) and `automation_steps` (run, step key, position, pointer, iteration, state, attempt, time, input, output, error, preview, confirmation, path taken).

## How it works

- A run executes as the person who turned the flow on; each step is a capability call through the pipeline with the run and the step as its idempotency key (`server/runner.ts`). The runner interprets the revision's `do`: `call`, `switch` with its `then`, `do` with `then: exit`, `for` with `each`, `at` and `while`, `set`, `raise`, `if` on any task, `export.as`. It keeps each step's input and output; a task tried again, or a run resumed, reads back the steps done and goes on from the one that stopped, which asks for access again.
- Expressions are the DSL's jq, in the subset `contracts/expression.ts` interprets ([decision 0047](../../docs/decisions/0047-flows-expressions-drawing-and-checks.md)). W7's `{{event.…}}` placeholders keep working in a call's input.
- The checks (`server/verify.ts`, FLW-020) read the document, the starter against the declared events, every call against the catalog as the caller sees it (function, version, channel, availability, blocked modules), every input against its schema, every variable against what is available on every path to it (`contracts/tree.ts`), and ask the pipeline's dry check, `registry.check`, which runs the channel, scopes, availability, schema, the resources' authorization and the capability's own `check`. Effects outside and that cannot be undone are warnings, as is one whose path an AI step decides.
- Test runs run as the caller on a draft revision: a command whose capability declares `preview: true` is called with `context.preview`; any other command waits in state `waiting` with `confirm` until `automation.run.resume` names it in `confirmedTasks`. Queries run for real.
- Failures: transient codes are retried by the task's backoff; final ones stop the run at the step with `hint`. A live run that fails marks the flow failing and publishes `automation.flow.failing` once per failing spell; a run that succeeds ends it. The flow is paused with the reason after `automation.pauseAfterFailedRuns` failures in a row or `automation.pauseAfterFailingDays` days of failing (default 14, after Power Automate).
- A flow whose file goes to Trash or is deleted is turned off; deleting a flow trashes its file through `drive.file.trash` as the caller.

## Interface

The Flows app follows Google Workspace Studio: Discover, My flows and Activity; a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words. As the owner asked, the cards are drawn as a flowchart, top to bottom with branches side by side, laid out from the definition and edited only at the + points ([decision 0034](../../docs/decisions/0034-flows.md), [requirements-flows.md](../../docs/requirements-flows.md)). The chart is nested ordered lists drawn with CSS, so a screen reader reads it in order; it zooms, fits and folds a Check if. The panel beside every page is client-core's panel contribution point. Measures, and what is not measured yet, are in [docs/ui/flows.md](../../docs/ui/flows.md).

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **Workspace Studio not measured.** Its pages were not opened in the owner's account during F1; the layout follows Studio's public pages and Material 3, and `docs/ui/flows.md` lists what to measure.
- **The DSL's published JSON Schema** is not pinned in the repository yet; the checks hold the subset F1 runs and refuse the rest by name. Pinning `workflow.yaml` v1.0.0 and checking an import against it first is the next step for FLW-015's import.
- **Organization templates** published by administrators, and schedules (`cron`, `every`) with G4's zones, come with F3 and G4; the checks refuse a schedule with the reason.
- **Decide before an action outside**: the policy's confirmation by a person is an approval, F3; until then such a step is a warning on its card and test runs ask before it.
- **Notifying a failing flow's owner** is the event `automation.flow.failing`, once per failing spell, and the notice in My flows; delivering it as a notification waits for the notification centre.
- **Defaults with no published source**: AI steps in a run (50). The others follow Microsoft Power Automate's published limits: 500 actions per workflow, 5,000 items per loop, 6,000 requests a day, turned off after 14 days of failing.
- **A flow's button in a document's or a space's menu** (FLW-002) is not offered yet: a manual flow runs from the Flows app, its panel beside every page, Copilot's @ through `automation.flow.run`, and programs.
- **Stand-ins**: the test fixture `flowsfixture` stands in for Mail's received event, a sheet's Add row with named columns and Chat's message, which the modules being built will offer; the real ones replace it in the scenarios.
