# 0004 PostgreSQL is a supported database, chosen at installation

Date: 2026-11-20. Status: accepted. Adds to [0001](0001-stack.md) and replaces item 5 of [0003](0003-requirements-baseline.md).

## Context

[0001](0001-stack.md) put everything in SQLite and kept "the path to PostgreSQL open": repository interfaces per module, SQL only in the database layer, a setting that names the database. [0003](0003-requirements-baseline.md) confirmed "SQLite first" against the requirements, which recommend PostgreSQL for the first phase and, in their section on authorization, for the authorization relations.

An open path is not an offer. A company that installs the workspace for several hundred people, on several server instances, with its own backup and monitoring for databases, has to be able to choose PostgreSQL on the day it installs, and to rely on it being tested. The owner of the project decided that it can.

## Decision

1. **Two supported databases.** SQLite is the default and needs nothing installed. PostgreSQL is chosen at installation with `WORKSPACE_DATABASE=postgres` and `WORKSPACE_DATABASE_URL`. Both are tested with every change and both are described in the installation guide. Any other value stops the server at start, as today.
2. **The choice belongs to the deployment.** It is read once at start, changing it means a restart, and Admin does not offer it. The connection string is a secret.
3. **One choice moves everything.** The workspace's own tables and the Univer Server SDK's collaboration and file tables go to the same database. The SDK publishes the adapters for it, `@univerjs-pro/collaboration-database-postgres` and `@univerjs-pro/collaboration-file-database-postgres`, at the version in use (1.5.2), next to the SQLite adapters the server uses now.
4. **Repositories become asynchronous.** Today's interfaces are synchronous because the SQLite driver is. Every repository method returns a promise, and `atomically` hands its work a repository bound to one transaction. Modules, the `Documents` port and the tools change with them. Nothing else about the layering changes.
5. **Still no ORM, and no query builder for now.** Each database has its own implementation of each repository, `server/db/sqlite/<module>.ts` and `server/db/postgres/<module>.ts`, with the same numbered migration steps written in each dialect. What keeps the two the same is one set of contract tests per repository, run against both.
6. **What is stored stays portable**, as 0001 set out: text ids, integer milliseconds, JSON as text, nothing that leans on one database's typing. PostgreSQL-only features (row-level security, `LISTEN`, full-text search) may be used as an addition where SQLite has a stated alternative, never as the only way.
7. **Moving an installation.** A command copies the workspace's tables from SQLite to an empty PostgreSQL database and checks the counts. Uploaded bytes are not in the database and do not move.

## When to choose which

| | SQLite | PostgreSQL |
| --- | --- | --- |
| Installs with | Nothing: one file under the data directory | A PostgreSQL the company runs. The lowest version supported is set in D1, from what the SDK's adapter needs |
| Fits | One machine, a team, a NAS | Several server instances, many people writing at once, a company's own database operations |
| Server instances | One | Several |
| Backup | Copy the data directory while the server is stopped, or the database's own online backup | The company's PostgreSQL backup, plus the file store |

## Consequences

- The work is a package of its own, D1 in the [roadmap](../roadmap.md), and comes before workspaces and members (W4): the tables for organizations, grants, settings, configuration and events are then written for both databases from their first day, instead of being ported later.
- Every repository is written twice. With two modules that is small; it is the price of seeing every query. If it becomes the larger part of the work, a query builder is reconsidered in a new record.
- CI needs a PostgreSQL service for the contract tests, and one end-to-end run on PostgreSQL besides the default run on SQLite.
- Not verified yet, and part of D1: that the SDK's PostgreSQL adapters behave like its SQLite ones in the conversion and collaboration paths the server uses, and whether the SDK's own tables can be copied from SQLite by the moving command or need the SDK's tooling.
