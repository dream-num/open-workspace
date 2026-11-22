# Nextcloud

Nextcloud as a source of files and as a host that opens the editor.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W11, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NC-01 to NC-07, CON-01 to CON-04 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `modules/drive` contracts, `modules/office` |
| Today | `@open-workspace/connector-nextcloud`: `drive.ts`, a `DriveProvider` over WebDAV (PROPFIND, GET) and OCS (who a login is), read-only, and `permissions.ts`, the one place Nextcloud's permission bits and share attributes are translated. Drive's `sources` module (`modules/drive/server/sources.ts`) lets a person connect their own account with an app password on a server the deployment names, browse it and read what Nextcloud lets out (AT-15). Tested against the stand-in of `tests/support/nextcloud-server.mjs`; no real Nextcloud has been run. No entry in the page yet, and none inside Nextcloud. |

## Owns

- A `DriveProvider` and an `EditorHost` for Nextcloud

## Offers to others

- What the connector supports, stated

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W11 | The contract and a prototype that opens a file read-only (AT-15) | done, against a stand-in; a real Nextcloud and the page's entry remain |
| P1 | Writing back, both entries, conflicts, visible save states (AT-18) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Its permission bits are translated inside the adapter only
- Reading is not exporting; an unknown ability is not granted
- User and permission parameters from the other side are never trusted
