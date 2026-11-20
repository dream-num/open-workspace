# Database layer: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/database`: `sqlite/` and `postgres/`, each with `database.ts` (open, migrate, transaction) and one file per module; `testing/` runs a repository's contract tests against both; `tools/move.ts` copies an installation.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface Database {
  readonly kind: "sqlite" | "postgres";
  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// What a module declares, in its own package. Both databases answer it.
interface FilesRepository {
  list(workspace: string, owner: string): Promise<WorkspaceFile[]>;
  put(file: WorkspaceFile): Promise<void>;
  atomically<T>(work: (repository: FilesRepository) => Promise<T>): Promise<T>;
}

interface Migration { id: number; name: string; sqlite: string; postgres: string }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `schema_migrations` (module, id, name, applied at), per database

## How it works

- `WORKSPACE_DATABASE` chooses the kind at start, and `WORKSPACE_DATABASE_URL` names the PostgreSQL. The same choice selects the Univer Server SDK's adapters.
- A module's migrations are one numbered list with the statement for each database side by side, so a step cannot exist in one and be forgotten in the other.
- The contract tests of a repository run twice, once per database, from one file.
- SQLite has one connection, and its work takes turns (`platform/database/src/sqlite/database.ts`). A call is one turn. A transaction keeps its turn from `BEGIN` to `COMMIT`, whatever it waits for in between, and its work uses the repository `atomically` hands it. A repository of the same database used from outside that transaction would wait for it forever, so it is refused with an error instead, and so is the transaction's own repository once the transaction has ended. PostgreSQL gives a transaction a connection of its own from the pool, and the rule for callers is the same.

## Open

- The lowest PostgreSQL version, from what the SDK's adapter needs
- Whether the SDK's own tables can be copied by the moving command
- How one transaction spans the repositories of two modules, a grant and a file for example. `Database.transaction` in the sketch above is for that and is not built; today `atomically` covers one repository
