# Collaboration process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W8: With the office module

Needs: W8 of `modules/office`.

1. The entry and its settings; health and shutdown

Proves: AT-08, AT-09.

## N5: A process of its own

1. `--roles collab`: the one entry, refusing what is not collaboration's; routed by unit at the gateway: done in `apps/api` and `platform/server-core`

Proves: the refusals in `../api/src/roles.test.ts`; the routing by unit in `platform/server-core/src/cluster/gateway.test.ts`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
