# Nextcloud: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W11: Contract and read-only prototype (done, against a stand-in)

Needs: W5.

1. `DriveProvider` in the Drive contracts — done (`modules/drive/contracts/sources.ts`)
2. Open one file read-only; a forged user parameter changes nothing — done (`connectors/nextcloud`, `modules/drive/server/sources.ts`)

Proves: AT-15 (`apps/api/src/sources.test.ts`, `connectors/nextcloud/*.test.ts`), against the stand-in Nextcloud.

Remains: the same tests against a real Nextcloud 28 to 31, and an entry in the page.

Can run beside: `connectors/storage`.

## P1: Writing back

Needs: W8.

1. Conditional write, conflicts, visible save states, both entries

Proves: AT-18.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
