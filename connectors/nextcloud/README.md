# Nextcloud

Nextcloud as a source of files and as a host that opens the editor.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W11, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NC-01 to NC-07, CON-01 to CON-04 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `modules/drive` contracts, `platform/core`, `platform/server-core` |
| Today | `@open-workspace/connector-nextcloud`, a server module (`nextcloud`) that hands Drive a read-only `DriveProvider`. An administrator sets the organization's Nextcloud address (`nextcloud.address`); a member connects their own account with an app password (`nextcloud.account.connect`, over HTTP and the command line), which the server verifies with that Nextcloud and keeps sealed, bound to the member, the organization and the address. Through Drive's `drive.source.*` a member browses their files there, mounts one and opens it read-only. Written from Nextcloud's published API documentation and tested against a stand-in (`tests/support/nextcloud-server.mjs`); it has not met a real Nextcloud server yet. No writing back, no `EditorHost`, no entry inside Nextcloud. |

## Owns

- A `DriveProvider` for Nextcloud (`drive.ts`), and later an `EditorHost`
- Each member's binding to their Nextcloud account, sealed (`accounts.ts`), and the organization's Nextcloud address
- The translation of Nextcloud's permissions (`permissions.ts`) and the reading of its WebDAV answers (`dav.ts`, `xml.ts`)
- The requests to Nextcloud, under the rules of every request to an address someone chose (`transport.ts`)

## Offers to others

- What the connector supports, stated: reading, and nothing else yet
- `nextcloud.account.get`, `.connect`, `.disconnect`; the events `nextcloud.account.connected` and `.disconnected`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W11 | The contract and a prototype that opens a file read-only (AT-15) | done against a stand-in; a run against a real Nextcloud server is open ([DESIGN.md](DESIGN.md#open)) |
| P1 | Writing back, both entries, conflicts, visible save states (AT-18) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Its permission bits are translated inside the adapter only
- Reading is not exporting; an unknown ability is not granted
- User and permission parameters from the other side are never trusted: no function takes a Nextcloud user as an argument
- A sign-in is sent only to the address it was verified at; a redirect is never followed
- An answer that cannot be read, or is larger than its limit, refuses the call; nothing remembered stands in for the source
