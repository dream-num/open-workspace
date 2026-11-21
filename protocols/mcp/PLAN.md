# MCP adapter: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W2: Tools from definitions

Needs: W2 of `platform/server-core`.

1. Build tools from the registry; names by the rule, old names as aliases

Proves: AT-37.

## W9: Programs

Needs: W5, and W9 of `modules/identity`.

1. Check the token's audience, workspace and subject
2. Paging in a stable order; a notice when the list changes
3. Long tasks with a handle

Proves: AT-13, AT-28, AT-38, AT-50.

Can run beside: The CLI.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
