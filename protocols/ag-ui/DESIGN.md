# AG-UI adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/protocol-ag-ui`: one mapping in each direction between Copilot's run events and AG-UI's.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
type RunEvent = { kind: "started" | "text" | "tool_call" | "tool_result" | "state" | "ask" | "finished" | "failed"; runId: string; /* ... */ };
function toAgUi(event: RunEvent): unknown;  function fromAgUi(event: unknown): RunEvent | undefined;
```

## How it works

- Copilot's client and server speak `RunEvent`. The adapter sits at the edge, so it can be left out.

## Open

- Whether it is adopted at all: only if it shortens the way to the experience in `docs/design/copilot.md`, section 7
