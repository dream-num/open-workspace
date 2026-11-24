# Nextcloud: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W11: Contract and read-only prototype

Needs: W5.

1. `DriveProvider` in the Drive contracts (`modules/drive/contracts`), with the tests every provider runs (`testing.ts`). Done.
2. Open one file read-only; a forged user parameter changes nothing. Done: `drive.ts` over WebDAV and the OCS share API, each member's sealed binding, the address rules of outside calls, and Drive's mount of the file.
3. Run it against a real Nextcloud server and correct what the stand-in got wrong. Open: none was available to this step.

Proves: AT-15, in `nextcloud.test.ts` here (the connector and the provider contract), `modules/drive/server/sources.test.ts` (Drive alone), `apps/api/src/nextcloud.test.ts` (HTTP and MCP, SQLite and PostgreSQL) and `tests/nextcloud.spec.ts` (the page).

Can run beside: `connectors/storage`.

## P1: Writing back

Needs: W8.

1. Conditional write, conflicts, visible save states, both entries

Proves: AT-18.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
