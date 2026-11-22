# 0048 Bytes behind one store, written once under keys a row names

Date: 2026-11-22. Status: proposed. Built by N1; follows [0017](0017-several-machines.md) and [design/cluster.md](../design/cluster.md).

## Context

Drive wrote the bytes of uploads into `.data/blobs/<id>` itself, and the Univer Server SDK wrote the files it converts into `.data/files`. A cluster needs both in an S3-compatible object store that every machine reaches (decision 0017), and NAS-01 asks for the data directory and an object store as two choices of one interface. DRV-09 asks for explicit states: an upload that is checked before it counts, a database reference committed with the change, and cleanup that never removes bytes something still refers to. Resumable uploads (K4) need a store that can be written in parts and picked up again from another request.

## Decision

1. **One port, `BlobStorage`, in the server core** (`platform/server-core/src/storage.ts`), with an area per module. Drive and Office both need it, and a module may not depend on another, so it is not Drive's contract as the first sketch had it. Its implementations are the connector `connectors/storage`: the data directory, one folder per area, and an object store, one prefix per area. The server entry chooses one by `WORKSPACE_STORAGE` and binds it, as it binds the database layer.
2. **Objects have three states.** Pending: a file of `.pending` or a multipart upload, read by nobody. Committed: verified against the size the request announced and, when given, a SHA-256, then renamed under its key or completed; a key never names half an object. Referenced: named by a row, in the transaction of the change.
3. **A key is written once.** New bytes of a file go under `<file id>.<random>`, never over the bytes a row names. A failed or repeated try therefore cannot damage what is referenced. What a change stops naming is removed after its transaction commits; an hourly sweep removes, after a day, what a process left behind when it ended at the wrong moment, and only what no row names. Content stored before this names no key, and its bytes stay under the file's id.
4. **Writes say how much they kept.** A store keeps a write that is not the last in multiples of its granularity: one byte for a directory, a part of 8 MiB for an object store, the size S3 needs at least 5 MiB of and that Amazon's and Google's clients send. Bytes after the last whole part of a write that breaks off are not kept, and the writer sends again from the offset the store gives. This is what resumable uploads are built on.
5. **The AWS SDK's S3 client** (`@aws-sdk/client-s3`, Apache-2.0) talks to the object store. The Univer Server SDK's own S3 stores take that client as a peer, so the workspace hands them its own: `collaboration-file-blob-s3` for the files it converts (`univer/files`), and on PostgreSQL `collaboration-database-postgres-s3` for the blocks of sheets (`univer/blocks`). Request checksums are sent only where S3 requires them, as most compatible stores ask.
6. **The SDK's two PostgreSQL document adapters refuse each other's schema.** A database made before the deployment had an object store keeps its sheet blocks in PostgreSQL, and the server says so at start; one whose blocks are objects does not start without its store.

## Alternatives

- **Drive's contract for the interface.** Office could not use it without depending on another module.
- **Overwriting a file's bytes in place.** Simpler keys, but a retry that fails half way would damage the bytes a row names, and the object store has no rename to make the replacement atomic.
- **Hashing every upload in the browser.** `crypto.subtle` digests a whole buffer at once, which a large file does not fit; the server counts the SHA-256 as the bytes arrive instead, and reads them through only for an upload picked up again in another process.
- **A small S3 client of the project's own.** It would save the SDK's 37 packages, but the Univer SDK's S3 stores need `@aws-sdk/client-s3` anyway.
- **Moving sheet blocks out of an existing PostgreSQL database.** The SDK has no tool for it; the database keeps them, which is correct and only larger.

## Consequences

- `file_contents` gains `blob_key`, `size` and `sha256` (migration 20). EN1's SHA-256 of every original starts from the hashes recorded here.
- `pnpm storage:move` copies a data directory's bytes into the object store before a deployment changes `WORKSPACE_STORAGE`; the SDK's converted files are not moved, as they are made again.
- The object store needs no versioning and an `AbortIncompleteMultipartUpload` rule is still advised for uploads a crash leaves; the sweep aborts those older than a week.
- Readiness does not depend on the object store: when it does not answer, uploads, downloads and conversions fail with `unavailable` and editing goes on ([design/cluster.md](../design/cluster.md#14-when-something-fails)).
