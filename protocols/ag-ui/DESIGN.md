# AG-UI adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). It is built (C1).

## Shape

`@open-workspace/protocol-ag-ui`, a server module (`agui`) that requires Copilot's runs port, `COPILOT_RUNS`, and nothing of Copilot's server: `src/mapping.ts` (both directions), `src/index.ts` (the route). It is the only package that imports `@ag-ui/core`.

## Contracts

```ts
function toAgUi(event: RunEvent, state: MappingState): AGUIEvent[];        // Copilot's event, as AG-UI 1.0's
function fromAgUi(input: RunAgentInput): { kind: "prompt"; prompt; context? } | { kind: "resume"; answers } | { kind: "refused"; message };
```

| Copilot | AG-UI 1.0 |
| --- | --- |
| `run.started` | `RUN_STARTED` with `threadId` (the conversation), `runId` (the client's) and `protocolVersion` |
| `text.delta`, `text.done` | `TEXT_MESSAGE_START`, `TEXT_MESSAGE_CONTENT`, `TEXT_MESSAGE_END`, each message opened and closed once |
| `tool.started` | `TOOL_CALL_START` (the capability named as MCP names it), `TOOL_CALL_ARGS`, `TOOL_CALL_END` |
| `tool.ended` | `TOOL_CALL_RESULT`, with the outcome and the reason or the result's start |
| `ask` | `RUN_FINISHED` with an `interrupt` outcome: reason `tool_approval`, the call, a response schema `{ allow: boolean }` |
| `run.finished` | `RUN_FINISHED` (`success` or `cancelled`), or `RUN_ERROR` for a run that failed |
| `answered`, `steered`, `state` | Nothing: what follows from them shows in the stream |

An input's last user message is the prompt; its thread is the Copilot conversation of that id, started under it when the person has none; a `context` entry described `open-workspace.context` is the envelope of what is open. A resume entry answers the interrupt whose id carries the run, the event's number and the question, so the adapter keeps no state; the resumed run starts with `RUN_STARTED` and goes on from the question.

## How it works

- Copilot's client and server speak `RunEvent`. The adapter sits at the edge: with it left out the route is not there, and with an organization turning it off the route answers that it is off; Copilot, the business API and MCP work as before (SAT-05).
- Its input is checked with AG-UI's own schema, `RunAgentInputSchema`, and its events are tested against `EventSchema`, of the version the package states.

## Open

- An AG-UI client's own tools are not offered to the run: Copilot's tools are the workspace's capabilities.
- State snapshots are not sent: Copilot shares no state with a client beyond its events (`supports.state` is false).
