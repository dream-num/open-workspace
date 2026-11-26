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

## T1 document content tools (done)

The Office module registers `office.slide.*`, `office.base.*`, `office.board.*` and `office.document.export`. MCP lists these definitions and calls them under the requesting principal. The exact tool roster is checked in `tests/programs.spec.ts`. Cross-channel editing, Drive downloads and permission refusals are exercised in `apps/api/src/office-tools.test.ts` and `tests/office-tools.spec.ts`.

## AP2.1 Sign-in guidance

A missing or lapsed token returns the HTTP challenge and an `unauthenticated` error body with `sign_in` in the JSON-RPC error data.

- [x] Route explicit calls to public tools omitted from discovery by scope through admission.
- [x] Cover the connector's handshake, discovery, allowed and refused tool calls, and task attribution on both databases.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## X7 agent access

MCP serves the core toolset by default, selected toolsets by path or query, versioned skills and instructions, error guidance, and principal-bound result continuations and downloads. See [the MCP guide](../../docs/guides/mcp.md#connect-a-client).
