# Drive: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. Permissions are detailed in `docs/design/permissions.md`.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface DriveFile { ref: ResourceRef; name: string; kind: string; parent?: Id<"resource">; drive: Id<"drive">; revision: string; trashedAt?: number; capabilities: FileCapabilities }

interface ResourceKind {                       // contributed by a module for its files
  kind: string; opener?: Opener; previewer?: Previewer; importer?: Importer; exporter?: Exporter;
}
```

Published since W11, in [`contracts/index.ts`](contracts/index.ts) (`@open-workspace/drive-contracts`): `DriveProvider`, what a connector to an outside source of files implements, with `ProviderAbilities` (CON-01), `SourceRef`, `SourceEntry`, `SourceActions` and `DriveSources`, the service a connector registers its provider with. Every call of a provider is handed the verified `ExecutionContext` and no user of the source. [`contracts/testing.ts`](contracts/testing.ts) is the set of tests every provider runs (CON-04).

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `files`, `file_content`: exist
- `team_drives` and `team_drive_members` (W15). Both are keyed by organization and the existing project id. The project catalog entry keeps its name, kind, path and dates. The migration appoints its recorded owner as the first manager. This is the creator unless an administrator transferred the project before the migration. Policy and locks are versioned together. A removed Drive member keeps a row without a role so a direct or inherited file grant cannot silently restore their access.
- `files.source_json` (W11, migration 171): for a mounted file, the connector and the file's id and path at the source. Written with the entry and never changed by a later write of it; both stores keep that, by the contract tests.
- `file_uploads` (K4, migration 180): a resumable upload's session, with its caller, the file it makes or replaces, the declared size and SHA-256, the offset last acknowledged, what the store recorded of the pending object, who writes to it until when, and when it finished. No reference to `files`: a new file exists only once the bytes are verified
- `file_versions` (file, revision, snapshot ref, by, at): W8
- Bytes in `BlobStorage`

## How it works

- A file's id survives renaming and moving. A save names the revision it started from and is refused if the file has moved on.
- Creating a file gives its creator the manager role on it; in a team Drive that is a grant and not ownership.
- Trash marks first; cleaning happens later and never removes a version something still refers to.

## Mounted files (W11)

A file kept at an outside source is mounted, not imported: its entry names the source (`source: { provider, id, path }`) and holds no content. `server/sources.ts` holds the providers connectors registered and the capabilities; what follows holds for every provider.

- **One person's.** The entry belongs to whoever mounted it and is hidden from everyone else. Another person mounts the file themselves and is then asked about at the source in their own name. So no one reads a source through someone else's identity there, and a service account's reach is no one's permission (NAS-03, CON-03).
- **Reading only.** `access.ts` puts a boundary around the entry in the placement the authorization service decides from: every action is answered there, `read` alone is allowed, and no grant may be put on it. Renaming, moving, trashing, deleting, copying, duplicating, downloading, exporting, sharing, saving and an administrator's grant or transfer are therefore refused in the one place that decides, by every way in: the page's routes, the capabilities, the documents port other modules use. The refusal says where the file is kept. A person's own star and opening are their marks and still work; `drive.source.unmount` takes the entry off.
- **The source is the authority (CON-02).** Opening asks the provider at that moment, as the caller, and Drive checks the answer again: the id must be the one mounted and the source must allow reading. Nothing of the content is kept: no blob, no snapshot, no cover. The collaboration service's mirror and the documents port's `read` and `bytes` leave a mounted file alone.
- **Who is asking** is in the call's context. No route and no capability takes a user of the source; the capabilities' inputs are closed, so a forged `userId` is an unknown field and is refused. A catalog a browser hands over is stored without any `source` it names.
- **What a connector lacks is switched off (CON-01).** This step's connector supports reading alone. Export stays off as well: reading is not exporting (NC-04).
- **Limits.** A mounted file's bytes are streamed from the source up to the largest file the organization takes (`files.maxUploadMegabytes`); `drive.file.read` reads text up to what it reads of an upload.

An Office or PDF file is mounted with the editor that opens it (`openWith`): the entry is of that editor's kind with `importName` set, as an upload opened with an editor is, and the page converts the bytes for viewing each time, since the person may not save the conversion.

## Finding and ordering (G5)

`drive.file.search` (`server/search.ts`) answers one page of the caller's files, for programs; the page holds the whole catalog and orders and finds in it by the same functions of `platform/intl`.

- **Permission first.** The capability works on `access.visible`, the caller's own view of the catalog, as `drive.file.list` does. Matching, ordering, counting and paging happen on that view, so a file the caller may not see shifts no page and lends nothing to an answer (GLB-048). A page asked for after a grant was taken away holds what the caller may see then.
- **The order is stated.** Names are sorted by the collation of one language with digits by value: the `collation` asked for, a BCP 47 tag that may name rules (`de-DE-u-co-phonebk`), or else the caller's interface language from the execution context. The answer names the locale applied, the rules and the release of the collation data. `modifiedAt` is the other order. A file's id breaks ties, compared by code unit: no language's rules order, fold or find an id (GLB-047, GLB-012).
- **Cursors.** `nextCursor` is bound to the sort field, the direction, the collation's id, the question, its language and the folder. With any of them changed it is refused, `precondition_failed` with `detail.reason` `cursor_expired`, and the caller starts again; this is what happens to a cursor held across a change of the caller's language when no collation was named. The page size is not part of the order.
- **The order is the server's, not a database's.** The catalog is read whole and ordered in the process with `Intl.Collator`, so SQLite and PostgreSQL answer the same pages and no migration was needed. The release of the data is the runtime's ICU; two servers of one deployment on different releases would refuse each other's cursors rather than page wrongly.
- **Search.** Each name is searched in its own language, told from its script and the caller's language (`language` overrides the latter), by the derived index of `platform/intl/src/search.ts`. The name comes back as written. A hit says what it was found by: `name`, or `alias` with the other spelling, which today is the name a file was imported under (`importName`) and whatever an `AliasProvider` gives; none ships.
- **Numbers.** A page holds 100 files unless the caller names a `limit`, of at most 1000: the Google Drive API's `pageSize` for `files.list`. A question is at most 200 graphemes.

## Resumable uploads (K4)

A file sent in parts (ENT-003; [design/clients.md](../../docs/design/clients.md)), for phones that lose their network and files too large for one request. The protocol is in [`contracts/uploads.ts`](contracts/uploads.ts), the server in [`server/uploads.ts`](server/uploads.ts), the page's side in [`client/resumable.ts`](client/resumable.ts).

- **The protocol.** The parts follow tus 1.0's core protocol, which the issue asks for and which apps' libraries already speak: `HEAD` on the session's address answers `Upload-Offset`; `PATCH` sends bytes from the `Upload-Offset` it names, as `application/offset+octet-stream`, and is answered with the new offset; another offset is refused with 409 and the offset kept. The start is not tus's creation: it is the capability `drive.upload.start` (and `POST /workspace-api/uploads` for the page), because the workspace asks for the whole file's SHA-256 and its place before the first byte. Where tus leaves a choice, Google Drive's resumable upload decides: a part that is not the last is a multiple of `partSize`, the store may keep less than a part it was sent and says so, the last part answers with the file, and a session lasts a week.
- **One caller's.** A session's id is 256 random bits. It is found only by the person who started it, in the organization they started it in; to anyone else, and to a session past its expiry, every way in answers 404, so the id is no key to it. Programs reach the same sessions with their token: `drive.upload.start`, `.get` and `.cancel` over HTTP, MCP and the command line, and the parts over HTTP. Flows leave them out: a flow has no bytes to send in parts.
- **Each part against the session.** A part may not go past the declared size; one that is not the last is a multiple of the store's granularity (1 byte on the data directory, 8 MiB on S3); its offset must be the one the store says it kept, read again from the store whenever a request takes the session up, so a part sent twice is kept once. A request holds the session while it writes (a minute, renewed while bytes arrive); another gets 423 and asks again. What a write kept is recorded whatever stopped it, so a dropped connection costs at most the part in flight.
- **Verified, then the file's, once.** The bytes are one pending object of `BlobStorage` under a key no row names. When the last byte arrives the store verifies the size and the SHA-256 declared at the start; a mismatch removes the bytes and the session. Then one transaction marks the session finished, makes the file or replaces its bytes, and publishes `files.file.created` and `files.file.saved`, or `files.file.saved` alone. The last part sent again answers the same file. Starting, following and cancelling a session publish no event: a session is its caller's alone and changes no file.
- **Limits, at both ends.** The largest upload (`files.maxUploadMegabytes`) and the caller's right to add to the folder or edit the file are asked when the session starts and again before its bytes become the file's; a file grown too large is refused with 413 and the session ends.
- **Cleaning.** An unfinished session expires a week after it starts, Google Drive's lifetime of a resumable session (`UPLOAD_LIFETIME`). The hourly sweep gives expired sessions up with what they kept, then the store's own sweep removes pending objects older than that; neither removes bytes a row names.
- **The page** sends a file above 5 MB, Google Drive's limit for a simple upload, in parts of 8 MiB after hashing it, and after a break waits one second, then twice as long each time up to 64 seconds, asks the offset and goes on; it gives up after eight failures in a row. Smaller files keep the one-request upload.

## Team Drive roles (W15)

The Drive's role supplies a file role to everything it holds. The file's own grants and settings still go through Authorization, where the Drive's settings are ceilings. The Drive owns the file. The creator can manage it under an ordinary, revocable grant when `creatorsManage` allows it.

| Drive role | File role supplied | Drive actions |
| --- | --- | --- |
| Viewer | Viewer | Read |
| Commenter | Commenter | Read and comment |
| Contributor | Editor | Add and edit content |
| Content manager | Editor | Add, edit, move, trash and restore content |
| Manager | Manager | Manage membership and settings, organize content and delete it permanently |

A file's Drive is determined by its project ancestor. Moving a folder re-evaluates its descendants against the destination without changing any file IDs. The source Drive checks permission to move out, and the destination checks permission to add. A move to personal storage assigns personal ownership to the entire subtree, in the same transaction as changing its parent ([decision 0040](../../docs/decisions/0040-team-drive-ownership.md)). The settings for guests, outside collaborators and viewer and commenter copies apply to both Drive and the editors.

A move or a restore that changes placement rechecks the source and destination permissions with current organization membership, grants, and group membership inside the file transaction. The file transaction holds the write lock across the checks, the catalog and ownership updates, and the change event. The same checks apply to a rename or other access-controlled change bundled with the move ([decision 0047](../../docs/decisions/0047-authorization-reads-in-file-transactions.md)).

A move that gives others the file, or more of it, is sharing it (AGP-024, issue #481). `drive.file.update` declares `share` on the file, reaching people, beside `move` when the input names a folder, and narrows it away (the capability's `acts`) when the move gives nobody anything. Who it gives the file to is the authorization service's answer (`gains`): Drive passes the file's placement now and where the move puts it, owned as the move owns a file it takes out of a shared drive, and a shared drive names its members (`AccessBoundary.members`). Anyone whose role is new or higher counts, so a folder that raises a viewer to editor is sharing; the mover is left out, so taking a file out of a shared drive into one's own files is not. A caller who may not list who has access to the file or to the destination is asked for `share` and told no names. The answer is kept for the call that asked it (`callOf`, a mark the pipeline makes and no client sets), since the acts and the confirmation both ask it. A rule that asks first shows the destination by name and whom it gives the file to by name and role ("Team, which gives the file to Grace as editor (now viewer)"), and binds the subjects and roles, sorted. A confirmed move holds that inside its file transaction, beside the move's own checks (decision 0047): a destination that gives the file to others than were approved asks again and nothing moves (issue #479). An agent's move that was decided as giving nobody anything, and so needed no `share`, holds inside the transaction that the destination still gives nobody anything, and stops with a retryable conflict otherwise. Whoever is given the destination afterwards is shared with by whoever gives it. A person's own call in the page names no acts.

An organization administrator manages Drive metadata and can appoint a manager to a Drive without one. The administrative capability alone grants no file access. Drive shows these organization-owned places under Shared drives. The catalog uses the underlying `project` kind, and the routes keep their existing paths ([decision 0048](../../docs/decisions/0048-shared-drive-naming.md)).

A shared drive takes a service account of its organization as a member (K6, AGT-25, [decision 0056](../../docs/decisions/0056-service-accounts-and-consent.md)), as Google Drive takes a service account: by its id, with one of the five roles, through `drive.drive.member.add` and its Admin twin, and its access to the drive and everything in it follows that role like a person's. Drive asks `SERVICE_ACCOUNTS` (`platform/server-core/src/service-accounts.ts`) for an id the directory of members does not know; one of another organization, or a disabled one, is no one here. A shared drive's manager who is an organization member lists the organization's active service accounts (id and name only, never credentials or disabled accounts; organization guests and service accounts are refused) through `drive.drive.serviceaccount.list` (via `SERVICE_ACCOUNTS.active`), and Manage members and Admin › Apps › Manage shared drives offer them beside people in the member picker. A service account's token has a guest's standing in its organization everywhere else, but a shared drive counts the organization's own service accounts as internal members (see "Settled by the owner"): a drive that keeps guests out still takes one, and turning guests off leaves it its reach, active on the roster. `isGuest` in `server/team-drives.ts` and the boundary in `server/access.ts` leave a caller of the kind `service` out of the guest setting, since its token acts only in its own organization; a manager's grant on a file in the drive to it passes the boundary's check, which asks `SERVICE_ACCOUNTS` for an id that is nobody's member. A move, copy, upload or edit rechecked inside the catalog's transaction (`checkMove`) re-reads a member's role from the directory; a service account, nobody's member, passes there on its token's standing, which identity read again, with the account's state and organization, when the call began, since `SERVICE_ACCOUNTS`' store cannot be read inside that transaction. One of another organization is no one here, and a disabled one keeps its place, shown inactive in Admin, and reaches nothing. The roster and `drive.drive.member.added` mark it with `kind: "service"` and give its name; the page shows it badged as a service account.

## Drafts kept on a conflict (EN1)

ENT-001 and ENT-002, `server/drafts.ts`. When an editor's save is refused because the file moved on, or saving keeps failing, the page hands what the editor holds to `drive.draft.keep`, and Drive keeps it in `file_drafts` (migration 219): one row per person and file, replaced by a newer one, removed with the file, at most 200 per person (the oldest go). Only its person lists it (`drive.draft.list`), reads it with its content (`drive.draft.get`), discards it (`drive.draft.discard`) or keeps it as a copy next to the original, "<name> (my changes)", with the draft as the new file's content (`drive.draft.copy`, which needs what copying the file needs). Keeping one needs the file's read access, not its edit access: someone whose edit access was taken while they worked still gets their work back. A program's read of a draft is a copy of the content that leaves, recorded as a download, with the download check of a shared drive; the page's read to compare is not. A protected file keeps no draft (ENT-025): `keep`, `get` and `copy` refuse it with `PROTECTED_DRAFT`, so a draft kept before the protection is not read any more either. The events `files.draft.kept` and `files.draft.removed` name the file and why, never what the draft holds.

## Asking for access (AP3)

`drive.access.request` and the pipeline's refusal of an agent's call both go through the request service (`platform/server-core/src/requests`), which Drive answers in [`server/requests.ts`](server/requests.ts) (AGP-033, AGP-AT-05):

- **Who is asked.** A file in a shared drive: the drive's managers, any one of whom decides (`managers:drive.drive:<id>`, read from the drive's roster when someone lists or decides). A personal file: its owner, while they are an active member; an owner who left is passed over at once. The organization's administrators follow as the last stage, by the request service.
- **What can be asked for.** Viewing, commenting and editing, by the action the call needed (`read`, `comment`, `edit`, `create_child`). Managing is not asked for. A shared drive's root, a mounted file and a file in Trash take no grant, so nothing is asked.
- **What approving does.** `authorization.grant` as the decider, to whoever asked, at the role asked for: Drive's own sharing with its own rules, so a shared drive that takes nobody from outside its members refuses and the request stays waiting. An administrator the request reached shares with `administerGrant`, as Admin does.
- **Whose access.** The request is for the person or service account, not for the agent or app the call came through: whether they may do it already is asked without the delegation and the agent, so a limit of the agent's own never asks an owner.
- **What whoever asked is told.** Not the file's name, until it is theirs to open: the request names the file to its deciders only.

## Interface

Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## First-day samples (FR3)

[SET-023 and SET-026](../../docs/requirements-first-run.md#23-the-first-day) call for two marked files in the first administrator's personal Drive. A short getting-started document opens in Docs. A sheet opens in Sheets and shows what remains of setup. Both work when Drive and Office are installed and no model is configured. The browser also seeds ordinary [starter templates](../../apps/web/src/apps/samples.ts) on first use. Their names, template ids and contents are independent of this pair.

### Ownership and removal

Drive owns the association between the signed-in person, their organization and the actual file id for each purpose (guide or checklist). Record it durably on both database adapters. Drive uses this association for the sample mark, the links from the first day and the single action that removes the samples. A rename or move within personal Drive preserves it. A copy is an ordinary file. Existing files stay ordinary, including a person's own file with the same name or a browser-imported id beginning with `sample-`.

The first-day entry can ask for the set more than once. Reserve each purpose once per organization and person, and make provisioning resumable after either file is created. The existing `office.document.create` creates native files from text or rows. Its result supplies the real file id. The durable association must survive a failure between creating the file and returning it. A retry must recover the original result even after an ordinary request receipt expires. Opening the workspace on two devices must lead to the same pair. A person who has withdrawn the set does not receive it again on the next visit.

The removal action takes the current person and organization from the authenticated call. It resolves only the registered ids, checks that they still belong to this person in personal Drive and that current Drive permissions allow trashing them, and sends the eligible files to Trash through Drive's normal lifecycle. Record the withdrawal so a simultaneous refresh or provision cannot recreate them. Removal resumes safely when one file is already in Trash or has been deleted. A transferred file, another person's samples, ordinary copies and other items a person placed in the same folder are outside the removal. The normal Drive restore action remains available.

### The checklist sheet

The row source is the same authorized `admin.setup.get` view as the [setup page](../../platform/client-core/DESIGN.md#the-set-up-pages). Use the installed steps in their display order. Include the steps still to do or left for later, with the step title, state and any waiting dependency the caller can see. A completed or dismissed step leaves the list, a reopened one returns. A sheet with nothing outstanding shows the headers and no pending rows. Exclude actor identifiers, keys, configuration values and one-time links.

Derive the initial sheet from the current view and reconcile on first-day reopening, including when the installed module set changed while the server was stopped. A handler for `admin.setup.step.changed` reads the current authorized view again and refreshes the managed rows of that same sheet. Replaying or delivering events out of order must converge to the current setup state. Use the normal Office write path, including its current revision or conflict handling, preserve unrelated sheets and cells, and remove stale trailing rows when the list shrinks. Before each write, resolve the canonical checklist id again from the durable association. Verify that its current owner is still the registered person, that it is still in that person's personal Drive, and that its effective audience is still private to them, including inherited grants and link access. A transfer, a move into shared storage, or broader sharing stops privileged updates to that sheet. Recheck both the source authorization and the destination's current access and content version at the point the write commits, using Drive and Office's conflict checks. If sharing or the source changes concurrently, discard the prepared rows and re-evaluate before retrying. Reading the administrator's list requires its ordinary authorization even when the refresh runs in a worker. Provisioning and refresh do not enable Copilot or call a model.

Drive provides an internal guarded commit for the enrolled checklist. It reads the pair and withdrawal marker, catalog ancestors and inherited grants under the same transaction as the write. A group or organization grant broadens the audience even if that group is empty today. A protected place also excludes background writes. On both databases the current administrator and installed setup probes can be read in that transaction. Only checklist transactions take the additional identity, model and setup locks on PostgreSQL. Preparation and work in the editor take place before the guard.

Office subscribes to `admin.setup.step.changed`. Each event schedules pages of enrolled owners in that organization, then one retryable worker task per owner. The queue carries identifiers only. The worker reads that owner's current setup list, opens the canonical native sheet and prepares the managed cells. At the final write it rechecks both the source rows and the private target. An intervening user edit changes the base revision and causes a fresh read. A personal first-day visit can reconcile the same original after an interrupted delivery. Opening an unenrolled or withdrawn set never starts this worker.

Ordinary Drive saves support the guarded write on SQLite and PostgreSQL. Native SQLite collaboration submits the cell changes through the editor and checks the original revision inside its local adapter commit. A client already in the sheet receives the changes. On PostgreSQL, Office scopes the SDK adapter’s final changeset query to the workspace connection already holding the source, target and audience locks. An unknown commit outcome is retried by checking the current native revision and rows. A storage adapter without a guarded native commit can only return a snapshot. When a signed-in owner's sheet or source ceases to qualify, reads return `"paused"`. The `setupAvailable` navigation hint accompanies a suspended sheet only when that person can still open Admin. Neither status names an ACL entry or reveals the checklist's rows.


### Sample-set contract

The [first-day contract](../../platform/core/src/setup.ts) defines three operations for the same signed-in person and organization over HTTP and the CLI. Reading and removing the personal set also work over MCP and in flows. Creating it reads the authorized administrative setup list. [Decision 0024](../../docs/decisions/0024-services-per-organization.md) makes this operation available to MCP only where the organization opens administration to apps and excludes it from flows. Each operation takes an empty object. The server resolves the person, organization and file ids from the authenticated execution context and the durable association. A program exercises only its caller's existing scopes, file permissions and delegations. Before executing a removal, resolve the actual eligible files as permission targets. No operation grants access to a file, an organization or a setup step.

| Operation | Answer |
| --- | --- |
| `drive.samples.get` | Reads without creating. A new set returns `{state: "new"}`. An active set can include the `guide` document id and `checklist` sheet id still accessible in personal Drive. A withdrawn set returns only its state. |
| `drive.samples.ensure` | Returns the active set after provisioning or recovering it. A withdrawn set stays withdrawn. An incomplete initial creation is retried as work in progress; it cannot be reported as a successfully provisioned pair. |
| `drive.samples.remove` | Returns `{state: "withdrawn"}` when withdrawal finishes, including on a retry. The response carries no file ids. |

The two optional ids distinguish a previously provisioned file that is now individually missing or outside the caller's personal Drive. They are ordinary ids for the existing editors. The contract contains no URL, checklist contents, ACL or other person's identity.

### Delivery and evidence

1. Implement the specified sample-set operations. Reuse Office and Drive for ordinary file operations.
2. Exercise concurrent and interrupted provisioning, one-action withdrawal and ownership isolation through HTTP and MCP on SQLite and PostgreSQL, alongside an unrelated same-named file. Transfer the checklist and separately widen its audience while a refresh is pending; verify that neither sheet receives the new privileged rows.
3. In the installed browser, skip models, open both files, defer and complete a setup step, reopen it and verify the rows in the same sheet. Remove the samples and reopen the workspace. The unrelated file remains usable, and no model receives a request.

This design covers the missing samples in SUT-10. The welcome mail and partner arrival (SUT-08) and the first-hour proposal (SUT-09) have their own delivery and acceptance steps.

## Open

- Asking for access (AP3). `drive.access.request` answers `not_found` for an id that names no file and makes a request for one that exists and is hidden from the caller, so a member who holds an id learns that a file exists by asking. Google Drive's "Request access" does the same. AUTH's rule that a refusal for want of any role says nothing of whether the resource exists would ask for the same answer to both, at the price of requests about nothing; this is not settled.
- Asking for access (AP3). The page's "Ask for access" was not compared with Google Drive's "You need access" screen: no measure of it is recorded in `docs/ui/`, and its controls are the page's plain ones inside the "File unavailable" message.

- A draft kept before its file was protected stays in `file_drafts`, unreadable, until the file goes or its person discards it; whether protecting a place should remove the drafts under it at once is not settled.

- A handover (EN1, ENT-014) runs in the call, not as a task: an organization with tens of thousands of files would need it as a task with progress. What other modules keep in a leaver's name is handed over through `HANDOVERS` (`platform/server-core/src/handovers.ts`), which this module provides and `drive.admin.owner.transfer` runs after its own files, answering what they handed in `more`. Sites need nothing of it: a Site's owner is its Drive file's. Flows register with it (`modules/automation/server/handover.ts`)
- The page moving a browser's files (`platform/client-core/src/storage/remote.ts`) does not ask `drive.move.verify` after it finishes; the report is there for programs and administrators. Showing it to the person is the next step
- An organization's storage quota does not exist yet (below): a resumable upload asks the largest upload at its start and before it commits, and will ask a quota at the same two places once there is one (K4)
- A session's lifetime is a constant with its source, Google Drive's week, not yet a setting: a setting's label and description are translated in Admin's catalog, which is another part's, and the store's own sweep of pending objects uses the same week. Tus's own creation (`POST` with `Upload-Length` and `Upload-Metadata`) and its checksum extension per part are not offered; a tus client library needs the start done by `drive.upload.start` (K4)

- Storage quotas; retention of the trash
- Mounted sources after W11: a folder or a whole source mounted as a place of its own (P1), whether download, copy and print follow the source's own answer about export instead of staying off, and showing in the list where a file is kept. The page shows a mounted file as any file the person may only view; a label naming its source needs a measure from Google Drive's own treatment of shortcuts and is not drawn yet.
- A mounted file is opened by the path it had when mounted and refused when another file is there: following a file the source moved is the connector's to offer (`connectors/nextcloud/DESIGN.md`).
- The page size of `drive.file.search` is a constant with its source, not yet a setting: a setting's label and description are translated in Admin's catalog, which is another part's
- A catalog too large to read whole needs the order in the database: a stored sort key per collation, or the databases' own ICU collations, which SQLite does not have. Until then a request reads the organization's catalog, as every other Drive capability does
- Readings such as pinyin, and Traditional and Simplified Chinese found by one another, need data that is a dependency; `AliasProvider` is their place
- `drive.admin.file.search` still finds by a part of the name in any case, as its description says, and was left as it is
- EN2: a shared drive's manager approves browsers and protects places through `authorization.approval.*` and `authorization.protection.*` over HTTP and the command line; Admin › Security › Protected files reaches administrators only. The Manage shared drive panel should offer both to its managers.
- EN2: covers of protected files are not drawn on the page and their previews are not listed; a cover drawn before a place was protected may still be in the browser's cache of covers (`platform/client-core/src/covers.tsx`), which this package could not change.

## Settled by the owner

- **The organization's own service accounts are internal members of a shared drive** (2026-11-25, K6). K6 had let the guest setting govern a service account, since its token has a guest's standing and Google Drive puts a service account outside the organization. The owner chose instead what agent-first asks ([requirements-agent-friendly.md](../../docs/requirements-agent-friendly.md)): a service account belongs to its organization where a guest does not, so a shared drive that keeps guests out still takes it as a member, and turning guests off does not take it out of reach. Service accounts of another organization stay outsiders. Built in `server/team-drives.ts` and `server/access.ts` (Team Drive roles, above).

## Drive file approvals (BP55 Step 1)

- **Version-bound approvals on any Drive file** (`server/approvals.ts`, migration `600`): every file edit through Drive content saves, byte uploads, resumable uploads, Office tool mutations (`collaboration.submit` via `documents.onExternalEdit`), or delayed collaboration mirrors (`documents.mirror` deduplicated on `collab:<rev>`) records a monotonic `drive_file_versions` snapshot (`version_number`, `content_revision`, `content_hash`, `size`).
- **Reset on edit**: any edit while an approval request is `pending` atomically resets all prior step decisions back to `pending`, binds the request to the new version, records an immutable `reset_on_edit` row in `drive_file_approval_history`, withdraws stale AP3 confirmation requests, issues fresh AP3 requests for the active step(s), and emits `drive.approval.reset` in the transaction.
- **Locking and audited unlock**: `lockOnRequest` locks immediately (`lock_reason = "pending_approval"`). Completing all required steps stamps `"Approved by <names> on <date>, version <N>"` permanently onto the bound version, auto-locks the file (`lock_reason = "approved"`), and emits `drive.approval.completed` and `drive.file.locked`. Locked files reject Office collaboration submits, content saves, byte uploads, renames, moves, and trash with `409 conflict`. Unlocking (`drive.file.unlock`) requires edit permission, records an audit log entry with optional reason, emits `drive.file.unlocked`, and lets subsequent edits create version `N + 1` without disturbing the permanent approval record on version `N`.
- **Approver resolution & policies**: supports `user`, `group` (any-one or `requireAll`), `manager` (via `Memberships.managerOf`), `department_head` (via `Memberships.departmentHeadsOf`), extensible `role` (via `DRIVE_APPROVALS_PORT.registerRoleResolver`), and `external` email. Governed per organization, department, and group by `drive.approvals.requestAllowed` (default `true`) and `drive.approvals.allowExternalApprovers` (default `false`).
- **Cross-module integration**: registers an AP3 decision handler on `REQUESTS` so approvers can decide via `/#/requests/<id>` (phone/link workflow), and exposes `DRIVE_APPROVALS_PORT` in `platform/server-core` so the Wave 2 approvals hub can list and decide file approvals without cross-importing `modules/drive`.
