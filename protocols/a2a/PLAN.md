# A2A adapter: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## F4: Flows as an agent

Needs: F1 and F3 of `modules/automation`; the capability `automation.agent.list`.

1. Fix the A2A version (1.0, JSON-RPC); the card, the extended card, the methods and the errors. Done: `src/mapping.ts`, `src/index.ts`, `src/mapping.test.ts`

Proves: F4's scenario of a flow offered to agents (`apps/api/src/flows-tables-agents.test.ts`, on both databases).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
