# Database layer: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/database`: `schema/` with each module's steps for both databases and what both read back; `sqlite/` and `postgres/`, each with `database.ts` (open, migrate, transaction), one file per module and `collaboration.ts` with the Univer Server SDK's adapters; `open.ts`, which opens the one a deployment chose; `testing/`, with a PostgreSQL for tests and the rules for transactions both keep; `tools/move.ts`, which copies an installation.

The grant item stores its private consumption receipt. Migration 245 records the operation and binds it once to a task. Migration 246 stores the acts used and lets descendants present the receipt under that root. Revoking the item clears the receipt in the same update.

## Contracts

```ts
// schema/migration.ts: a step, with both databases' statements side by side.
interface Migration { id: number; name: string; sqlite: string; postgres: string }

// open.ts: what the server entry binds.
interface WorkspaceDatabase {
  readonly kind: "sqlite" | "postgres";
  files: FilesRepository;              // modules/drive/server/repository.ts
  accounts: AccountsRepository;        // modules/identity/server/repository.ts
  collaboration(): Promise<CollaborationStorage>;  // modules/office/server/storage.ts: the SDK's adapters
  close(): Promise<void>;
}
```

A module declares its repository in its own package, with `atomically` for what is stored together; `repositoryOf` in each `database.ts` builds one from its statements.

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `schema_migrations` (module, id, name, applied at), per database

## How it works

