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
- Bytes in `BlobStorage`: `file_contents` names their key, size and SHA-256 (migration 20, N1, [decision 0048](../../docs/decisions/0048-bytes-behind-blob-storage.md))
- `file_uploads` (file, person, size, offset, announced SHA-256, the store's pending state, expiry): uploads under way, migration 21, K4
- `source_connections` (person, kind, address, account, sealed secret): connections to outside sources, migration 22, W11

## How it works

- A file's id survives renaming and moving. A save names the revision it started from and is refused if the file has moved on.
- Creating a file gives its creator the manager role on it; in a team Drive that is a grant and not ownership.
- Trash marks first; cleaning happens later and never removes a version something still refers to.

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

An organization administrator manages Drive metadata and can appoint a manager to a Drive without one. The administrative capability alone grants no file access. The interface continues to show Projects.

## Interface

Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Resumable uploads (K4)

As Google's resumable protocol: `POST …/uploads` with the size (and a SHA-256 if the uploader has one) begins a session of a week; each part is a `PUT` with `Content-Range`, answered with the session and the offset the store kept; a part that does not start there is refused with 409 and the offset; `GET` says where to go on from, `DELETE` gives the upload up. Parts are 8 MiB by default (`files.uploadChunkMegabytes`, as Google Cloud Storage recommends) and a whole number of the store's own parts. The bytes are a pending object of the store; the last part commits them, verified, and they become the content in the transaction that ends the session. Each part checks again that the caller may edit the file. The page sends parts with `XMLHttpRequest` for their progress, and after a failure pauses 1, 2, 4 … 32 seconds, asks the offset, and goes on.

## Open

- Storage quotas; retention of the trash
- Several uploads at once. Google Drive sends a few files side by side; the page sends one after another for now, which keeps the order of a folder upload and the server's load simple.
