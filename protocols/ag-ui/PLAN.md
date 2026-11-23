# AG-UI adapter: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## C1: The mapping

Needs: C1 of `modules/copilot`.

1. Fix the AG-UI version; map the events; a test that Copilot works with the adapter off. Done: AG-UI 1.0 (`@ag-ui/core` 1.0.5), `src/mapping.ts`, `src/index.ts`.

Proves: SAT-05 (`apps/api/src/agui.test.ts`).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
