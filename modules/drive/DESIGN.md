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
- `drives` (workspace, kind personal or team, owner member)
- `file_versions` (file, revision, snapshot ref, by, at): W8
- Bytes in `BlobStorage`

## How it works

- A file's id survives renaming and moving. A save names the revision it started from and is refused if the file has moved on.
- Creating a file gives its creator the manager role on it; in a team Drive that is a grant and not ownership.
- Trash marks first; cleaning happens later and never removes a version something still refers to.

## Interface

Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Storage quotas; retention of the trash
