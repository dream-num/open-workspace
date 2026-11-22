# Nextcloud: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/connector-nextcloud`: `drive.ts` (a `DriveProvider` over WebDAV and OCS) and `permissions.ts` (the translation of Nextcloud's permission bits). `host.ts` (an `EditorHost` for "open with") comes with P1.

## Contracts

In `modules/drive/contracts/sources.ts` (W11):

```ts
interface DriveProvider {
  readonly kind: string;                                   // "nextcloud"
  readonly supports: SourceSupports;                       // read, write, conditionalWrite, locks, versions, shares, events, atomicMove
  verify(address: string, login: string, secret: string): Promise<{ user: string; name?: string }>;
  list(account: SourceAccount, path: string): Promise<SourceEntry[]>;
  entry(account: SourceAccount, path: string): Promise<SourceEntry | undefined>;
  open(account: SourceAccount, path: string): Promise<{ entry: SourceEntry; bytes: AsyncIterable<Uint8Array> }>;
}
// SourceEntry: path, name, folder, mediaType, size, modifiedAt, version (the ETag), sourceId (oc:fileid), shared, owner,
// allowed: { read, download, edit, share, manageAccess, delete, rename, createChild }
// SourceAccount: the person's own account, as Nextcloud named it when they connected, with its sealed app password
```

The prototype supports reading only; everything else is stated as unsupported.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `source_connections` (workspace, id, person, kind, address, the account as the source named it, the reference of the sealed app password, created): migration 22, W11

## How it works

- Nextcloud's permission bits are translated inside the adapter and nowhere else. Reading is not exporting, sharing is not managing access, and what is unknown is not granted.
- The workspace's own policy can narrow what the source allows and never widen it.
- **The mapping** (`permissions.ts`). From `oc:permissions` and `nc:share-attributes`: an item listed to the person may be read; its bytes may be taken out (`download`) only with `G`, and for a shared item (`S`) only when its share's `permissions/download` attribute says `true`, so a share from a server that predates attributes, or one with downloading hidden, stays inside Nextcloud; `edit` is `W`, `delete` is `D`, `rename` is `N` and `V` together, `createChild` is `C` or `K` on a folder, `share` is `R`; `manageAccess` is never granted. The workspace then narrows by what the connector supports: the prototype writes nothing and manages no shares, so `edit`, `delete`, `rename`, `createChild` and `share` are off whatever Nextcloud says.
- **Who is asking** (CON-03, NC-04). A person connects their own account with an app password; OCS's `cloud/user` says whose account the login is, and that id is the root of every WebDAV path (`/remote.php/dav/files/<id>`). A request names a connection and a path, never a user; the path cannot climb out with `..`; another person's connection is not found. The app password is sealed with the deployment's secrets and read back only to call Nextcloud.
- **Where** (SSRF). Only the servers `WORKSPACE_SOURCES_NEXTCLOUD_ADDRESSES` names are reached; a connection to a server the deployment no longer names stops working.
- **Bytes** are fetched from Nextcloud for each read and never kept by the workspace; the answer says `no-store`.


## Interface

The entry inside Nextcloud follows Nextcloud's own file actions; inside the workspace a mounted source looks like a Drive.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Which Nextcloud servers the tests run against. Proposal: Nextcloud 28 to 31, the versions whose WebDAV sends `G` and `nc:share-attributes`; an older server's own files are then not downloadable through the workspace, which is safe and needs saying in the guide. On 2026-11-22 the tests ran against the stand-in of `tests/support/nextcloud-server.mjs`, which answers as Nextcloud 28 to 31 document their WebDAV and OCS; a real server must still confirm the translation (the letters and the attributes), the 403 for hidden downloads, and Login Flow v2 for making app passwords.
- Where a person connects a Nextcloud in the page, and how a mounted source looks there. Proposal: an entry in Drive's side column under Shared drives, as Google Drive shows a shared drive, with the source's items read-only in the list and the viewer (P1, NC-02).
- The Nextcloud versions to support; the route for the entry inside Nextcloud. That entry is a Nextcloud app, and Nextcloud's apps are AGPL like Nextcloud: the proposal is an app in a repository of its own under AGPLv3 that reaches the workspace only over HTTP, so that nothing of the workspace depends on it ([decision 0019](../../docs/decisions/0019-licenses.md#open))
