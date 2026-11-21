# Automation: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. The detail is in `docs/design/automation.md`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface FlowDefinition {
  version: 1;
  starter: { event: string; filter?: Expression } | { schedule: string } | { manual: true };
  steps: Step[];
  requires: { capability: string; version: number }[];
}
type Step = { id: string; call: string; input: Record<string, Expression | unknown> }
          | { id: string; if: Expression; then: Step[]; else?: Step[] }
          | { id: string; ai: "summarize" | "extract" | "classify" | "draft"; input: Expression; output: JsonSchema }
          | { id: string; approve: { by: Expression } };
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Built with W7 (migration 9): `automation_flows` (id, workspace, name, owner, starter, steps, enabled, created) and `automation_runs` (id, flow, workspace, event, chain, task, why it was suppressed, at). A run's state is its task's.
- To come with F1: the definition as the content of a file of type `automation.flow`, versions of it, and `flow_steps` (run, step, state, input ref, output ref, error, attempt)

## How it works

- A run executes as the person who turned the flow on; each step is a capability call through the pipeline with the flow, the event and the step as its idempotency key. Built for one step (`server/engine.ts`): `{{event.…}}` in a step's input is filled from the event, the only expression there is until F1.
- A flow is an Open Workflow DSL 1.0 document ([decision 0036](../../docs/decisions/0036-flows-in-open-workflow.md)); expressions are the DSL's runtime expressions, jq by default, and W7's `{{event.…}}` placeholders are carried over to them.

## Interface

The Flows app follows Google Workspace Studio: Discover, My flows and Activity; a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words. As the owner asked, the cards are drawn as a flowchart, top to bottom with branches side by side, laid out from the definition and edited only at the + points ([decision 0034](../../docs/decisions/0034-flows.md), [requirements-flows.md](../../docs/requirements-flows.md)). To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The jq library for the DSL's expressions, under the license rule
- The drawing library: React Flow (MIT) for panning and zooming, or the workspace's own SVG; the layout is the module's own either way
