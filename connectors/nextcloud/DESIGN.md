# Nextcloud: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/connector-nextcloud`: `drive.ts` (a `DriveProvider` over WebDAV and the OCS share API), `host.ts` (an `EditorHost` for "open with").

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface DriveProvider {
  supports: { read: boolean; write: boolean; conditionalWrite: boolean; locks: boolean; versions: boolean; shares: boolean; events: boolean };
  list(folder: SourceRef, as: ExecutionContext): Promise<Page<SourceEntry>>;
  open(file: SourceRef, as: ExecutionContext): Promise<{ bytes: ReadableStream; version: string; allowed: SourceActions }>;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `connections` (workspace, kind, address, credential reference)

## How it works

- Nextcloud's permission bits are translated inside the adapter and nowhere else. Reading is not exporting, sharing is not managing access, and what is unknown is not granted.
- The workspace's own policy can narrow what the source allows and never widen it.

## Interface

The entry inside Nextcloud follows Nextcloud's own file actions; inside the workspace a mounted source looks like a Drive.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- The Nextcloud versions to support; the route for the entry inside Nextcloud. That entry is a Nextcloud app, and Nextcloud's apps are AGPL like Nextcloud: the proposal is an app in a repository of its own under AGPLv3 that reaches the workspace only over HTTP, so that nothing of the workspace depends on it ([decision 0019](../../docs/decisions/0019-licenses.md#open))
