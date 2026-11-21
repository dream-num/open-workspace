# AG-UI adapter

Copilot's run, tool, state and feedback events mapped to AG-UI. Optional.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | C1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COP-11 |
| Read first | [Copilot](../../docs/design/copilot.md) |
| Depends on | `modules/copilot` contracts |
| Today | Nothing. |

## Owns

- The mapping, and the AG-UI version it targets

## Offers to others

- An interaction adapter for Copilot

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| C1 | Adopted only if it shortens the way to the experience the Copilot design asks for (SAT-05) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No business service imports the AG-UI SDK
- It is not the event bus and not the binding protocol
