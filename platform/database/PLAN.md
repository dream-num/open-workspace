# Database layer: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## D1.1: Asynchronous repositories

1. Change `FilesRepository`, the accounts repository and the `Documents` port to return promises; `atomically` hands its work a repository bound to the transaction
2. Follow through the files module, the identity module, the office module and the tools
3. No behavior changes: SQLite only, still

Proves: The 21 end-to-end tests, and `platform/database/src/sqlite/database.test.ts` for the turns and the transactions (`pnpm test:unit`).

Can run beside: W1.

## D1.2: PostgreSQL

Needs: D1.1.

1. Add the `pg` driver from the public registry; `postgres/database.ts` with the pool, migrations and transactions
2. `postgres/files.ts` and `postgres/accounts.ts`
3. Select the SDK's `collaboration-database-postgres` and `collaboration-file-database-postgres` adapters by the same setting

Proves: The contract tests, new, on both.

Can run beside: W2.

## D1.3: Held together

Needs: D1.2.

1. A PostgreSQL service in CI; the contract tests on both in every run
2. The end-to-end suite once on PostgreSQL
3. The installation guide: when to choose which, the settings, backup

Proves: CI green on both.

## D1.4: Moving

Needs: D1.2.

1. `tools/move.ts`: copy table by table into an empty PostgreSQL, compare counts

Proves: A test that moves a seeded SQLite and reads it back.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
