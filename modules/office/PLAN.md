# Office: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## T1: More tools

1. Tools for presentations, smart tables and whiteboards; an export tool that puts its result in Drive

Proves: Tool tests.

Can run beside: Anything.

## W5c: Editors follow capabilities (done, with W8)

Needs: W5a.

1. Provide `IAuthzIoService`; disable copy, print, export, comment by capability
2. Refuse download, export and duplicate on the server

Proves: AT-05.

Can run beside: W5b.

## W8: Collaboration (done)

Needs: W5.

1. Editors connect to the collaboration service instead of saving snapshots
2. Document tools write as participants
3. Snapshots record their log position; restore after a restart

Proves: AT-08, AT-09.

## W12: Worktree stays off

Needs: W6.

The Office server registers `features.worktree.enabled` with a default of `false`. An organization can record the disabled value. A request to enable document branches is rejected.

The API tests cover discovery, refused writes, version history for the setting and a queued branch operation on SQLite and PostgreSQL. Browser and CLI checks exercise the normal entry points.

Proves: AT-10, AT-47.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
