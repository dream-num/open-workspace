# Office: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## T1: More tools (done)

The presentation, smart table and whiteboard capabilities read and change the current collaborative document. The export capability creates a downloadable file through Drive’s document port. Drive rechecks source and destination permissions before publishing it.

Outbox failure and recovery are exercised in `apps/api/src/office-tool-recovery.test.ts` against SQLite and PostgreSQL.

The [acceptance and handoff](T1-acceptance.md) maps each design scenario to its service or editor test and describes the integration points for translation and minutes.

Can run beside: Anything.

## T5: Optional covers and queued Office work

The [cover service](../../services/covers/README.md) owns the browser and render page. The workspace keeps its authenticated HTTP and MCP routes and uses the configured provider. The Docker Compose profile is off by default. The worker runs permission-checked conversions and document tools on separate queues. A caller can submit an Office tool, track or cancel the task and retrieve its private result through their original grant. The [acceptance record](T5-acceptance.md) lists the local and hosted checks.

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

## MW2: Mobile Office plugins

A PDF opens in the SDK’s page overview on a phone. Tapping a page opens its editor; the preview button returns to the overview. The app registers the read-only viewer where the file cannot be edited and the print plugin where printing is permitted. The remaining phone features and their upstream package exports are tracked in [#64](https://github.com/dream-num/open-workspace/issues/64).

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
