# Installing a workspace server

What a server needs, which database to choose, and how to keep and move its data. Running a copy on one's own machine is in the [README](../../README.md#run-locally); licenses, accounts and modules are set as it says there.

## What a server keeps

| Where | What |
| --- | --- |
| The database | The file catalog and the content of documents, users, their identities and sessions, sign-ins under way; the Univer Server SDK's records of documents and conversions |
| The data directory, `WORKSPACE_DATA` (`.data` by default) | The bytes of uploaded files (`blobs/`), the files the SDK converts and makes (`files/`), and with SQLite the databases themselves |

A server on PostgreSQL still has a data directory, for the bytes. Several servers on one database are not supported yet: they would need the bytes in shared storage (W11) and collaboration across servers.

## Choosing the database

**SQLite**, the default, needs nothing installed: the workspace's data is `workspace.sqlite` in the data directory, and the SDK's is `collaboration.sqlite` beside it. It suits one server on one machine, a NAS or a small team. Writes take turns, so a large organization writing all day is better served by PostgreSQL.

**PostgreSQL** suits a deployment that has PostgreSQL already, wants its database looked after with the tools an operations team knows, or will run more than one server once that is supported. It needs PostgreSQL 15 or later ([platform/database/DESIGN.md](../../platform/database/DESIGN.md#settled)).

The choice is made at installation ([decision 0004](../decisions/0004-postgresql.md)); moving from SQLite to PostgreSQL later is a command, below. There is no way back from PostgreSQL to SQLite.

## Settings

| Variable | Is |
| --- | --- |
| `WORKSPACE_DATA` | The data directory |
| `WORKSPACE_DATABASE` | `sqlite`, the default, or `postgres`. Anything else stops the server at start |
| `WORKSPACE_DATABASE_URL` | With `postgres`: the database's address, `postgres://user:password@host:5432/name`. Options such as `?sslmode=require` go at its end. It holds a password, so it goes in `.env.local` or the deployment's secrets, never in a file that is committed |

## Setting up PostgreSQL

Make a role and an empty database it owns:

```sql
CREATE ROLE workspace LOGIN PASSWORD '…';
CREATE DATABASE workspace OWNER workspace;
```

The server makes its tables when it first starts, and later releases add theirs the same way: each step runs once, and two servers starting at once run it once. The workspace's tables are in the schema the connection's search path gives, `public` by default; the SDK makes a schema `collaboration` of its own in the same database, so the role needs `CREATE` on the database, which the owner has.

Then start the server with:

```
WORKSPACE_DATABASE=postgres
WORKSPACE_DATABASE_URL=postgres://workspace:…@db.example.com:5432/workspace
```

An address nothing answers at, or a password that is refused, stops the server at start with the driver's reason, without repeating the address.

For development, `pnpm postgres` starts a PostgreSQL from the `embedded-postgres` package with its data in `.data/postgres`, and prints the two lines to set.

## Backing up

- **SQLite.** Stop the server and copy the whole data directory. A copy taken while the server writes may not open.
- **PostgreSQL.** Back up the database with the tools for it, such as `pg_dump`, and the data directory with it. The catalog names the bytes in `blobs/`, so the two are restored together.

## Moving from SQLite to PostgreSQL

1. Upgrade first: start the server of the release you are moving with on the SQLite data once, and stop it.
2. Make an empty PostgreSQL database, as above.
3. Run, with the server stopped:

   ```
   WORKSPACE_DATA=.data WORKSPACE_DATABASE_URL=postgres://… pnpm db:move
   ```

   It copies the workspace's tables in one transaction and counts the rows on both sides. It reads the SQLite database and changes nothing in it. A database that already holds workspace data is refused.
4. Start the server with `WORKSPACE_DATABASE=postgres`, the same `WORKSPACE_DATABASE_URL` and the same `WORKSPACE_DATA`, which keeps the uploaded bytes.

The SDK's records are not moved: they are the records of Office conversions, which are made again the next time a file is converted. Documents edited together in real time, once collaboration is built (W8), will need the SDK's own export; until then the command refuses a data directory that holds any, and says so.
