# Blob storage: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/connector-storage`: `local.ts` and `s3.ts`, both answering `BlobStorage` from the Drive contracts.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface BlobStorage {
  begin(key: string): Promise<Upload>;                         // a temporary object
  commit(upload: Upload, expect: { size: number; sha256: string }): Promise<void>;   // verified, then visible
  read(key: string, range?: [number, number]): Promise<ReadableStream>;
  remove(key: string): Promise<void>;                          // only after nothing refers to it
}
```

## How it works

- Keys are made from stable ids, never from a path a person sees.
- The same choice of store is handed to the Univer Server SDK, which publishes an S3 blob store of its own.

## Open

- Which S3-compatible stores are tested and named as supported
