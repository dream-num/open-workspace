# 0010 PostgreSQL in practice: the floor, the turns, the tests

Date: 2026-11-20. Status: accepted; item 2 superseded by [decision 0067](0067-postgresql-locks-per-store.md), which has transactions take turns by store. Builds [decision 0004](0004-postgresql.md) (package D1) and settles the two questions it left open in [platform/database/DESIGN.md](../../platform/database/DESIGN.md).

## Context

Decision 0004 made PostgreSQL the second supported database, beside SQLite, with one set of contract tests run against both. Building it raised four choices that had alternatives: the oldest PostgreSQL to support; how PostgreSQL's transactions keep the promise SQLite's turns keep, that what a transaction read still holds when it writes; which PostgreSQL the tests run against; and what the command that moves an installation copies.

## Decision

1. **PostgreSQL 15 or later.** The Univer Server SDK's adapters need 13; 13 and 14 are past the PostgreSQL project's support. CI runs on 15, the floor, and the tests on a developer's machine on 18, the newest.
2. **PostgreSQL's transactions take turns, as SQLite's writers do.** `atomically` begins a transaction on a connection of its own and takes one advisory lock, which it keeps to its end. A save that names its revision, a move that checks the catalog's rules, and a first sign-in that takes over the local person's files each read and then write; under PostgreSQL's default isolation two of them could both pass their check. A call outside every transaction does not wait. The alternatives were serializable isolation, which makes every caller retry, and locks per person or per file, which every module would have to name; a finer lock can come when a module needs the throughput, and the shared rules in `platform/database/src/testing/transactions.ts` say what it has to keep.
3. **The tests start PostgreSQL themselves, from the `embedded-postgres` package**, which brings the server's binaries for Linux, macOS and Windows through the public registry: `pnpm test:unit` needs nothing installed. `WORKSPACE_TEST_DATABASE_URL` points them at a server instead, as CI does with its service. The alternatives were Docker, which not every machine has, and PGlite, PostgreSQL compiled to WebAssembly, which serves one connection and so cannot show what a pool does.
4. **The moving command copies the workspace's tables, not the SDK's.** The SDK's records are today those of Office conversions, which are made again. Collaborative documents (W8) will need the SDK's own export; until then a data directory that holds any stops the move with that reason.

## Consequences

- `embedded-postgres` is a development dependency, and its install script is allowed in `pnpm-workspace.yaml`; its version carries "beta" in its name, as every release of it does.
- Transactions that would not conflict still wait for each other. That is SQLite's behavior too, and it is measured before it is changed.
- The schema's steps are written twice, side by side in `platform/database/src/schema/<module>.ts`, and a step that has shipped is never edited in either.
