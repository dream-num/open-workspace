# Sites: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## S1: Sites without binding

Needs: W5, W6.

1. Projects, files, drafts; the separate origin and the frame; preview and release
2. The bridge with its checks

Proves: SAT-06, SAT-12.

## S2: Binding on the server

Needs: S1.

1. `DataBinding` with stable targets; query, mutate and export as the visitor
2. The validator

Proves: SAT-08, SAT-10, SAT-11.

## S3: Binding in the browser

Needs: S2, W8.

1. An engine joined to collaboration; live values; trying values unsaved

Proves: SAT-07.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
