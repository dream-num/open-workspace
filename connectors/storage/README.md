# Blob storage

Where bytes are kept: a directory the application owns, or an S3-compatible store.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | N1 (W11's storage part, brought forward), K4, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DRV-03, DRV-09, NAS-01 |
| Read first | [Architecture, sections 9 and 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `platform/core`, `platform/server-core` (the `BlobStorage` port and its contract) |
| Today | `@open-workspace/connector-storage`: `local.ts`, the data directory, and `s3.ts`, an S3-compatible object store through `@aws-sdk/client-s3`, both passing the contract of `platform/server-core/src/storage.testing.ts`; `index.ts` opens the one `WORKSPACE_STORAGE` names, and `move.ts` (`pnpm storage:move`) copies a data directory's bytes into an object store. Drive keeps its files' bytes there, and the Univer Server SDK its converted files and, on PostgreSQL, the blocks of sheets ([decision 0047](../../docs/decisions/0047-bytes-behind-blob-storage.md)). The object store is tested against the stand-in of `tests/support/s3-server.mjs`; no real store has been run yet. |

## Owns

- `BlobStorage` implementations: local and S3

## Offers to others

- `BlobStorage`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| N1 | The interface with pending, committed and referenced states; local and S3 implementations; the move between them (AT-14) | done |
| N1, a real store | The contract and AT-14 on SeaweedFS and one cloud store, which the stand-in replaces where they cannot be reached | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Keys are made from stable ids, and a key is written once
- Storage knows no organization, folder or user
- What a store lacks is refused with a workspace error, never imitated; a store that does not answer is `unavailable`
- The object store's key pair is a setting of the deployment, never written to a log, an event or an answer
