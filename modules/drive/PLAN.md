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

## W11: Bytes behind an interface

1. Use `BlobStorage` from `connectors/storage`. Done by N1.

Proves: AT-14.

## W11: Mounted sources

Needs: W5.

1. `DriveProvider` in `contracts/`, with the place connectors register one and the tests every provider runs. Done.
2. One file mounted as a catalog entry that names its source (`files.source_json`, migration 171) and opened read-only: `drive.source.list`, `.browse`, `.mount`, `.unmount`, the content route and `drive.file.read`. Done.
3. The line around a mounted file in `access.ts`: its mounter's alone, reading only, no grant. Done.

Proves: AT-15, with `connectors/nextcloud`.

Leaves for P1: mounting a folder as a place of its own, export where the source allows it, writing back.

## W15: Team Drives

Needs: W5 and W13.

1. Migrate Projects to Team Drives on both databases, keeping catalog IDs and assigning the recorded owner as the first manager.
2. Apply Drive roles and ceilings through the file authorization service.
3. Move subtrees across personal and team storage without changing IDs or content. Recheck access in the transaction that changes placement, and verify both orderings of a move and a permission change.
4. Show membership and settings in Shared drives and let administrators recover shared drives without a manager.
5. Admin › Apps › Drive controls new shared drives across the organization. The same check applies when someone creates, copies or imports a shared drive. [Desktop scenario](../../tests/team-drives.spec.ts) and [HTTP and MCP scenarios](../../apps/api/src/team-drives.test.ts).

Proves: DRV-02, including immediate revocation and retaining files when a member leaves, and ADM-03, including manager recovery without reading the files.

## G5: Finding and ordering

Needs: G1; `platform/intl`'s text step.

1. `drive.file.search`: the caller's view of the catalog, sorted by a stated collation or by date, paged with cursors bound to that order, searched per content language with aliases. Done in `server/search.ts`
2. The page: names ordered by the interface language's collation and found by the same search rules, isolated where they are drawn, shortcuts that wait for a composition, logical sides in the stylesheets. Done in `client/`

Proves: GAT-25 and GAT-26, in `server/search.test.ts` and, through HTTP and MCP on both databases, in `apps/api/src/drive-search.test.ts`; on the page in `tests/text.spec.ts`.

## DS1: Search as the reference product's

Check personal listings on PostgreSQL against the SQLite catalog path. Cover grants, hidden entries, paging and the large private-root workload in `tests/perf/enterprise-load.mts`.

Needs: G5; `knowledge.search`.

1. The query: one line of words and operators, read and written by `platform/core/src/file-query.ts`, with the type of an upload counted as the kind of the editor that opens it. Done
2. `drive.file.search` filters by it, as `q` and as fields; days in the caller's time zone; cursors bound to the filters. Done in `server/search.ts`
3. The page: the card under the box with chips, recent searches and suggested files; the results page at `#/search?q=` with Type, People, Modified, Location, Title only and Labels; Most relevant; the Location column; words found inside Drive's files; Advanced search; the type named on a card without a picture. Done in `client/SearchBox.tsx`, `client/AdvancedSearch.tsx`, `client/search.ts` and `client/Drive.tsx`

Proves: DS1 in `platform/core/src/file-query.test.ts`, `server/search.test.ts`, through HTTP and MCP on both databases in `apps/api/src/drive-search.test.ts`, and on the page in `tests/drive-search.spec.ts`.

## K4: Resumable uploads

Needs: N1, W11.

1. The protocol in `contracts/uploads.ts`: tus 1.0's `HEAD` and `PATCH` with `Upload-Offset`, a start that takes the whole file's size and SHA-256, Google Drive's rules where tus leaves them open. Done
2. Sessions in the files repository on both databases (migration 180), held by one writer at a time and finished once. Done
3. `server/uploads.ts`: the routes, `drive.upload.start`, `.get` and `.cancel`, the checks at the start and before the end, the sweep of expired sessions. Done
4. The page sends files above 5 MB in parts and goes on after a dropped connection (`client/resumable.ts`). Done

Proves: an upload broken off at half goes on from there, in `server/uploads.test.ts` and, through HTTP and MCP on both databases and both stores, in `apps/api/src/uploads.test.ts`; on the page in `tests/uploads.spec.ts`.

## OD1: File parts

Needs: W5, N1. Serves the `prepare` and `discuss` stages of a decision ([decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), point 10).

