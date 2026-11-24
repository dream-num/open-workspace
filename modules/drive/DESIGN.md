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

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `files`, `file_content`: exist
- `team_drives` and `team_drive_members` (W15). Both are keyed by organization and the existing project id. The project catalog entry keeps its name, kind, path and dates. The migration appoints its recorded owner as the first manager. This is the creator unless an administrator transferred the project before the migration. Policy and locks are versioned together. A removed Drive member keeps a row without a role so a direct or inherited file grant cannot silently restore their access.
- `file_versions` (file, revision, snapshot ref, by, at): W8
- Bytes in `BlobStorage`

## How it works

- A file's id survives renaming and moving. A save names the revision it started from and is refused if the file has moved on.
- Creating a file gives its creator the manager role on it; in a team Drive that is a grant and not ownership.
- Trash marks first; cleaning happens later and never removes a version something still refers to.

## Finding and ordering (G5)

`drive.file.search` (`server/search.ts`) answers one page of the caller's files, for programs; the page holds the whole catalog and orders and finds in it by the same functions of `platform/intl`.

- **Permission first.** The capability works on `access.visible`, the caller's own view of the catalog, as `drive.file.list` does. Matching, ordering, counting and paging happen on that view, so a file the caller may not see shifts no page and lends nothing to an answer (GLB-048). A page asked for after a grant was taken away holds what the caller may see then.
- **The order is stated.** Names are sorted by the collation of one language with digits by value: the `collation` asked for, a BCP 47 tag that may name rules (`de-DE-u-co-phonebk`), or else the caller's interface language from the execution context. The answer names the locale applied, the rules and the release of the collation data. `modifiedAt` is the other order. A file's id breaks ties, compared by code unit: no language's rules order, fold or find an id (GLB-047, GLB-012).
- **Cursors.** `nextCursor` is bound to the sort field, the direction, the collation's id, the question, its language and the folder. With any of them changed it is refused, `precondition_failed` with `detail.reason` `cursor_expired`, and the caller starts again; this is what happens to a cursor held across a change of the caller's language when no collation was named. The page size is not part of the order.
- **The order is the server's, not a database's.** The catalog is read whole and ordered in the process with `Intl.Collator`, so SQLite and PostgreSQL answer the same pages and no migration was needed. The release of the data is the runtime's ICU; two servers of one deployment on different releases would refuse each other's cursors rather than page wrongly.
- **Search.** Each name is searched in its own language, told from its script and the caller's language (`language` overrides the latter), by the derived index of `platform/intl/src/search.ts`. The name comes back as written. A hit says what it was found by: `name`, or `alias` with the other spelling, which today is the name a file was imported under (`importName`) and whatever an `AliasProvider` gives; none ships.
- **Numbers.** A page holds 100 files unless the caller names a `limit`, of at most 1000: the Google Drive API's `pageSize` for `files.list`. A question is at most 200 graphemes.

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

An organization administrator manages Drive metadata and can appoint a manager to a Drive without one. The administrative capability alone grants no file access. Drive shows these organization-owned places under Shared drives. The catalog uses the underlying `project` kind, and the routes keep their existing paths ([decision 0048](../../docs/decisions/0048-shared-drive-naming.md)).

## Interface

Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Storage quotas; retention of the trash
- The page size of `drive.file.search` is a constant with its source, not yet a setting: a setting's label and description are translated in Admin's catalog, which is another part's
- A catalog too large to read whole needs the order in the database: a stored sort key per collation, or the databases' own ICU collations, which SQLite does not have. Until then a request reads the organization's catalog, as every other Drive capability does
- Readings such as pinyin, and Traditional and Simplified Chinese found by one another, need data that is a dependency; `AliasProvider` is their place
- `drive.admin.file.search` still finds by a part of the name in any case, as its description says, and was left as it is
