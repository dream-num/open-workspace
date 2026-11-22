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

## X4: Annotations

Needs: W2, W7, and the definition's `openWorld` and `leftOut` in `platform/core`.

1. Each tool's annotations from its capability: `readOnlyHint` from an effect of `none`, `destructiveHint` from `destructive`, `idempotentHint` from `idempotent`, `openWorldHint` from `openWorld` (`tools.ts`)
2. A call of a tool the capability leaves out of MCP answers with its `leftOut.mcp`
3. `pnpm check` refuses a capability that does not say what the annotations are made from (`scripts/capabilities.mjs`)

Proves: AGT-01, through HTTP and MCP (`apps/api/src/catalog.test.ts`, `tests/programs.spec.ts`).

## X7: Ways in for agents (done)

Needs: X4, K1.

1. Toolsets with `core` by default, chosen in the address (`toolsets.ts`) — done
2. The server's instructions and skills, versioned with it, by the skills extension, as resources and as `workspace.skill.*` (`skills.ts`, `skills/`) — done
3. Refusals as tool results with the error as structured content; `idempotencyKey` on commands; answers cut with a cursor (`tools.ts`, `results.ts`) — done

Proves: AGT-12, AGT-14, AGT-15, AGT-16 and the skills through the server with accounts (`apps/api/src/agents.test.ts`), the parts in `src/agents.test.ts`, the page in `tests/agents.spec.ts`; AGT-13 is the command line's.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
