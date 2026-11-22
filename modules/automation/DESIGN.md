# Automation: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/automation.md`.

## Contracts

[`@open-workspace/automation-contracts`](contracts/index.ts) defines the authoring types, operation schemas and events shared by the client and server. The operation schema checks the document envelope. The verifier checks the full document against the pinned Open Workflow schema first, then checks the F1 subset, the registry, permissions, control flow and limits. [Open Workflow DSL v1.0.0 reference](https://github.com/open-workflow-specification/specification/blob/v1.0.0/dsl-reference.md), [v1.0.0 schema](https://github.com/open-workflow-specification/specification/blob/v1.0.0/schema/workflow.yaml).

The server ships the unmodified [schema at v1.0.0, commit 9de4c031](https://github.com/open-workflow-specification/specification/blob/9de4c031fa08023e7a6863a2769910c6654f7df3/schema/workflow.yaml) with its [Apache 2.0 license](server/schema/LICENSE). The upstream schema's internal identifier retains the older `1.0.0-alpha5` label. The pinned file has SHA-256 `a19a40721ae76a0a8a627a5d955b282e6ec36a04775988d18c062fe1133179c4`. Validation uses JSON Schema 2020-12 with local references.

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
- Migration 71 makes each existing W7 flow a private Drive file of kind `flow`. Its first revision has the original owner, ID, timestamp, starter filter and ordered steps. W7 stored no function version, so this revision keeps using the registered capability and treats filled input as data. Subsequent revisions use their pinned functions and DSL expressions.
- W7 clients can still list, switch and delete an imported flow and read its historical runs. The original one-step configuration remains available through that API after a draft is edited. The active file revision determines what runs. A pending W7 task finishes under its original task ID and idempotency keys. A delivery pending at upgrade reaches the document runner, which reserves the same unique flow and event pair as a new subscription. If an old flow was deleted, the task identifies whose Activity includes its run. When both the flow and its task are gone, its W7 history remains available with its original identifiers.

## How it works

- A run executes as the person who turned the flow on; each step is a capability call through the pipeline with the flow, the event and the step as its idempotency key. Built for one step (`server/engine.ts`): `{{event.…}}` in a step's input is filled from the event, the only expression there is until F1.
- A flow is an Open Workflow DSL 1.0 document ([decision 0036](../../docs/decisions/0036-flows-in-open-workflow.md)). The runtime uses the DSL's jq expressions and carries over W7's `{{event.…}}` placeholders.

## Interface

The Flows app follows Google Workspace Studio: Discover, My flows and Activity; a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words. As the owner asked, the cards are drawn as a flowchart, top to bottom with branches side by side, laid out from the definition and edited only at the + points ([decision 0034](../../docs/decisions/0034-flows.md), [requirements-flows.md](../../docs/requirements-flows.md)). To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The jq library for the DSL's expressions, under the license rule
- The drawing library: React Flow (MIT) for panning and zooming, or the workspace's own SVG; the layout is the module's own either way
