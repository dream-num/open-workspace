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

- `flow_runs` (id, flow, version, runner, state, started, ended)
- `flow_steps` (run, step, state, input ref, output ref, error, attempt)
- The definition itself is the content of a file of type `automation.flow`

## How it works

- A run executes as the person who turned the flow on; each step is a capability call through the pipeline with the run and the step as its idempotency key.
- An expression is JavaScript's expression syntax limited to reading earlier outputs, comparing and arithmetic, evaluated by the engine's own evaluator.

## Interface

The flow builder follows Google Workspace Studio: a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words. To be measured when built.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The expression evaluator; where AI steps get their model