1. The contracts in `platform/core/src/file-parts.ts`, alone first: `FilePart` with its schema, the rule for a name, the capability ids, the event, the two routes. Done
2. The documents port's `parts`, `part` and `putPart` (`platform/server-core/src/documents.ts`). Done
3. `file_parts` on both databases (migration 826), the repository's methods with their contract, the cleanup of the store of bytes naming a part's bytes, the table copied by a move to PostgreSQL. Done
4. `server/parts.ts`: the rules, the page's routes, the three capabilities and the event; parts counted in the storage, copied by every copy Drive makes, gone with the file, taken along by an organization's export; the two limits as settings. Done
5. The page's functions in `platform/client-core/src/storage.ts` (`putFilePart`, `readFilePart`, `listFileParts`, `filePartUrl`, `partsHere`). Done

The acceptance scenarios, each a test in `apps/api/src/file-parts.test.ts` through HTTP and MCP on SQLite and PostgreSQL:

- **OD1-AT-01.** A part added to a file is named by the SHA-256 of its bytes. The same bytes again, by the page or by a program, answer the part there is and are kept once; one event tells of it. Nothing rewrites or removes a part, and adding one is not a save of the file.
- **OD1-AT-02.** A copy of a file owns copies of its parts, with bytes of its own. Deleting a file for good removes its parts and their bytes and leaves its copies'. Trash keeps them: a file in Trash takes no part and shows none, and has them all when restored. A locked file takes no part; a protected place's parts are refused where its content is. A server module reaches the same parts through the documents port, and may name one by an id of its own, written once all the same.
- **OD1-AT-03.** A part counts in full in the storage its file counts in. One that does not fit the quota, is larger than `files.maxPartMegabytes`, or would be more than `files.maxPartsPerFile` is refused and leaves nothing; a part the file has is answered all the same. A file whose bytes are in a part is refused where it does not fit as the same bytes of content are: moved into a shared drive, moved out of one into a person's storage, and as a draft kept as a copy. A shared drive's own report counts parts as its quota does, and a reader of a shared drive reads a part only while readers may take a copy there.
- **OD1-AT-04.** A part is read by whoever may read its file and added by whoever may edit it, and refused without that on every way in: the page's routes, the capabilities over HTTP, the MCP tools, the documents port. Access taken away is taken away from the parts at once.
- **OD1-AT-05.** What an app reads of a part, by the route or as a tool, is recorded as a copy that left; asking what a part is takes none. An app that may only read adds no part.

Proves: the scenarios above; the rules alone in `server/parts.test.ts`; the repository's contract in `server/testing.ts`, run in memory, on SQLite and on PostgreSQL; the move to PostgreSQL in `platform/database/src/tools/move.test.ts`; the page's side in `platform/client-core/src/storage/parts.test.ts`.

Leaves for OD2: Office's pictures and the image editor's source kept as parts, and what is written under "Open" in the design.

## OD2, step 1: Unused parts removed (dropped)