- `WORKSPACE_DATABASE` chooses the kind at start, and `WORKSPACE_DATABASE_URL` names the PostgreSQL. The same choice selects the Univer Server SDK's adapters: its own file `collaboration.sqlite` beside SQLite's, or its tables in the schema `collaboration` of the same PostgreSQL database, on the workspace's pool. The workspace's tables are in the schema the connection's search path gives, `public` by default.
- PostgreSQL keeps times as `BIGINT`, which the pool reads back as numbers, so both databases hand a module the same values. A list comes back in the order the entries were made, as SQLite's does.
- A module's migrations are one numbered list with the statement for each database side by side, so a step cannot exist in one and be forgotten in the other.
- The contract tests of a repository run twice, once per database, from one file.
- Migration 848 indexes workflow inbox pages on SQLite and reviewer candidates on PostgreSQL. The GIN keys use the first 128 characters of each reviewer id to bound entry size. Dynamic assignments and records that cannot be parsed as JSONB remain candidates. The service always checks the complete current approver id and paginates past unrelated candidates.
- Migration 849 indexes timestamps of pending outbox events for the exact count and oldest age reported by monitoring. Dispatch continues to read in sequence order. Each publication adds an index entry until dispatch, and the scan still grows with the pending count.
- SQLite has one connection, and its work takes turns (`platform/database/src/sqlite/database.ts`). A call is one turn. A transaction keeps its turn from `BEGIN` to `COMMIT`, whatever it waits for in between, and its work uses the repository `atomically` hands it. A repository of the same database used from outside that transaction would wait for it forever, so it is refused with an error instead, and so is the transaction's own repository once the transaction has ended.
- PostgreSQL gives a transaction a connection of its own from the pool (`postgres/database.ts`), and the rules for callers are the same. Repository transactions use Read Committed. Each repository names its store (`repositoryOf(…, { lock })`: one name per module's data, `drive`, `identity`, `chat`, …), and a transaction takes its store's advisory lock exclusively when it begins and keeps it to its end (N6): the transactions of one store take turns, as SQLite's writers do, and what a transaction read of its store still holds when it writes; transactions of different stores do not wait for each other. A repository that names no store shares one lock, `workspace`, with every other that names none, which is the one lock of before. Statements after the lock see what the previous transaction of the store committed. A store's statements that run inside another store's transaction, the reads of an authorization scope, `joinMethods` and the stores that join, take that store's lock shared, so that its own transactions wait for them and they for its own: a change of grants waits for a move that read them. A store whose transactions read other stores in a transaction read scope names them (`reads`: Drive's the grants, the settings and the groups; Sites', the knowledge's, the calls' and the configuration's theirs), and their locks are taken shared when the transaction begins, in the order of the stores' names with its own: a change of groups asked for after a move began waits for the move, which answers by the permissions held when it began, as with one lock. The queues, the outbox, the audit log and the idempotency keys join with `joined: "none"` and take nothing there, since each of their statements holds on its own; the outbox takes the lock of each event it publishes (`lockResource`) to the end of the transaction, so that the events' listeners, which ask for an event by its id in a transaction of the outbox's own, learn that it committed. Events are numbered when written and committed in any order, so a cursor over the outbox (`following`) must not step past one that may still commit: a publisher says that it is publishing before it draws its number, with a lock of its transaction, shared, keyed by the last number drawn so far, and a reader reads only below the lowest such key in `pg_locks` (the outbox's range of advisory locks, from 2,000,000,000). A pool with at least two connections leaves one available for standalone calls when repository writers queue for a lock. Closing the pool drains the accepted writers. Changes to grants, organization membership and group membership use repository transactions so authorization can order them alongside moves.
- Personal contact writes name their workspace and address-book owner as a lock part. Labels, sync state and CardDAV use the same part. Shared external changes and transactions without a named book still take the entire store exclusively.
- A settings snapshot independent of group and department membership uses a single statement over the requested places. Configuration snapshots that need membership on PostgreSQL hold shared locks on configuration and organization from the beginning of a read-only transaction. Readers can run together across API nodes. A settings or membership change still needs its exclusive lock. A snapshot taken inside a change joins its transaction and sees its writes. SQLite keeps its existing transaction ordering.
- Locks by part of a store (N6, CAT-27, [decision 0068](../../docs/decisions/0068-chat-locks-per-organization-taken-at-start.md)). A store whose rules each hold within one part, its organization for Chat, names the part each statement touches (`repositoryOf(…, { partOf })`; Chat's is the first argument or the entry's `workspace`, `postgres/chat.ts`). A transaction of such a store names its parts when it begins (`atomically(organization, change)`, or several; Chat's repository asks every one for its organization) and takes every lock then, in its first statement and in one order: the one lock of before shared, the stores' locks in the order of their names (its own store's shared), then the parts' in the order of their stores' names and their own (its own parts exclusively, `pg_advisory_xact_lock` keyed by the store's name and the part's, hashed, as `lockResource` keys a resource). Transactions of two organizations' Chat run at once, those of one take turns, and what a transaction read of its part still holds when it writes; since every lock is taken at the start in one order, two transactions never wait for each other in a cycle through them, as two that reached two organizations in opposite orders did when parts were locked where reached. A transaction that names no part takes the whole store exclusively, so it waits for every part and every part for it; a statement that names no part (Chat's `workspaces()`) needs such a transaction. A statement that reaches a part, or the whole store, its transaction did not name is refused, so the tests find a missing name (`unnamedParts: "refuse"`, the default; `"lock"` takes it where reached). A store whose transactions read such a store in a scope says so (`readParts`, the calls' `chat`) and names the parts it reads in its transactions, which take those parts' locks shared when they begin: a change of that part waits for the transaction from its start, and a change of another part does not. Two kinds of statements still take a part's lock where they reach it, shared, since the transaction they run in cannot know the part: a write handed to another store's transaction (`joinMethods`, Chat's claim of its upload folder in Drive's creation) and a read by a store that does not list the store in `readParts` (Chat's members, read through the conversations Drive's access checks ask about). Chat's own transactions take no lock of the store that reaches it, so no cycle forms through them; a deadlock elsewhere is refused as `unavailable`, `retryable`, having kept nothing. SQLite is unchanged: its writers take turns as before, and the names change nothing there.
- One release of difference (N6). Every transaction also takes the one lock of before shared, which the release before takes exclusively: while a cluster is upgraded one machine at a time, an older machine's transaction and a newer one's never overlap. The release after the last one that ran with the one lock stops taking it.
- For the private first-day checklist, the native collaboration adapter receives a pool that dispatches the final parameterized changeset query to the same connection holding Drive, source and access locks. Ordinary documents use regular pool connections. If a commit reply is lost, its revision and workspace writes either both persisted or both rolled back.
- A failover (N6, CL-07). A connection keeps nothing between transactions: no session settings, no session locks, no named statements, so a pooler such as PgBouncer in transaction mode can sit in front. The pool is bounded (`WORKSPACE_DATABASE_POOL`), gives up a connection that does not answer after 10 seconds and replaces each after 30 minutes, so that one to a primary that was replaced does not live on. A transaction that cannot get a connection, or finds that what answers may not write (a standby, `transaction_read_only`), waits and tries again with a new connection until `WORKSPACE_DATABASE_FAILOVER_WAIT` (60 seconds, about what a managed database's failover takes); nothing of its work has run yet. A call of its own waits the same way, and a statement a standby refused or a read whose connection was lost is sent again. A transaction whose connection is lost while it runs is rolled back by the server and refused with `unavailable`, `retryable`; one lost while it commits is refused the same way, saying that whether it was kept is not known, which the capability's idempotency key settles. A deadlock between two stores' transactions, which PostgreSQL ends after a second, is refused as `unavailable`, `retryable` too. Leases name their holder (a task's `lease_owner`), so a machine that comes back after a failover and writes with an old lease is refused.
- Reads that may be late (N6). A repository names the methods that may be answered a little late (`late`): the audit's list and the models' usage today. Outside every transaction they go to the replica `WORKSPACE_DATABASE_REPLICA_URL` names, when there is one; a replica that fails is left for 30 seconds and its reads are the primary's meanwhile. Everything else, and everything inside a transaction, reads the primary, so a person reads their own writes.
- Migrations in two releases (N6, docs/design/cluster.md section 11). A step only adds while the release before still runs; one that removes or renames what an earlier release reads says so (`removes: { since }`, the first release that no longer reads it) and runs on PostgreSQL only once every other active machine of the cluster's roster runs that release or a later one: with one release of difference it runs at once, and a machine further behind makes the start refuse, naming the machines. A test refuses a step from 211 on that drops or renames without saying so.
- A module can open an explicit transaction read scope for authorization. The catalog, the current Drive policies and memberships, grants and resource settings, and organization membership and groups admit only named reads through that scope. The scope ends when its callback returns. Ordinary repository writes still use the repository handed to the transaction. The platform's fully joined stores include configuration, tasks, the outbox and the audit log. The shared checks in `testing/transactions.ts` run against both databases.
- The steps of the schema run in one transaction under a lock of their own, so two servers starting on one database at once run them once.
- A deployment's database is chosen once. Moving from SQLite to PostgreSQL is `tools/move.ts`: the workspace's tables, in one transaction, into an empty database, and the rows counted on both sides. Uploaded bytes stay in the data directory, which a server on PostgreSQL keeps using.

### Native Office data during database conversion

The [native transfer integration](src/tools/native-move.ts) discovers the preflight and transfer functions in an installed SDK. They are available in the private SDK integration build. Released 1.6.0 retains the refusal described below. The workspace snapshots the stopped native store into a private directory, supplies its Worktree reader and the catalog transaction, and verifies each attachment in the selected file store. The SDK owns the schema conversion, including verified Sheet block objects on an S3 destination. An error rolls back both sets of records. The original installation remains readable.

The five [SQLite adapters](src/sqlite/collaboration.ts) share `collaboration.sqlite`. They and their [PostgreSQL counterparts](src/postgres/collaboration.ts) are pinned at Univer 1.6.0 and expose application operations on individual records. Converting a populated store requires a consistent inventory across all five and a restore operation that preserves these identities and relationships.

| Store | What the public SDK can read or write | What a cross-engine transfer still needs |
| --- | --- | --- |
| Units, mutations and sheet blocks | `getUnit`, revision-bounded snapshots, ranges of changesets and referenced blocks for a known unit. `createUnit` starts at revision 1. | Enumerate all unit identities including deletion markers, snapshots, blocks and original changeset metadata as one consistent set. |
| History | `listRecords` pages history boundaries for a known unit through a chosen revision. `appendRecord` takes the expected previous boundary. | The complete unit inventory and original revision boundaries, creators and times alongside the same trunk. |
| Comments | `listThreads` requires a unit and thread IDs. Create and edit operate on individual comments. | Enumerate every thread and preserve its original creation/update times and generation used for conditional deletion. Creating the same root on PostgreSQL assigned a different timestamp and generation in a private two-engine test. |
| Worktrees | Look up an individual worktree, its units, seeds, draft changes and merge artifacts. | Enumerate every worktree, including an empty draft, and preserve its ready/merged revisions, removed units and per-unit merge results with the original trunk. |
| Files | Page file metadata by source and open bytes by blob key. The database metadata and the local or S3 object store are separate. | Match every file ID, owner, source, metadata and original bytes against the same backup point. The public file service expires old HTTP transfers under its retention policy; an outstanding upload still belongs to its caller. |

The same-engine migration helpers upgrade the SDK's own schema versions. The Exchange service exports document content. Neither supplies the missing whole-store inventory and restore. A future transfer must verify original revisions, deletion markers, comment generations, worktree state and file hashes after restore. Until the SDK supplies that path, the two conversion commands examine tables for the presence of data in a read-only SQLite snapshot. Only SQLite internals and the SDK schema-version bookkeeping are excluded. The existing same-engine backup restores the complete file with its object data.

## Flow transitions and queue limits (FLW-032, FLW-053, W14)

For each PostgreSQL outbox insert, a materialized query acquires the event and publishing locks before the insert draws its sequence number. The listener confirms pending IDs together. It waits for their event locks first, then reads the committed IDs in a fresh statement. Filtering the original events by those IDs keeps publication order.

The worker applies the queue's priorities and organization shares before writing a page of leases in one update. When it counts running tasks, it locks expired leases through takeover. A renewal that already holds the row counts towards the organization's share if it commits. A later heartbeat or retry cannot overwrite the new owner. Live leases remain free to renew. Each task gets its own lease owner. Completion checks that owner and returns the updated row in the same statement, so only a successful update can trigger the completion hooks.

PostgreSQL orders run creation, execution start and completion by organization using the partition locks of decision 0068. The repository names the workspace of each statement allowed in those transactions. Other changes still take the whole Automation store. The same ordering covers a run's pending request waits and the failure streak of its Flow. SQLite keeps its single writer.

Tasks join the publishing transaction. Publishers from different stores or organizations can therefore race for the same last slot. Each insertion on PostgreSQL takes the queue's admission lock before reserving its key. The next statement counts both the queue and the organization's waiting tasks and ranks the new task on one snapshot. Future work counts towards capacity. Only due work, including expired leases, competes for a position. A refusal rolls back the run, outbox event and task together. Workers can continue taking committed tasks while admission is in progress.

## Writer admission (RT1)

Before acquiring a connection, each process admits up to four writers for a single declared partition. A smaller pool reserves room for a reader and, when possible, an unrelated writer. Each successor rejoins the global queue at its tail on commit or rollback. Multi-part and whole-store transactions still enter the ordinary queue. PostgreSQL takes the same ordered locks in every case. [Decision 0101](../../docs/decisions/0101-chat-live-delivery.md) describes the cursor constraint.

## Settled

By [decision 0010](../../docs/decisions/0010-postgresql-in-practice.md):

- **The lowest PostgreSQL is 15.** The SDK's adapters need 13; 13 and 14 are past the PostgreSQL project's support. CI runs the tests and the end-to-end suite on 15, and the tests on a developer's machine start 18.
- **The SDK transfers its own tables.** The command passes its open PostgreSQL transaction to a transfer-capable SDK. An installed SDK without that capability refuses populated native stores.

## Chat platform installations and links (AP8)

Migration 240 gives each platform and external installation id one address. A delivery's primary key combines the local installation id and the platform delivery id. One conflict-checked insert claims it. The outbox joins that transaction. Removing an installation cascades to its deliveries.

Migration 241 stores the installation's app name, first verified request time, revocation reason and revocation time. It stores one link per organization, platform, speaker team and speaker user. An active link cannot be reassigned. Revocation permits a later confirmation to create a new link. The address table stores a SHA-256 token digest with its organization, speaker and expiry. The existing account recovery links identify a workspace user or email and cannot bind an outside speaker. Preview reads the address. Confirmation takes it conditionally and creates the link inside the same identity transaction. Both tables move with the installation.

## Open

- On Windows with Node 24.14.1 and `libsql` 0.5.29, preparing even one statement keeps the database file locked after `close()`. With WAL enabled, the `-wal` and `-shm` files are held too. The four Univer 1.6.0 SQLite adapters (core, history, comments and files) each also keep their own file locked after `await adapter.dispose()`, even when opened and disposed in isolation. A closed server can therefore leave both `workspace.sqlite` and `collaboration.sqlite` held until the process exits. Tests close the resources they own and defer removal of a locked directory on Windows. Run these eight lines with Node on Windows to reproduce the driver lock. Omitting the `prepare` call makes the unlink succeed.

  ```js
  const Database = require("libsql");
  const { mkdtempSync, unlinkSync } = require("node:fs");
  const { join } = require("node:path");
  const file = join(mkdtempSync(join(require("node:os").tmpdir(), "libsql-")), "db.sqlite");
  const db = new Database(file);
  db.prepare("SELECT 1");
  db.close();
  unlinkSync(file);
  ```

- Locks finer than an organization in Chat, per conversation, if the load test of CAT-27 on its reference deployment asks for them: the order of an organization's messages (`chat_counters`) and the reads by message id or event name no conversation, so Chat's own transactions would have to name their conversation, a change to its module. Other stores keep turns by store: each keeps rules across its rows that would have to be checked one by one before it names parts.
- Drive's reads of Chat keep the exception, settled by the owner on 2026-11-26: Drive's transactions, whose access checks read Chat's members through the conversations they ask about, take Chat's part where they reach it, not when they begin. No cycle can form while Chat's own transactions take no lock of Drive's store, and naming Chat's organization would tie Drive to Chat. A test is to guard this: it fails when a Chat transaction takes a lock of Drive's store, which would oblige Drive to name its organization at the start too.
- What a production server does with a statement that reaches a part its transaction did not name. The default refuses it everywhere, since no setting tells a production server from development; `openPostgres(…, { unnamedParts: "lock" })` takes the part where it is reached instead, and `apps/api/src/server.ts` would pass it once such a setting exists.
- A replica's lag is not measured: a replica that falls far behind is still asked. A bound on its lag, read from `pg_last_xact_replay_timestamp()`, would send its reads to the primary past it.
- Several machines in one cluster refuse one another's versions at joining until N7 says how release N and N+1 run side by side; the database keeps one release of difference already.

- How a transaction can write to the domain repositories of two modules
- Whether the workspace's tables move into a schema of their own in PostgreSQL, as the SDK's are in `collaboration`
