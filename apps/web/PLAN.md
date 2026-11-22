# Web client: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become an entry

1. Move the entry files; the build output and its budget stay the same

Proves: The 21 end-to-end tests; the budget.

## W10: Embedded entries

Needs: W5, W6.

1. Two more entries: picker and editor

The portal entries use a short-lived session for the selected files. The picker returns a Drive reference to its host. The editor opens the installed product directly and saves against the revision it read.

Acceptance: AT-02 in `tests/embed.spec.ts`. The visual reference comparison is tracked in [the picker measurements](../../docs/ui/drive.md#embedded-picker).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
