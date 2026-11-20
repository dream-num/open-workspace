# Core contracts: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become a package

1. Create the package with an `exports` map; nothing outside may import its files directly
2. Move what is not about files out of `platform/core/src/api.ts`: users, sessions, server status. What is about files moves to `modules/drive/contracts` in the same package of work. Not done: the client core and the server core use the file model, and the dependency rules let them depend on the core only. The design's "Open" has the question and a proposal
3. Keep `platform/core/src/` as a re-export until the last importer is moved, then remove it

Proves: `pnpm check` with the boundary rules read from package exports.

Can run beside: D1.

## W2: The models

Needs: W1.

1. Write the schemas and derive the types: ids, `ResourceRef`, `ExecutionContext`, capability, event, configuration and admin contribution models
2. The error set, with one mapping to HTTP statuses and one to MCP results
3. The contract kit, used first by `platform/database`

Proves: A round trip through every schema; the kit run against a fake implementation.

Can run beside: D1, and W2 of `platform/server-core`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
