# API process: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become an entry

1. Move the server's entry into `apps/api/src/main.ts`

Proves: The 21 end-to-end tests.

## W3: Composition by manifests

Needs: W3 of `platform/server-core`.

1. Start-up checks; the smallest host, chosen with `WORKSPACE_MODULES=none`, in place of a second entry

Proves: AT-25.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