Dropped by the owner on 2026-12-11 ([on #1287](https://github.com/dream-num/open-workspace/issues/1287#issuecomment-7602535788)): parts are removed only with their file, and a file's space is freed by a person's choice in the fourth step. What had been built, and had reached main, judged only files whose content declared its parts, which none did. The fourth step takes it out: the declarations, the marks, the worker's pass, `drive.file.part.clean`, `files.file.part.removed` and `files.unusedPartDays`, with OD2-AT-01 to OD2-AT-07. Migration 831 stays, since stored schema only moves forward.

## OD2, step 3: Office's pictures on parts (Drive's share)

Office's step ([Office's plan](../office/PLAN.md#od2-step-3-pictures-as-parts-of-the-file-in-progress)) needs three things of Drive, built in the same pull request ([#1326](https://github.com/dream-num/open-workspace/pull/1326)):

- [x] `partEntry` on the documents port: a part whoever may see it, for a module whose own guard asks the caller.
- [x] `adoptPart` on the documents port: bytes a module kept before parts become a part under their name, without access, lock, Trash, quota or limit, and without an event; run again, it answers the part there is.
- [x] `PARTS_IN_USE`: the registry of the readers of which parts a file's content uses, one per kind.
- [x] A file made from another file's content (`create` with `derived`) takes copies of the source's parts; the parts in use count the drafts Drive keeps (`fileDrafts` on both databases) and say when they were read.
- [x] `forDraft` on a part a server module adds: an agent's part for content kept in a worktree is taken although the document's agent changes need review; nothing else is waived.

Proves: `server/parts.test.ts` (adopted bytes, the entry, the registry); through Office, OD2-AT-11 to OD2-AT-16 in `apps/api/src/office-pictures.test.ts` on SQLite and PostgreSQL. No table changes.

## OD2, step 4: Freeing a file's space

Needs: OD2's third step. The owner's decision of 2026-12-11 on [#1287](https://github.com/dream-num/open-workspace/issues/1287); the design is [Freeing a file's space](DESIGN.md#freeing-a-files-space-od2-step-4). Serves the `prepare` stage of a decision.

- [x] The contract in `platform/core/src/file-parts.ts`: `fileSpaceOperations`, what they answer, `files.file.space.freed`; on the documents port `freedPart`, and which lately come parts the content has named in the answer of `PARTS_IN_USE`.
- [x] The dropped removal taken out, migration 831 left as it is.
- [x] Migration 842 on both databases: `file_parts.offered_at` and `file_parts_freed`; the repository's methods (`offerPart`, `freeParts`, `settleFreedParts`, `freedParts`, `freedPart`, `unsettledFrees`) with their contract; the table copied by a move to PostgreSQL.
- [x] `server/space.ts`: what a file takes and what freeing would remove; the freeing in two transactions with the content read on both sides; the sweep that ends one a process left open; bytes handed in again noted on their part.
- [x] The readers: Office's, the image editor's, and what Drive keeps itself.
- [x] The page: `client/FileSpace.tsx` in a file's details.

The acceptance scenarios, each a test through HTTP and MCP on SQLite and PostgreSQL in `apps/api/src/file-space.test.ts`, and in the page in `tests/file-space.spec.ts` where it shows:

- **OD2-AT-20.** A picture taken out of a document and freed is gone with its bytes and the storage falls by its size; one event and an audit entry tell of it. (Page too.)
- **OD2-AT-21.** A picture an open draft uses stays, and so does one whose bytes came and that no content has named yet.
- **OD2-AT-22.** A picture placed again while its file's space is freed is never missing, whatever the order; asked twice at once, a part is freed and told once.
- **OD2-AT-23.** The current content is the same before and after, and an older version shows the picture as removed. (Page too.)
- **OD2-AT-24.** A viewer, or an editor who is not a manager, sees no action and is refused both capabilities, and so is an app that may only read; in a shared drive a manager frees and a contributor does not. A locked file, one under a legal hold, a protected one and one in Trash are refused. (Page too.)
- **OD2-AT-25.** A file whose content nobody can read, of a kind without a reader or of a content the module does not know, keeps everything.
- **OD2-AT-26.** The picture that fills a shape is in use while the presentation shows the shape, and while an open draft does after the presentation lost it; it is freed once neither does.

Proves: the scenarios above; `server/space.test.ts`, with a set clock and the moment each other change happens: an undo, a pasted picture, an upload, a merged worktree and a kept draft before the first reading, between it and the taking, and between the taking and the second reading; an undo after the second reading, which shows the picture as removed until it is placed again; a name in a place the module does not know; a module that fails at the second reading; a process that ended in between; Trash, a lock, a legal hold. The repository's contract in `server/testing.ts`, in memory and on both databases.

## FR3: The first-day files

- [x] Describe durable per-person sample ownership and the live checklist in the [Drive design](DESIGN.md#first-day-samples-fr3).
- [x] Specify the sample-set operations shared by the first-day page and programs, and validate caller-only requests and the possible result shapes.
- [x] Provision the marked native Docs guide and Sheets checklist without a model. The write rechecks the caller’s current access and the prepared source inside the same transaction. Both databases cover atomic retries, transfers and caller isolation.
- [x] Withdraw the marked set through ordinary Drive Trash on both databases. A restored file stays in Drive without re-enrolling the pair.
- [x] Guard the enrolled private sheet and reread its authorized setup source at commit, including inherited sharing and lost administrator authority on both databases.
- [x] Refresh the same private sheet after a setup change with ordinary saves on either database and with native collaboration on SQLite. The [HTTP and MCP tests](../../apps/api/src/first-day-checklist-refresh.test.ts) exercise the separate persistence paths.
- [x] Mark the enrolled originals in each personal file view and in Drive’s list and grid after a rename. Withdrawn originals and copies have no mark.
- [x] Protect the native PostgreSQL collaboration commit with the same source and destination checks. The [server qualification](../../apps/api/src/first-day-checklist-refresh.test.ts) exercises changes to its audience, ownership and source permissions.

## OD3: Upload folders, where a file was sent, and the access check

Needs: OD1. [decision 0093](../../docs/decisions/0093-one-drive-file-parts-and-one-picker.md), points 5 to 7.

1. Contracts in `platform/core/src/file-sending.ts` and the documents port's `uploadFolder`, `sent` and `grantable`, each a commit of its own. Done
2. `file_upload_folders` and `file_sent_places`, migration 840, with Chat's folders copied in. Done
3. `server/sending.ts`: the port's two methods, `drive.file.sent.list`, `drive.file.access.check`, the event `files.file.sent`. Done
4. Chat, Mail and Copilot record where they sent files and take their upload folders from the port. Done

Proves: `apps/api/src/file-sending.test.ts` (OD3-AT-03, OD3-AT-04 from a database of before, OD3-AT-06, OD3-AT-07 over HTTP and MCP on SQLite and PostgreSQL), the repository contract on both databases, `platform/database/src/file-sending.test.ts` (OD3-AT-04), `tests/file-picker.spec.ts`.

Leaves for OD4: "Sent in" in a file's details, the Source filter and `source:`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## MW1: phone file lists

The phone scenarios use the same file and folder APIs as the desktop. They exercise search, folder creation, single-tap opening, renaming from the file menu and persistence after reload in [the mobile tests](../../tests/mobile.spec.ts). The signed-in Google Drive comparison is tracked in [the phone measurements](../../docs/ui/drive.md#on-a-phone).

## BP32: Drive AI and shared-drive parity

- [x] Bounded passive PDF text extraction (`server/pdf.ts`), `drive.pdf.read` and `drive.pdf.ask` grounded in extracted page text with citations, honoring live Drive read ACLs, protected-file rules and workspace isolation (`DRV-BP-001`, `DRV-BP-004`).
- [x] Spoken PDF summaries (`drive.pdf.spoken`, `drive.speech`, `drive.pdf.spoken.created`, optional Save to Drive) with `models.allowance.pdfSpokenSummary` (20/UTC day) and disabled-with-reason UI when off (`DRV-BP-002`).
- [x] AI-assisted Drive organization (`drive.ai.organize.preview`, `drive.ai.organize.apply`, migration 555 `drive_ai_organize_plans`, `drive.ai.organized`) with explicit `confirm: true` preview-before-apply, replay/cross-user protection and `models.allowance.driveOrganize` (30/UTC month) (`DRV-BP-003`).
- [x] Shared-drive governance: department/group overrides on `files.allowSharedDriveCreation` and `files.allowPersonalMoveToSharedDrive`, `drive.policy.shareddrive.get`, `drive.drive.storage.get`, `drive.file.move.batch`, per-shared-drive quotas wired into `STORAGE_QUOTA_PORT` strictly before `atomically`, `RETENTION_PORT` legal holds on deletions/cross-drive exits, and configurable item/depth/member limits (`files.sharedDriveMaxItems`, `files.sharedDriveMaxDepth`, `files.sharedDriveMaxMembers`) (`DRV-BP-005` to `DRV-BP-007`).

Proves: `DRV-BP-AT-01` to `DRV-BP-AT-07` in `modules/drive/server/pdf.test.ts`, `apps/api/src/drive-bp32.test.ts` (HTTP and MCP on SQLite and PostgreSQL), and `tests/drive-bp32.spec.ts` (desktop 1440×900, phone 390×844, `zh-CN`).

## BP55 Step 1: Drive file approvals

- [x] Additive migration `600` (`platform/database/src/schema/drive-approvals.ts`) for `drive_file_versions`, `drive_file_locks`, `drive_file_approvals`, `drive_file_approval_steps`, and `drive_file_approval_history` with transitive `ON DELETE CASCADE` from `workspaces(id)`, SQLite & PostgreSQL repositories, schema snapshots, and move/upgrade-drill coverage.
- [x] Version-bound approval engine (`server/approvals.ts`) working on any Drive file (Docs, Sheets, Slides, Smart Tables, PDFs, uploads), supporting `parallel` and `sequential` modes, directory targets (`user`, `group`, `manager`, `department_head`, extensible `role`, `external`), automatic reset on edit (`drive.approval.reset`), auto-lock on approval (`drive.file.locked`), audited editor unlock (`drive.file.unlock`, `drive.file.unlocked`), and permanent approval stamps on approved versions (`drive.file.versions`).
- [x] Per-org/department/group settings (`drive.approvals.requestAllowed`, `drive.approvals.allowExternalApprovers`), AP3 phone/link decision integration (`workspace.request.decide`), `DRIVE_APPROVALS_PORT` cross-module port, 6 declared `drive.*` events, and HTTP/MCP/CLI/Flows capability parity.
- [x] Drive UI (`client/FileApprovalModal.tsx`, `client/FileApprovalsPanel.tsx`, context menu actions, lock badges, EN + `zh-CN` catalogs).

Proves: `modules/drive/server/testing.ts`, `apps/api/src/drive-approvals.test.ts` (HTTP, MCP, AP3, outbox events on SQLite and PostgreSQL), and `tests/drive-approvals.spec.ts` in Chrome.
