# Identity: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W4: Accounts without membership

Needs: W3.

1. Split what belongs to `modules/organization`; the first person no longer takes over by id but becomes the first administrator

Proves: AT-03.

Can run beside: W4 of `modules/organization`.

## W9: Programs

Needs: W5.

1. Authorization endpoints, client registration, tokens with audience
2. Delegation and the task's scope in the execution context
3. The device flow for the CLI

Proves: AT-13, AT-28, AT-29.

Can run beside: `protocols/mcp`, `apps/cli`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## X7 agent access

The account menu opens Connect an AI assistant with MCP and command-line setup, copyable client configurations and the person’s revocable app grants. See [the MCP guide](../../docs/guides/mcp.md#connect-a-client).
