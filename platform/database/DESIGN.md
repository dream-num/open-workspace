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
- PostgreSQL gives a transaction a connection of its own from the pool (`postgres/database.ts`), and the rules for callers are the same. Repository transactions use Read Committed and hold one advisory lock from the start to the end of the transaction. Statements after the lock see what the previous transaction committed. A pool with at least two connections leaves one available for standalone calls when repository writers queue for the lock. Closing the pool drains the accepted writers. Changes to grants, organization membership and group membership use repository transactions so authorization can order them alongside moves.
- A module can open an explicit transaction read scope for authorization. The catalog, the current Drive policies and memberships, grants and resource settings, and organization membership and groups admit only named reads through that scope. The scope ends when its callback returns. Ordinary repository writes still use the repository handed to the transaction. The platform's fully joined stores include configuration, tasks, the outbox and the audit log. The shared checks in `testing/transactions.ts` run against both databases.
- The steps of the schema run in one transaction under a lock of their own, so two servers starting on one database at once run them once.
- A deployment's database is chosen once. Moving from SQLite to PostgreSQL is `tools/move.ts`: the workspace's tables, in one transaction, into an empty database, and the rows counted on both sides. Uploaded bytes stay in the data directory, which a server on PostgreSQL keeps using.

## Settled

By [decision 0010](../../docs/decisions/0010-postgresql-in-practice.md):

- **The lowest PostgreSQL is 15.** The SDK's adapters need 13; 13 and 14 are past the PostgreSQL project's support. CI runs the tests and the end-to-end suite on 15, and the tests on a developer's machine start 18.
- **The SDK's tables are not copied by the moving command.** Today they hold the records of Office conversions, which are made again. Collaborative documents (W8) would need the SDK's own export; until then a source that holds any stops the move with that reason.

## Open

- How a transaction can write to the domain repositories of two modules
- Whether the workspace's tables move into a schema of their own in PostgreSQL, as the SDK's are in `collaboration`
