# Drive

The catalog of files: names, folders, Drives, lifecycle, versions and sharing, and the place every resource type is found.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, W5, W8, N1, K4, W11, W13, W15 (team Drives), G5, EN1 (hashes of originals, verified moves, a leaver handed over), EN2 (protected places), in the [roadmap](../../docs/roadmap.md) |
| Requirements | DRV-01 to DRV-09, AUTH-05, GLB-047, GLB-048 |
| Read first | [Permissions on files and documents](../../docs/design/permissions.md), [Drive in the default client](../../docs/ui/drive.md) |
| Depends on | `platform/*`, `modules/authorization`, `connectors/storage` |
| Today | `modules/drive/server/`, `platform/core/src/files.ts`, `modules/drive/client/`. Catalog, uploads, folders and projects, trash, copy and the conditional save work in the organization a person works in. The catalog is the organization's: `access.ts` registers files with the authorization service and asks it on every route, every capability and every call of the documents port, so each person sees and may do what their grants and the files' settings say (W5). Projects are organization-owned Team Drives (W15). Lists carry each file's owner, the person's role and capabilities, and the derived `driveId` for files held in a Team Drive; stars and openings are each person's marks (`file_marks`). The page has "Shared with me", an owner column, the Share dialog of `platform/client-core` and menus that follow the capabilities. `drive.access.get` and `.explain` are offered to programs; granting, revoking and settings to the page only. Every change publishes its event in its transaction: `files.file.created`, `changed`, `saved`, `deleted` and `transferred` (W7). The organization's administrators manage files from Admin › Apps › Files (W13) and recover managerless Drives from Manage Team Drives (W15), without opening their contents. The module requires a files repository by token and provides `Documents`; `memory.ts` is a second store and `testing.ts` the contract both stores pass. The bytes of files are in the deployment's store of bytes (`BLOB_STORAGE`, `connectors/storage`), the data directory or an S3-compatible object store: written once under a key the content's row names with their size and SHA-256, removed once a committed change stops naming them, and swept after a day when a process left them behind (`blobs.ts`, N1, [decision 0047](../../docs/decisions/0047-bytes-behind-blob-storage.md)); reading them answers one `Range`. Uploads go in parts, each answered with how much is kept, so one broken off goes on from there (`uploads.ts`, migration 21, K4), and the page shows them in a panel at the bottom right after Google Drive's (`client/UploadPanel.tsx`, `client/transfers.ts`). A person connects their own Nextcloud account and reads it through Drive, read-only, with what Nextcloud allows (`sources.ts`, `contracts/sources.ts`, `connectors/nextcloud`, W11); there is no entry for it in the page yet. |

## Owns

- Resources, folders, personal and team Drives, the trash
- The Share dialog, the permission settings panel, "Shared with me"
- The registry of resource types with their openers, previewers, importers and exporters

## Offers to others

- `drive.file.*`, `drive.access.*`, and `drive.drive.*` capabilities; file lifecycle and Team Drive membership events

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | Catalog on the server, uploads, covers on cards, safe saving | done |
| W4 | Personal files in the organization catalog | done |
| W15 | Team Drive membership, ownership and ceilings, subtree moves, and manager recovery in Admin | implemented; reference measurements pending |
| W5b | Sharing with members and groups, the settings panel, the creator as manager (AT-06) | done; guests' own limits come with P1 |
| W8 | Version history | planned |
| K4 | Resumable uploads: sessions, parts acknowledged with their offset, the panel of uploads | done |
| W11 | The `DriveProvider` contract and a read-only Nextcloud prototype (AT-15), as capabilities and a content route | done, against a stand-in; the page's entry remains |
| N1 | Bytes through `BlobStorage`, with `connectors/storage`, on the data directory or an object store (AT-14); W11's storage part | done |
| W13 | The files page in Admin: find any file, see who has access and its settings, change and lock a setting, add or remove access, hand a file over, without opening it (`server/admin.ts`, `client/AdminFiles.tsx`) | done |
| P1 | Mounted sources through `DriveProvider` | planned |
| G5 | Sorting by a stated collation with cursors bound to it; search per content language, original names kept (GAT-25, GAT-26) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An id survives renaming and moving
- Bytes are keyed by stable ids, never by a path a person sees
- The default client follows Google Drive; measures are recorded in `docs/ui/`
