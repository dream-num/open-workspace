# Drive

The catalog of files: names, folders, Drives, lifecycle, versions and sharing, and the place every resource type is found.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W4, W5, W8, N1 (shared storage), W11, W13, W15 (team Drives), G5, EN1 (hashes of originals, verified moves, a leaver handed over), EN2 (protected places), K4 (resumable uploads), in the [roadmap](../../docs/roadmap.md) |
| Requirements | DRV-01 to DRV-09, AUTH-05, GLB-047, GLB-048, ENT-003 |
| Read first | [Permissions on files and documents](../../docs/design/permissions.md), [Drive in the default client](../../docs/ui/drive.md) |
| Depends on | `platform/*`, `modules/authorization`, `connectors/storage` |
| Today | `modules/drive/server/`, `platform/core/src/files.ts`, `modules/drive/client/`. Catalog, uploads, folders and shared drives, trash, copy and the conditional save work in the organization a person works in. The catalog is the organization's: `access.ts` registers files with the authorization service and asks it on every route, every capability and every call of the documents port, so each person sees and may do what their grants and the files' settings say (W5). Shared drives are organization-owned Team Drives (W15). A move checks current source and destination permissions in the transaction that writes its placement and ownership. Lists carry each file's owner, the person's role and capabilities, and the derived `driveId` for files held in a Team Drive; stars and openings are each person's marks (`file_marks`). The page has "Shared with me", an owner column, the Share dialog of `platform/client-core` and menus that follow the capabilities. `drive.access.get` and `.explain` are offered to programs; granting, revoking and settings to the page only. Every change publishes its event in its transaction: `files.file.created`, `changed`, `saved`, `deleted` and `transferred` (W7). The organization's administrators manage files from Admin › Apps › Files (W13) and recover managerless Drives from Manage shared drives (W15), without opening their contents. The module requires a files repository by token and provides `Documents`; `memory.ts` is a second store and `testing.ts` the contract both stores pass. A connector hands Drive a `DriveProvider` (`contracts/`, W11), and `drive.source.list`, `.browse`, `.mount` and `.unmount` let a person mount one file kept at an outside source: an entry of their own that names the source (`source`), holds no content, is hidden from everyone else and only reads; opening it asks the source as that person each time (`server/sources.ts`). On a phone, search sits above the file list. A tap opens a file or folder, its actions button opens the existing file menu, and New is available outside the navigation drawer. Programs find and page files with `drive.file.search` (G5, `server/search.ts`): names sorted by a stated collation, the caller's language unless another is named, with cursors bound to that order and refused as `cursor_expired` once it changes; names searched by the rules of their own language and returned as written, with the name a file was imported under as an alias; all of it over the caller's own view of the catalog, so a file they may not see is in no page. The page orders and finds names by the same rules, isolates them where they are drawn, and names sides logically in its stylesheets. A file can be sent in parts that go on after a break (K4, `server/uploads.ts`, the protocol in `contracts/uploads.ts`): `drive.upload.start` with the whole file's size and SHA-256 answers a session of its caller's alone; parts go by tus 1.0's `PATCH` and `HEAD`, each acknowledged with the offset the store kept; the whole is verified and becomes the file once; an unfinished session expires after a week and the hourly sweep gives it up. The page sends files above 5 MB that way and goes on after a dropped connection. EN1: entries, lists and content are sent `Cache-Control: private, no-store`; a download of a file's bytes, a mounted file's bytes and a program's `drive.file.read` are each recorded as `drive.file.download` about the file (ENT-013). `drive.move.verify` (`server/verify.ts`) compares what a move's source held, ids, folders, names, kinds, SHA-256 and snapshot `rev`, with what Drive keeps, and records the SHA-256 of an original kept before hashes were the first time it is asked (ENT-004). `drive.admin.owner.transfer` (`server/admin.ts`) hands a member's My Drive and their places as last manager of a shared drive to a successor, each file audited with whose it was and became (ENT-014); Directory › Users calls it before removing a member. A shared drive takes a service account of its organization as an internal member with a role, whether or not the drive lets guests in, and the roster marks it (K6, [DESIGN.md](DESIGN.md), settled by the owner on 2026-11-25). For a document whose owner asks that agent changes be reviewed (AP5, [Office](../office/DESIGN.md#agent-changes-need-review-ap5)), the save route and the `save` of the documents port keep no content from an app, an agent or a service account: they ask `DOCUMENT_REVIEW` of `platform/server-core`. |

## Owns

- Resources, folders, personal and team Drives, the trash
- The Share dialog, the permission settings panel, "Shared with me"
- The registry of resource types with their openers, previewers, importers and exporters

## Offers to others

Drive separates browsing metadata, reading content and sharing access. A file update adds the move act when it names a destination folder. Creating a folder with the project flag also requires creating a shared drive. An administrator transferring a member's holdings acts on that member (AGP-024, AGP-025).

- `drive.file.*`, `drive.access.*`, `drive.drive.*` and `drive.source.*` capabilities; file lifecycle and Team Drive membership events
- `drive.file.search`: the caller's files by name, in a stated order, page by page
- `DriveProvider` and the place connectors register one (`@open-workspace/drive-contracts`), with the tests every provider runs

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Done | Catalog on the server, uploads, covers on cards, safe saving | done |
| W4 | Personal files in the organization catalog | done |
| W15 | Team Drive membership, ownership and ceilings, subtree moves, and manager recovery in Admin | done; transaction follow-up in [PR #128](https://github.com/dream-num/open-workspace/pull/128); the populated Google Drive measurements are in [the interface record](../../docs/ui/drive.md) |
| W5b | Sharing with members and groups, the settings panel, the creator as manager (AT-06) | done; guests' own limits come with P1 |
| W8 | Version history | planned |
| N1 | Upload, read, copy and replace file bytes through the local or S3-compatible store. The database commits the immutable key, length and SHA-256. Legacy uploads keep their original keys. | Drive integration implemented. End-to-end storage acceptance is tracked in [#6](https://github.com/dream-num/open-workspace/issues/6). |
| W11 | The `DriveProvider` contract, and one file of an outside source mounted and opened read-only (AT-15) | done, with [the Nextcloud connector](../../connectors/nextcloud/README.md) tested against a stand-in |
| W13 | The files page in Admin: find any file, see who has access and its settings, change and lock a setting, add or remove access, hand a file over, without opening it (`server/admin.ts`, `client/AdminFiles.tsx`) | done |
| P1 | Mounted sources through `DriveProvider` | planned |
| G5 | Sorting by a stated collation with cursors bound to it; search per content language, original names kept (GAT-25, GAT-26) | done: `server/search.ts` with `search.test.ts`, and `apps/api/src/drive-search.test.ts` through HTTP and MCP on SQLite and PostgreSQL; the page in `tests/text.spec.ts`, written and not yet run in a browser. No migration: the order is made by the server, not by SQL |
| K4 | Resumable uploads: a session per caller, parts acknowledged with their offset, the whole verified before it becomes the file once, expired sessions swept; the page's large uploads go on after a break (ENT-003) | done: `server/uploads.ts` with `uploads.test.ts`, the repository's contract on both databases (migration 180), and `apps/api/src/uploads.test.ts` through HTTP and MCP on SQLite and PostgreSQL with the data directory and the S3 stand-in; the page in `client/resumable.ts` with `resumable.test.ts`, and `tests/uploads.spec.ts`, written and not yet run in a browser |
| EN1 | Content and lists kept by no cache (`private, no-store`), every download in the audit, a move proved by `drive.move.verify` with every original's SHA-256, a leaver handed over in one step by `drive.admin.owner.transfer`, a person's draft kept beside a file on a conflict by `drive.draft.*` (ENT-001 to ENT-004, ENT-012 to ENT-014) | in progress: EAT-04, EAT-07 and EAT-11 pass over HTTP and MCP on SQLite and PostgreSQL (`apps/api/src/enterprise.test.ts`), and the server's part of EAT-09 (`apps/api/src/drafts.test.ts`). A leaver's Sites (Drive files) and flows go in the same step: Drive provides `HANDOVERS` (`platform/server-core/src/handovers.ts`), which the automation module registers with, and `drive.admin.owner.transfer` answers what other modules handed in `more` (EAT-11 with a Site and two flows, on SQLite and PostgreSQL). Left: a moved browser's page asking for the report itself |
| K6 | A service account of the organization as a member of a shared drive with a role, its access following that role, marked on the roster and in `drive.drive.member.added` (AGT-25) | done: `server/team-drives.test.ts`, `apps/api/src/service-accounts.test.ts` through HTTP and MCP on SQLite and PostgreSQL, `tests/service-accounts.spec.ts` |
| EN2 | Protected places: content on the page's routes, `drive.file.read`, the documents port, copies and the index held to the protection's condition; lists and search keep the name without a preview, marked `protected`; Admin › Security › Protected files (`client/AdminProtected.tsx`); the file menu's "Ask to open in this browser" | in progress: held by `apps/api/src/protected-files.test.ts`; the page by `tests/protected-files.spec.ts`, written and not run. Left: a shared drive's manager approves from the Manage shared drive panel (DESIGN.md, Open) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An id survives renaming and moving
- Bytes are keyed by stable ids, never by a path a person sees
- A mounted file's content and permissions are its source's: nothing of it is kept here, every action but reading is refused in `access.ts`, and no route or capability takes a user of the source
- The default client follows Google Drive; measures are recorded in `docs/ui/`
