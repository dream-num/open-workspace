# Client core: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W1: Become a package

1. Move `platform/client-core/src` into the package with an `exports` map; apps import from the package name
2. The size check keeps working on the first script

Proves: The 21 end-to-end tests and the size budget.

Can run beside: D1.

## W5: Follow capabilities

Needs: W5a of `modules/authorization`.

1. File actions, menus and the editor shell read the capabilities that come with each file
2. A disabled entry says what drew the line

Proves: AT-05 on the page.

Can run beside: W5b.

## W10: Embedding

Needs: W5, W6.

1. An entry for a file picker and one for an editor that take an embedded session and need no home page

The portal entries use a short-lived session for the selected files. The picker returns a Drive reference to its host. The editor opens the installed product directly and saves against the revision it read.

Acceptance: AT-02 in `tests/embed.spec.ts`. The visual reference comparison is tracked in [the picker measurements](../../docs/ui/drive.md#embedded-picker).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
