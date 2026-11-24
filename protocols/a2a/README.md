# A2A adapter

Flows people offered to agents, as the skills of one agent over the Agent2Agent protocol (A2A). Optional.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | F4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | The design of automation, section 7 ([docs/design/automation.md](../../docs/design/automation.md)): publishing a flow as an agent others can call |
| Read first | [Automation](../../modules/automation/DESIGN.md#agents-over-a2a) |
| Depends on | `modules/automation` contracts; the capability registry |
| Today | Built (F4). `src/index.ts` is the module `a2a`: `GET /.well-known/agent-card.json` answers the public card, which names no organization and no flow; `POST /workspace-api/a2a` takes A2A 1.0's JSON-RPC `SendMessage`, `GetTask`, `CancelTask` and `GetExtendedAgentCard` with the header `A2A-Version: 1.0`, as the caller its bearer token names, and runs each as a capability of automation through the pipeline. `src/mapping.ts` maps a message to a flow's input, a run to a task and a refusal to A2A's errors. Leaving the module out, or an organization turning it off, touches nothing else. It was not tried with another implementation of A2A. |

## Owns

- The mapping, and the A2A version it targets: 1.0, JSON-RPC binding, as the specification was read for F4
- The routes `/.well-known/agent-card.json` and `/workspace-api/a2a`

## Offers to others

- The workspace's flows as an A2A agent

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| F4 | The card, the extended card of the caller's skills, a message as a run of a flow, a task as its run; tests in `src/mapping.test.ts` and `apps/api/src/flows-tables-agents.test.ts` | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No rule of its own: who may start a flow, and what it may do, is automation's, asked through the pipeline as the caller
- A credential a client presents here is never passed on: a flow's steps run as whoever turned it on, with the workspace's own access
