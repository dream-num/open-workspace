# AG-UI adapter

Copilot's run, tool, state and feedback events mapped to AG-UI. Optional.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | C1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COP-11 |
| Read first | [Copilot](../../docs/design/copilot.md) |
| Depends on | `modules/copilot` contracts |
| Today | Built (C1). `src/index.ts` is the module `agui`: POST `/workspace-api/ag-ui` takes AG-UI 1.0's `RunAgentInput` (checked with `@ag-ui/core` 1.0.5's schema) and answers with the run's events as AG-UI events over server-sent events, through Copilot's runs port alone. `src/mapping.ts` maps Copilot's run events to AG-UI's and an input to a prompt, a thread to a conversation and a resume entry to an answer; it is tested against AG-UI's own schemas. Leaving the module out (`WORKSPACE_MODULES`) or an organization turning it off touches nothing else (SAT-05). |

## Owns

- The mapping, and the AG-UI version it targets: 1.0, as `@ag-ui/core` 1.0.5 states it
- The route `/workspace-api/ag-ui`

## Offers to others

- An interaction adapter for Copilot

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| C1 | Adopted as an optional adapter beside Copilot's own stream ([decision 0047](../../docs/decisions/0047-ag-ui-as-an-optional-adapter.md)); SAT-05 in `apps/api/src/agui.test.ts` | done |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No business service imports the AG-UI SDK
- It is not the event bus and not the binding protocol
