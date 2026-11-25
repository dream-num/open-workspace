# Database layer

The two supported databases and everything that is SQL: connections, the migration runner, each module's repository implementations, and the tests that hold the two together.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | D1, N6 (the database for a cluster), EN3 (a consistent copy of SQLite while the server runs), in the [roadmap](../../docs/roadmap.md) |
| Requirements | NFR-01, DRV-03; decisions 0001 and 0004 |
| Read first | [Decision 0004](../../docs/decisions/0004-postgresql.md), [Architecture, section 17](../../docs/architecture.md#17-data-tenancy-and-operations) |
| Depends on | `platform/core` |
| Today | Both databases. `schema/` holds each module's numbered steps with the SQLite and the PostgreSQL statement side by side; `sqlite/` and `postgres/` answer the repositories of files with each person's marks, accounts, organizations, flows, access (grants and settings, migration 10, W5) and the models module's connections, models, uses and usage (migration 14, A1) with each organization's AI features, the features the deployment has had and the organizations whose features were kept on when they were introduced (migration 178, A6), and the platform's own stores of tasks, events, the audit log, idempotency keys and outside subscriptions with their deliveries (migration 15, X1), which join whatever transaction they are called in (`repositoryOf(…, { joins: true })`, [decision 0021](../../docs/decisions/0021-tasks-events-and-audit.md)); they give the Univer Server SDK its adapters for the same database; `open.ts` opens the one `WORKSPACE_DATABASE` chose, and pings it for the server's readiness. Both pass the contracts of each repository's module (`modules/*/server/testing.ts`, `platform/server-core/src/**/testing.ts`) and the same rules for transactions (`testing/transactions.ts`). The tests start a PostgreSQL of their own from `embedded-postgres`, or use the one `WORKSPACE_TEST_DATABASE_URL` names, as CI does with PostgreSQL 15. `pnpm db:move` moves an installation from SQLite to PostgreSQL (`tools/move.ts`); `pnpm postgres` starts one for development.. K3 adds the notification contracts and module integration ([decision 0052](../../docs/decisions/0052-notifications-rendered-per-reader.md)). K6 adds service accounts, their credentials, the count of failed attempts and the ids of signed assertions (migration 170, `schema/apps.ts`), and every grant of one subject for the access repository. K4 adds Drive's resumable uploads, `file_uploads` (migration 180, `schema/files.ts`). K7 adds accounts of the workspace's own: the address each signs in with, password hashes, passkeys, the second step, backup codes and links, and the hash of an invitation's link (migration 175, `schema/accounts.ts`); `pnpm db:move` copies the new tables. K8 adds sign-in apps of organizations and the keys ID tokens are signed with, each private half a reference to the sealed secrets, and the nonce and sign-in time an authorization code carries (migration 183, `schema/apps.ts`); a session answers when it started. L1 adds the calendar's calendars, its events kept as series and whom each invites (migration 173, `schema/calendar.ts`). L2 adds the to-dos' lists, the to-dos and whom each involves (migration 181, `schema/todos.ts`), with both databases held to the module's contract in `src/todos.test.ts`. EN3 adds the restores (migration 194, `schema/operations.ts`, `operations_restores`), what a restore invalidates and pauses at once, and `operations.ts`: a backup while the server runs (SQLite with `VACUUM INTO`, PostgreSQL with `pg_dump`, then the data directory or the object store's areas) and a restore into an empty place with `pg_restore`, which applies the journal's later revocations again and records itself held; `src/operations.test.ts` on both databases. N2 adds the cluster's row with its sealed authority, its machines and its join tokens (migration 202, `schema/cluster.ts`), with the database's time for heartbeats, and gives back the tasks a removed machine held (`releaseHeld`). N5 adds where each process of a machine answers people's requests for `api` and `collab`, ready or draining, with a heartbeat of its own (migration 214, `cluster_endpoints`); `db:move` does not copy it, since the processes write theirs again when they start. EN1 adds the file a record of the audit is about as a column of its own, with indexes by file and by time, and the audit's filters by period, kind and file on both databases (migration 185, `schema/work.ts`). N6 makes PostgreSQL the database of a cluster ([cluster design](../../docs/design/cluster.md#12-the-database-for-a-company)): each store's transactions take that store's lock in place of the one lock of every transaction, statements of a store inside another's take its lock shared, the stores a transaction reads in a scope are locked shared when it begins (`reads`), the outbox locks each event until its transaction ends, so the events' listeners still learn of a commit, and a cursor over the outbox stops before any event still being published; every transaction also takes the one lock of before shared, so a machine of the release before never overlaps one of this release (CL-05); the pool is bounded and keeps nothing on a connection between transactions; while the primary fails over a call waits for a primary that may write, and one under way is refused as `unavailable`, `retryable`, having kept nothing (CL-07); the reads a repository names as `late` go to a replica; a step that removes what an earlier release reads says so (`removes`) and runs only once no other machine runs such a release. `src/postgres/cluster-database.test.ts` shows each on one PostgreSQL; a standby was not run. N7: the roster's `setNodeRelease`, which a machine that starts writes its release with, so that the step that removes runs once the cluster's machines really run the release after (the cluster's repository contract, on both databases); and `pool()`, the PostgreSQL pool's connections for metrics. |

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
| D1.2 | `postgres/` implementations for files and accounts; the Univer Server SDK's PostgreSQL adapters | done |
| D1.3 | Contract tests on both databases; a PostgreSQL service in CI; the end-to-end suite once on PostgreSQL | done. The workflow has not run on the shared repository yet; the suite passed on PostgreSQL 18 here, and the database tests on 15 |
| D1.4 | The moving command; the installation guide | done: `pnpm db:move`, [docs/guides/installation.md](../../docs/guides/installation.md) |
| EN3 | A consistent copy while the server runs (SQLite `VACUUM INTO`, PostgreSQL `pg_dump`), the restore with its journal applied again, the restores' store (migration 194); a restore invalidates every browser's approval for protected files and every credential bound to a browser's key (`schema/operations.ts`, no migration) | done: `src/operations.test.ts` on SQLite and PostgreSQL |
| N6 | The database for a cluster: a lock per store in place of the one lock, with one release of difference; a bounded pool with nothing kept between transactions; waiting through a failover; read replicas for the reads named `late`; steps that remove in a second release; PostgreSQL with a standby in the [installation guide](../../docs/guides/installation.md#postgresql-with-a-standby) | in progress on `wp/n6-cluster-database`: `src/postgres/cluster-database.test.ts` and every repository's contract on PostgreSQL |
| N7 | The release each machine runs written as it starts (`setNodeRelease`); the pool's connections for metrics (`pool()`) | in progress on `wp/n7-operations` |
| EN1 | The audit asked by file and by period: `audit_log.resource_id`, filled from the records already there, with indexes by file and by time (migration 185); a person's draft of a file kept on a conflict, `file_drafts` (migration 219) | done: the audit's contract on both databases (`platform/server-core/src/work.testing.ts`); the drafts' in the files repository's contract (`modules/drive/server/testing.ts`) on SQLite and PostgreSQL |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Authorization may open a transaction read scope for the repository methods listed in the [database design](DESIGN.md#how-it-works). Use transaction-bound repositories for writes.
- All SQL lives here. A module declares an interface and holds no SQL
- A module's files here, `schema/<module>.ts`, `sqlite/<module>.ts` and `postgres/<module>.ts`, are changed by whoever works on that module, with its line in `open.ts`; the runners, the harness and the moving command by whoever works on this part
- A migration that has shipped is never edited
- Only what both databases have: text ids, integer milliseconds (`BIGINT` in PostgreSQL, read back as numbers), JSON as text
- A repository on PostgreSQL names its store (`lock`), one name per module's data; a store whose statements each hold on their own joins with `joined: "none"`, and reads that may be late are named in `late`
- From step 211 on, a step that removes or renames what an earlier release reads says so with `removes`, in the release after the one that stopped reading it
- A table the moving command should copy is listed in `workspaceTables` (`schema/index.ts`), in an order that keeps its references
