# Drive: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## W4: Drives

Needs: W4 of `modules/organization`.

1. A personal Drive per member; team Drives with managers; today's files become the first administrator's personal Drive

Proves: AT-01.

## W5b: Sharing

Needs: W5a.

1. The Share dialog: people, roles, general access
2. The permission settings panel, with locked choices and their reasons
3. "Shared with me"; breadcrumbs that show only what the person can read

Proves: AT-06.

Can run beside: W5c.

## W8: Versions

Needs: W8 of `modules/office`.

1. Version history: list, open, restore

## N1: Bytes behind an interface (done)

W11's storage part, brought forward.

1. Use `BlobStorage` from the server core, which `connectors/storage` implements — done
2. Keys written once, named by the content's row with size and SHA-256; removal after commit and a sweep (DRV-09) — done

Proves: AT-14.

## K4: Resumable uploads (done)

Needs: N1.

1. Upload sessions in the database and routes that take a part with its range and answer the offset kept — done
2. The page's uploads in parts, with retries from the offset, and the panel of uploads — done

Proves: an upload broken off at half goes on from there (`tests/uploads.spec.ts`, `apps/api/src/uploads.test.ts`).

## W11: Outside sources, read-only (done, against a stand-in)

Needs: W5, N1.

1. `DriveProvider` in `contracts/sources.ts`; each person's connections, with sealed app passwords — done
2. Browse and read a connected Nextcloud as capabilities and a content route, with Nextcloud's limits — done

Proves: AT-15 (`apps/api/src/sources.test.ts`). Remains: an entry in the page, and a real Nextcloud.

## W15: Team Drives

Needs: W5 and W13.

1. Migrate Projects to Team Drives on both databases, keeping catalog IDs and assigning the recorded owner as the first manager.
2. Apply Drive roles and ceilings through the file authorization service.
3. Move subtrees across personal and team storage without changing IDs or content.
4. Show membership and settings in Projects and let administrators recover managerless Drives.

Proves: DRV-02, including immediate revocation and retaining files when a member leaves, and ADM-03, including manager recovery without reading the files.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
