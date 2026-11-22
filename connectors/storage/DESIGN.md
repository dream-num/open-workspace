# Blob storage: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/connector-storage`: `local.ts` and `s3.ts`, both answering `BlobStorage`, the port of the server core (`platform/server-core/src/storage.ts`) that Drive and Office use; `index.ts` opens the one the settings choose; `move.ts` copies a data directory's bytes into an object store. The decision is [0048](../../docs/decisions/0048-bytes-behind-blob-storage.md).

## Contracts

```ts
interface BlobStorage {                     // one area: a folder of the data directory, a prefix in the bucket
  readonly granularity: number;             // a write that is not the last keeps a multiple of this
  begin(key: string): Promise<PendingBlob>;
  resume(state: PendingState): Promise<PendingBlob>;   // from what was recorded, in another request or process
  read(key: string, range?: { start: number; end?: number }): Promise<Readable>;
  stat(key: string): Promise<StoredBlob | undefined>;
  copy(from: string, to: string): Promise<StoredBlob | undefined>;
  remove(key: string): Promise<void>;       // a missing key is already removed
  list(): AsyncIterable<StoredBlob>;        // committed objects only
  abandon(before: number): Promise<number>; // what pending objects begun before then left
}
interface PendingBlob {
  readonly state: PendingState;             // { key, offset, store }: what to record to go on from
  write(bytes, options?: { final?: boolean }): Promise<PendingState>;
  commit(expect?: { size?: number; sha256?: string }): Promise<{ size: number; sha256: string }>;
  abort(): Promise<void>;
}
```

The contract's tests are `platform/server-core/src/storage.testing.ts`; the data directory, the object store and a store in memory pass them (CON-04).

## How it works

- Keys are made from stable ids, never from a path a person sees, and are plain names: letters, digits, `.`, `_` and `-`.
- **The data directory.** An area is a folder of `WORKSPACE_DATA`; Drive's is `blobs`, where its bytes always were. A pending object is a file of the area's `.pending` folder, appended to chunk by chunk, renamed under its key once verified. Its granularity is one byte.
- **The object store.** An area is a prefix, `<WORKSPACE_S3_PREFIX>/<area>/`. A pending object is a multipart upload of 8 MiB parts, the size Amazon's and Google's clients send and above S3's least of 5 MiB; an object smaller than a part is held until the commit and put whole. A write that is not the last keeps whole parts only, and bytes after the last whole part of a write that breaks off are sent again. A commit checks the size, and the SHA-256 the handle counted from the first byte; one picked up again in another process reads the completed object through and removes it when it does not match. `abandon` aborts the multipart uploads begun before a time.
- **The SDK's stores.** With an object store, the server entry hands the same client to the Univer Server SDK's `collaboration-file-blob-s3` (prefix `univer/files`) and, on PostgreSQL, to `collaboration-database-postgres-s3` (prefix `univer/blocks`), which keeps the blocks of sheets as objects.
- Errors are the workspace's: a key the store does not have is `not_found`, a store that does not answer or refuses the key pair is `unavailable`, with the store's status and code and nothing of the settings.
- The client sends request checksums only where S3 requires them (`requestChecksumCalculation: WHEN_REQUIRED`), as the SDK's README advises for compatible stores, and retries three times.

## Open

- Which S3-compatible stores are tested and named as supported. Proposal: SeaweedFS (Apache-2.0, decision 0019) and Amazon S3 first, then MinIO-compatible clouds. On 2026-11-22 neither could be reached from the machines the tests ran on (GitHub's release downloads were refused), so the contract and AT-14 ran against the stand-in in `tests/support/s3-server.mjs`, which checks the access key and not the signature. `WORKSPACE_TEST_S3_ENDPOINT` points the contract at a real store.
- Direct download links signed by the store, which the SDK's file store offers and the workspace does not use: every download goes through the workspace's routes, which ask who is calling.
