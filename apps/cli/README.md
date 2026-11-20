# Command line

The workspace from a terminal, over the HTTP API.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W9, in the [roadmap](../../docs/roadmap.md) |
| Requirements | ARC-04, MCP-05 |
| Read first | [Architecture, section 7](../../docs/architecture.md#7-capabilities-and-the-execution-pipeline) |
| Depends on | `protocols/http` |
| Today | Nothing. |

## Owns

- Commands generated from capability definitions

## Offers to others

- `workspace <capability>`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W9 | Signing in, and commands for the capabilities offered to the CLI | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- No implementation of its own: the same capabilities, the same checks
