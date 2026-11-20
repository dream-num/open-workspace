# Database layer

The two supported databases and everything that is SQL: connections, the migration runner, each module's repository implementations, and the tests that hold the two together.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | D1, in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-01, DRV-03; decisions 0001 and 0004 |
| Read first | [Decision 0004](../../docs/decisions/0004-postgresql.md), [Architecture, section 17](../../docs/architecture.md#17-data-tenancy-and-operations) |
| Depends on | `platform/core` |
| Today | `platform/database/src/sqlite/`: the database, and the repositories of files and accounts. They answer with promises, and the one connection serves its work in turns. The files repository passes the contract of `modules/drive/server/testing.ts`, which a memory store passes too. PostgreSQL is not built yet. |

## Owns

- Opening SQLite or PostgreSQL as the deployment chose
- Numbered migrations per module and per database
- The contract test harness that runs one set of tests against both
- The command that moves an installation from SQLite to PostgreSQL

## Offers to others

- A database handle and a transaction scope; each module's repository interface is answered here

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| D1.1 | Repository interfaces become asynchronous; modules, the `Documents` port and the tools follow | done |
| D1.2 | `postgres/` implementations for files and accounts; the Univer Server SDK's PostgreSQL adapters | planned |
| D1.3 | Contract tests on both databases; a PostgreSQL service in CI; the end-to-end suite once on PostgreSQL | planned |
| D1.4 | The moving command; the installation guide | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- All SQL lives here. A module declares an interface and holds no SQL
- A module's files here, `sqlite/<module>.ts` and `postgres/<module>.ts`, are changed by whoever works on that module; the runner and the harness by whoever works on this part
- A migration that has shipped is never edited
- Only what both databases have: text ids, integer milliseconds, JSON as text
