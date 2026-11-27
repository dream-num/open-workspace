# Blob storage

Where bytes are kept: a directory the application owns, or an S3-compatible store.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | N1, W11, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DRV-03, DRV-09, NAS-01 |
| Read first | [Architecture, sections 9 and 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `platform/core`, `platform/server-core` |
| Today | Drive streams bytes through the selected directory or S3 store. The API passes the S3 connection to the Univer Server SDK. Its runbook, `skills/admin-storage` (where bytes are kept, `storage:move`, `db:move`), is added to the server's skills by the server entry (X9). |
## Owns

- `BlobStorage` implementations: local and S3

## Offers to others

- `BlobStorage`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| N1 | Verified and write-once blobs, Drive and Office integration, migration and shared-store qualification (AT-14) | done, on a directory and on SeaweedFS. The run on a cloud store is left to [the second phase](../../docs/roadmap.md#the-second-phase) ([decision 0065](../../docs/decisions/0065-the-second-phase-has-one-list.md)) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Keys are made from stable ids
- Storage knows no organization, folder or user
