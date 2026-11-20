# Nextcloud

Nextcloud as a source of files and as a host that opens the editor.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W11, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NC-01 to NC-07, CON-01 to CON-04 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `modules/drive` contracts, `modules/office` |
| Today | Nothing. |

## Owns

- A `DriveProvider` and an `EditorHost` for Nextcloud

## Offers to others

- What the connector supports, stated

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W11 | The contract and a prototype that opens a file read-only (AT-15) | planned |
| P1 | Writing back, both entries, conflicts, visible save states (AT-18) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Its permission bits are translated inside the adapter only
- Reading is not exporting; an unknown ability is not granted
- User and permission parameters from the other side are never trusted
