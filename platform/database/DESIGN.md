# Database layer: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/database`: `schema/` with each module's steps for both databases and what both read back; `sqlite/` and `postgres/`, each with `database.ts` (open, migrate, transaction), one file per module and `collaboration.ts` with the Univer Server SDK's adapters; `open.ts`, which opens the one a deployment chose; `testing/`, with a PostgreSQL for tests and the rules for transactions both keep; `tools/move.ts`, which copies an installation.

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
- SQLite has one connection, and its work takes turns (`platform/database/src/sqlite/database.ts`). A call is one turn. A transaction keeps its turn from `BEGIN` to `COMMIT`, whatever it waits for in between, and its work uses the repository `atomically` hands it. A repository of the same database used from outside that transaction would wait for it forever, so it is refused with an error instead, and so is the transaction's own repository once the transaction has ended.
- PostgreSQL gives a transaction a connection of its own from the pool (`postgres/database.ts`), and the rules for callers are the same. Repository transactions use Read Committed. Each repository names its store (`repositoryOf(…, { lock })`: one name per module's data, `drive`, `identity`, `chat`, …), and a transaction takes its store's advisory lock exclusively when it begins and keeps it to its end (N6): the transactions of one store take turns, as SQLite's writers do, and what a transaction read of its store still holds when it writes; transactions of different stores do not wait for each other. A repository that names no store shares one lock, `workspace`, with every other that names none, which is the one lock of before. Statements after the lock see what the previous transaction of the store committed. A store's statements that run inside another store's transaction, the reads of an authorization scope, `joinMethods` and the stores that join, take that store's lock shared, so that its own transactions wait for them and they for its own: a change of grants waits for a move that read them. A store whose transactions read other stores in a transaction read scope names them (`reads`: Drive's the grants, the settings and the groups; Sites', the knowledge's, the calls' and the configuration's theirs), and their locks are taken shared when the transaction begins, in the order of the stores' names with its own: a change of groups asked for after a move began waits for the move, which answers by the permissions held when it began, as with one lock. The queues, the outbox, the audit log and the idempotency keys join with `joined: "none"` and take nothing there, since each of their statements holds on its own; the outbox takes the lock of each event it publishes (`lockResource`) to the end of the transaction, so that the events' listeners, which ask for an event by its id in a transaction of the outbox's own, learn that it committed. Events are numbered when written and committed in any order, so a cursor over the outbox (`following`) must not step past one that may still commit: a publisher says that it is publishing before it draws its number, with a lock of its transaction, shared, keyed by the last number drawn so far, and a reader reads only below the lowest such key in `pg_locks` (the outbox's range of advisory locks, from 2,000,000,000). A pool with at least two connections leaves one available for standalone calls when repository writers queue for a lock. Closing the pool drains the accepted writers. Changes to grants, organization membership and group membership use repository transactions so authorization can order them alongside moves.
- Locks by part of a store (N6, CAT-27). A store whose rules each hold within one part, its organization for Chat, names the part each statement touches (`repositoryOf(…, { partOf })`; Chat's is the first argument or the entry's `workspace`, `postgres/chat.ts`). Its transactions take the store's lock shared when they begin, and a part's lock exclusively (`pg_advisory_xact_lock` keyed by the store's name and the part's, hashed, as `lockResource` keys a resource) before the first statement that reaches the part, to their end: transactions of two organizations' Chat run at once, those of one take turns, and what a transaction read of its part still holds when it writes, since it read nothing of the part before its lock. A statement that names no part (Chat's `workspaces()`) reaches the whole store and takes its lock exclusively, so it waits for every part and every part for it. A statement of such a store inside another store's transaction takes its part's lock shared: a change of that part waits for the transaction that read it, and a change of another part does not. Parts are locked as statements reach them rather than when the transaction begins, since a transaction does not name its organization; a transaction that reaches two parts in the opposite order to another may meet it in a deadlock, which PostgreSQL ends after a second and which is refused as `unavailable`, `retryable`, having kept nothing. Chat's transactions each reach one organization. SQLite is unchanged: its writers take turns as before.
- One release of difference (N6). Every transaction also takes the one lock of before shared, which the release before takes exclusively: while a cluster is upgraded one machine at a time, an older machine's transaction and a newer one's never overlap. The release after the last one that ran with the one lock stops taking it.
- A failover (N6, CL-07). A connection keeps nothing between transactions: no session settings, no session locks, no named statements, so a pooler such as PgBouncer in transaction mode can sit in front. The pool is bounded (`WORKSPACE_DATABASE_POOL`), gives up a connection that does not answer after 10 seconds and replaces each after 30 minutes, so that one to a primary that was replaced does not live on. A transaction that cannot get a connection, or finds that what answers may not write (a standby, `transaction_read_only`), waits and tries again with a new connection until `WORKSPACE_DATABASE_FAILOVER_WAIT` (60 seconds, about what a managed database's failover takes); nothing of its work has run yet. A call of its own waits the same way, and a statement a standby refused or a read whose connection was lost is sent again. A transaction whose connection is lost while it runs is rolled back by the server and refused with `unavailable`, `retryable`; one lost while it commits is refused the same way, saying that whether it was kept is not known, which the capability's idempotency key settles. A deadlock between two stores' transactions, which PostgreSQL ends after a second, is refused as `unavailable`, `retryable` too. Leases name their holder (a task's `lease_owner`), so a machine that comes back after a failover and writes with an old lease is refused.
- Reads that may be late (N6). A repository names the methods that may be answered a little late (`late`): the audit's list and the models' usage today. Outside every transaction they go to the replica `WORKSPACE_DATABASE_REPLICA_URL` names, when there is one; a replica that fails is left for 30 seconds and its reads are the primary's meanwhile. Everything else, and everything inside a transaction, reads the primary, so a person reads their own writes.
- Migrations in two releases (N6, docs/design/cluster.md section 11). A step only adds while the release before still runs; one that removes or renames what an earlier release reads says so (`removes: { since }`, the first release that no longer reads it) and runs on PostgreSQL only once every other active machine of the cluster's roster runs that release or a later one: with one release of difference it runs at once, and a machine further behind makes the start refuse, naming the machines. A test refuses a step from 211 on that drops or renames without saying so.
- A module can open an explicit transaction read scope for authorization. The catalog, the current Drive policies and memberships, grants and resource settings, and organization membership and groups admit only named reads through that scope. The scope ends when its callback returns. Ordinary repository writes still use the repository handed to the transaction. The platform's fully joined stores include configuration, tasks, the outbox and the audit log. The shared checks in `testing/transactions.ts` run against both databases.
- The steps of the schema run in one transaction under a lock of their own, so two servers starting on one database at once run them once.
- A deployment's database is chosen once. Moving from SQLite to PostgreSQL is `tools/move.ts`: the workspace's tables, in one transaction, into an empty database, and the rows counted on both sides. Uploaded bytes stay in the data directory, which a server on PostgreSQL keeps using.

## Settled

By [decision 0010](../../docs/decisions/0010-postgresql-in-practice.md):

- **The lowest PostgreSQL is 15.** The SDK's adapters need 13; 13 and 14 are past the PostgreSQL project's support. CI runs the tests and the end-to-end suite on 15, and the tests on a developer's machine start 18.
- **The SDK's tables are not copied by the moving command.** Today they hold the records of Office conversions, which are made again. Collaborative documents (W8) would need the SDK's own export; until then a source that holds any stops the move with that reason.

## Open

- Locks finer than an organization in Chat, per conversation, if the load test of CAT-27 on its reference deployment asks for them: the order of an organization's messages (`chat_counters`) and the reads by message id or event name no conversation, so Chat's own transactions would have to name their conversation, a change to its module. Other stores keep turns by store: each keeps rules across its rows that would have to be checked one by one before it names parts.
- Whether decision 0067's last consequence, that finer locks than a store are not taken, is superseded by a record of its own now that Chat's are (the lead's to write).
- A replica's lag is not measured: a replica that falls far behind is still asked. A bound on its lag, read from `pg_last_xact_replay_timestamp()`, would send its reads to the primary past it.
- Several machines in one cluster refuse one another's versions at joining until N7 says how release N and N+1 run side by side; the database keeps one release of difference already.

- How a transaction can write to the domain repositories of two modules
- Whether the workspace's tables move into a schema of their own in PostgreSQL, as the SDK's are in `collaboration`
