# Blob storage

Where bytes are kept: a directory the application owns, or an S3-compatible store.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | N1, W11, in the [roadmap](../../docs/roadmap.md) |
| Requirements | DRV-03, DRV-09, NAS-01 |
| Read first | [Architecture, sections 9 and 14](../../docs/architecture.md#14-providers-and-connectors) |
| Depends on | `platform/core` |
| Today | The files module writes to `.data/blobs` itself. |

## Owns

- `BlobStorage` implementations: local and S3

## Offers to others

- `BlobStorage`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W11 | The interface with temporary, verified and committed states; local and S3 implementations (AT-14) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Keys are made from stable ids
- Storage knows no organization, folder or user
