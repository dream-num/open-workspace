# A2A adapter: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). It is built (F4).

## Shape

`@open-workspace/protocol-a2a`, a server module (`a2a`) that requires the capability registry and nothing of automation's server: `src/mapping.ts` (pure), `src/index.ts` (the routes). It names automation's capabilities by the ids its contracts export.

## What of A2A 1.0 is followed

Read from the A2A 1.0 specification for F4, and checked by tests written from it, not against another implementation:

| A2A | Here |
| --- | --- |
| Agent Card at `/.well-known/agent-card.json`: `name`, `description`, `supportedInterfaces` (`url`, `protocolBinding: "JSONRPC"`, `protocolVersion: "1.0"`), `provider`, `version`, `capabilities` (`streaming: false`, `pushNotifications: false`, `extendedAgentCard: true`), `securitySchemes` with an HTTP bearer scheme, `securityRequirements`, `defaultInputModes`, `defaultOutputModes`, `skills` | The public card, with one skill that says how to read the caller's own |
| `GetExtendedAgentCard` | The card with the caller's flows as skills (`automation.agent.list`) |
| `SendMessage` with `message` (`messageId`, `role: "ROLE_USER"`, `parts` as `{ text }` or `{ data }`, `metadata`) and `configuration.returnImmediately` | `automation.flow.run` of the flow `metadata.skill` names, or the caller's only one, with the first data part as its input, or the text for a flow that asks for one text value; answered as `{ task }` |
| `GetTask`, `CancelTask` with `id` | `automation.run.get`, `automation.run.cancel` |
| `Task`: `id`, `contextId`, `status` (`state`, `timestamp`, `message` with `ROLE_AGENT`), `artifacts` (`artifactId`, `name`, `parts`) | A run: its id as both ids; queued `TASK_STATE_SUBMITTED`; running, retrying and waiting `TASK_STATE_WORKING` with why it waits; done `TASK_STATE_COMPLETED` with the run's `answer` as one artifact, text as a text part and anything else as a data part; failed `TASK_STATE_FAILED` with the reason; cancelled `TASK_STATE_CANCELED`; suppressed `TASK_STATE_REJECTED` |
| `A2A-Version` header | `1.0` taken; any other, or none (read as 0.3), `VersionNotSupportedError` (-32009) |
| Errors: JSON-RPC's -32700 to -32603, A2A's -32001 to -32009 with a `google.rpc.ErrorInfo` reason | A task the caller may not see is `TaskNotFoundError` (-32001), as one that is not there; a task that ended cannot be cancelled (-32002); streaming, subscriptions and `ListTasks` are `UnsupportedOperationError` (-32004), push notifications -32003; a file part -32005; the rest of a refusal `InvalidParams` (-32602) with the workspace's own words |

## How it works

- Every request asks who is calling (`allow("write")`); the run is asked of the pipeline as that caller over the HTTP channel. A flow runs as whoever turned it on, and only they start it: an agent holding Ada's token runs Ada's flows as Ada, and Bob's token sees none of her skills and none of her tasks.
- SendMessage waits up to 30 seconds for the run to end or wait, polling the run, unless `returnImmediately`, then answers the task as it stands.
- Nothing is kept here: a task is its run, so the adapter can be left out or turned off without losing anything.

## Open

The items A2A 1.0 offers that are not built, and the choices not settled, are under Open in [automation's design](../../modules/automation/DESIGN.md#open).
