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

1. Add the `pg` driver from the public registry; `postgres/database.ts` with the pool, migrations and transactions. Done; the steps moved to `schema/` with both statements
2. `postgres/files.ts` and `postgres/accounts.ts`. Done, with a contract for accounts beside the one for files
3. Select the SDK's `collaboration-database-postgres` and `collaboration-file-database-postgres` adapters by the same setting. Done: the exchange module requires `COLLABORATION_STORAGE` and the server entry binds the chosen database's adapters

Proves: The contract tests, new, on both: `postgres/postgres.test.ts`, `sqlite/*.test.ts`, with `testing/transactions.ts` for both.

Can run beside: W2.

## D1.3: Held together

Needs: D1.2.

1. A PostgreSQL service in CI; the contract tests on both in every run. Done in `.github/workflows/ci.yml`, with PostgreSQL 15
2. The end-to-end suite once on PostgreSQL. Done: the workflow runs it a second time with `WORKSPACE_DATABASE=postgres`; it passed here on 18
3. The installation guide: when to choose which, the settings, backup. Done: [docs/guides/installation.md](../../docs/guides/installation.md)

Proves: CI green on both, once the workflow runs on the shared repository.

## D1.4: Moving

Needs: D1.2.

1. `tools/move.ts`: copy table by table into an empty PostgreSQL, compare counts. Done, as `pnpm db:move`

The move and the cluster preflight both inspect the local Office store first. The real SDK file, history, comment and worktree fixtures in [the move suite](src/tools/move.test.ts) each prevent conversion with SDK 1.6.0. With a transfer-capable SDK each record is read back through PostgreSQL after conversion. A fresh SDK schema can move with either build. See [the native transfer boundary](DESIGN.md#native-office-data-during-database-conversion).

Proves: A test that moves a seeded SQLite and reads it back: `tools/move.test.ts`.

## N6: The database for a cluster

Needs: N2. Design: [docs/design/cluster.md](../../docs/design/cluster.md), sections 11 and 12; [decision 0017](../../docs/decisions/0017-several-machines.md).

1. A lock per store in place of the one lock: each repository names its store; statements of a store inside another's transaction take its lock shared; the queues, the outbox, the audit log and the idempotency keys take none there; the outbox locks each event, so the events' listeners learn of a commit; the stores a transaction reads in a scope locked when it begins; a cursor over the outbox that never steps past an event still being published. Done
2. One release of difference: the one lock of before, taken shared. Done
3. A bounded pool with nothing kept between transactions; waiting through a failover, refusals that say to try again. Done, with `WORKSPACE_DATABASE_POOL` and `WORKSPACE_DATABASE_FAILOVER_WAIT`
4. Read replicas for the reads a repository names `late`, with `WORKSPACE_DATABASE_REPLICA_URL`. Done
5. Migrations in two releases: `removes` on a step, run once no other machine reads what it removes, and a test that refuses an unmarked one. Done
6. PostgreSQL with a standby, managed or Patroni, in the installation guide. Done
7. Finer locks where CAT-27 asks: a store names the part each statement touches (`partOf`), its transactions take the store's lock shared and each part's exclusively; Chat's parts are its organizations. Done
8. Every lock when a transaction begins ([decision 0068](../../docs/decisions/0068-chat-locks-per-organization-taken-at-start.md)): a transaction names its parts, Chat's its organization, and takes their locks in its first statement in one order; a statement that reaches a part not named is refused; a call's transaction names the organization whose Chat it reads (`readParts`). Done

Proves: CL-05 (the database's share: transactions of two releases on one store never overlap; a step that removes waits for the machines that read it) and CL-07 (standalone and scoped writes time out even with a frozen wall clock, writes wait and resume; nothing of a transaction cut off is kept; a lease held before a failover is refused once another machine took it) in `src/postgres/cluster-database.test.ts`, and the transaction rules and every repository's contract on PostgreSQL in `src/postgres/postgres.test.ts`. Finer locks in `src/postgres/cluster-database.test.ts`: two organizations' Chat transactions do not wait for each other while one organization's take turns and lose no update; a statement that names no part waits for every part and every part for it; another store's transaction that read a part holds up that part's writers and no other's; two Chat transactions that reach two organizations in opposite orders take turns and do not deadlock; a statement that reaches an organization its transaction did not name is refused and nothing of it is kept; a call's transaction holds the organization's Chat from when it begins.

Leaves to: N7 (an upgrade one machine at a time, and joining with one release of difference), the load test of CAT-27 on its reference deployment, and locks finer than an organization if it asks for them ([DESIGN](DESIGN.md#open)).

## AP8.2 Chat platform installations

- [x] The SQLite and PostgreSQL drivers run the same chat platform repository contract for duplicate claims, rollback, organization-scoped expiry and removal.

## AP8.4 Chat grants, schedules and runs

| Id | Stream | Use |
| --- | --- | --- |
| 242 | A | Installation client, requested items and any link-to-grant references absent from AP1. AP1 retains the parent grants, items, durations and revocations. |
| 243 | C | Installation schedules and their service accounts. |
| 244 | B | Reserved only. Ask the lead before allocating a run table. Use existing tasks and delivery storage meanwhile. |

A and C add their migrations and table copy order in `src/schema/chat-platform-grants.ts` and `src/schema/chat-platform-schedules.ts`, respectively. Both lists feed the migration runner and the database mover. If B needs 244, agree its tables and copy order in that review.

## AP9 An installation's credentials by id

- [x] Migration 257 replaces `signing_ref` and `token_ref` of `chat_platform_installations` by one `credentials` column on both databases: a JSON object by the ids the platform's connector declares, `{"ref": …}` for a secret and `{"value": …}` otherwise. Nothing is carried over from the two columns. The [repository contract](../../modules/identity/server/chat-platform-testing.ts) reads the object back through every way an installation is read, and the mover copies it like any other column.

## AP1: Grants bound to acts and resources

- [x] Implement the identity grant-item repository and its shared SQL contract cases (AGP-020 to AGP-023).

## OD1: File parts

Needs: nothing of this part; the repository's interface is Drive's.

1. Migration 826, `file_parts`, the same statement on SQLite and PostgreSQL but for the integer type; rows go with their file and with their organization by foreign key, so the table needs no entry in the cascade allowlist. Done
2. The files repositories' `parts`, `part`, `putPart` (`ON CONFLICT DO NOTHING`: a name is written once), `partTotals` and `partSizes`; `referencedBlobs` reads `file_parts` too. Done
3. The schema snapshots rewritten; `file_parts` among `workspaceTables`, after the tables it refers to. Done

Proves: the files repository's contract on both databases; a moved installation reads the same parts in PostgreSQL (`src/tools/move.test.ts`); the stored-data checks of `pnpm check`.

## OD2, step 1: What a file's content declares of its parts (dropped)

Dropped by the owner on 2026-12-11 ([on #1287](https://github.com/dream-num/open-workspace/issues/1287#issuecomment-7602535788)). Migration 831 had reached main and stays, since stored schema only moves forward: `file_part_declarations`, `file_part_uses` and `file_parts.unused_since` hold nothing, and the repositories' code over them is gone.

## OD2, step 4: Parts a person freed

Needs: migration 826; the repository's interface is Drive's.

1. Migration 842, the same statements on SQLite and PostgreSQL but for the integer type: `file_parts.offered_at`, empty until a part's bytes are handed in again, and `file_parts_freed`, one row per part someone freed. Forward only; no existing row changes. It goes with its file and its organization by foreign key. Done
2. The files repositories' `offerPart`, `freeParts` (takes a part only while its row is the one that was judged), `settleFreedParts`, `freedPart`, `freedParts` and `unsettledFrees`; bytes of parts taken but not settled stay among the referenced ones. Done
3. The schema snapshots; the table among `workspaceTables`, after `file_parts`. Done

Proves: the files repository's contract on both databases; a moved installation reads the same freed parts in PostgreSQL (`src/tools/move.test.ts`); the stored-data checks of `pnpm check`.

## OD3: Upload folders and where files were sent

Needs: OD1.

1. Migration 840: `file_upload_folders` by organization, person, app and place, with Chat's folders copied in as the app `chat`; `file_sent_places` by file, app, place and sender, going with its file. Done
2. The files repository's `uploadFolder`, `claimUploadFolder`, `recordSent` and `sentPlaces` on both databases; Chat's repository drops its own two. Done

Proves: the contract in `modules/drive/server/testing.ts` on both databases, `src/file-sending.test.ts` (Chat's folders found after the migration), `src/tools/move.test.ts`.. `chat_upload_folders` may be removed by a later release with a data-preserving step.

## RT1 Writer admission

Measure the timeline and page feature probe separately with 100,000 top-level messages. Check that a reply committed on a second pool changes only the matching page and that the main timeline marker never counts as a reply.

Exercise a room burst with repeated authors, out-of-order timestamps, a conflicting notification, a waiting successor and two independent pools. Count primary queries for a joint organization and room proof. Repeat after a suspension or removal on the other pool.

Mix point and snapshot reads for overlapping and disjoint configuration scopes. Revoke a credential between groups and verify that the next group cannot join an earlier statement. Check priority, saturation and heartbeat fencing on the final task lease.

Exercise overlapping primary reads across collectors, a full page, a second pool and a failing query. Check that a revoked reader cannot attach to a statement already in flight. Measure driver calls per submitted post together with scheduled latency and admission in the [company profiles](../../tests/perf/chat-live.md#company-profiles-and-host-placement).

Exercise migration 852 on a populated PostgreSQL fixture. Warm the role cache, change roles through another pool and verify reordered subsets and duplicates. Check suspension rollback, same-time grant replacement, resource moves and notification-only updates. Compare the [company workload](../../tests/perf/chat-live.md) with identical offers and connection budgets. Track the additional cost of updating shared slots on large membership imports.

Verify bounded primary batches for overlapping pages, including the same id in different workspaces and types. Test a joined revocation and its rollback, a large list and disjoint configuration scopes. Compare calls per request in the [enterprise workload](../../tests/perf/enterprise-load.md) on one and two APIs.

Hold the only writer slot, add two distinct rooms on separate turns, release it and verify one ordinary commit. Hold the stream lock on another API and check retry keys, contiguous positions and the transaction id of the waiting group. Verify uniform and partial live audiences and simultaneous configuration keys across scopes in the [cluster suite](src/postgres/cluster-database.test.ts).

Compare grouped activity against the portable queries at different clocks and history floors. Verify per-reader stars, an expired page boundary, redaction and membership removal through an independent PostgreSQL pool.

Compare simultaneous role requests for different conversations, workspaces and disjoint audiences. Run the [native client tests](src/testing/native-client.test.ts) with a small libuv worker pool. Hold one advisory lock, observe five waiters and release the holder. Require every waiter to finish. Catch a failed statement and verify the server reports rollback on commit. Exercise a duplicate key in the native batch and verify no partial insert. Compare [the company workload](../../tests/perf/chat-live.md) with and without the native transport.

Compare the ordinary transaction, Node projection and native projection on separate test pools. For the Node projection preload `platform/database/src/testing/native-client.mts` with `WORKSPACE_TEST_PG_PROJECTION=1` and no native path. The test native pool always enables projected posts. Opt into projected read marks separately with `WORKSPACE_TEST_PG_READS=1`. Vary `WORKSPACE_TEST_PG_LANES` over 0 (no extra gate), 1, 2 and 4. Keep ordinary resource locks in every arm. Check a failed outbox insert from another connection and compare stored messages, counters, notifications and read positions after retry.

Exercise read groups with conflicting consent, a stale device and a failing outbox. Verify that preferences remain private and that rollback leaves both cursors unchanged.

Hold a group before commit, check visibility from another connection and verify contiguous positions after rollback and retry. Check duplicate provider keys within a group and across commits. Record effective group sizes as APIs scale out.

Exercise a room with interleaved senders and out-of-order timestamps. Check the transaction ids, sender cursors, old and new notification read times, duplicate suppression and conditional outbox count. Compare overlapping role proofs with a subsequent read after revocation from a second pool.

Check simultaneous room and message reads against the common repository contract. Isolate resource ids across types and workspaces, then revoke access and repeat. Exercise duplicate, out-of-order and deleted sessions in the same activity batch. Probe tasks before commit, at the run time and on both sides of lease expiry.

For scoped writes, combine transaction start and the ordered lock list in one PostgreSQL round trip. Check standby handling, rollback, reader isolation and disjoint writers. Group simultaneous primary credential reads through the current poll cycle and discard the batch before SQL starts. Keep transactions and replicas isolated.

Hold a read mark open across pools. Verify that a different member advances, a second device waits and neither posts nor membership changes pass the mark. Exercise stale marks against late notifications. Check empty and populated timeline pages and keep user-specific stars and follows isolated.

Run the shared Chat repository cases for a new post, sender read mark, cleared and expired history, and restricted unread selection on both databases and in memory. Exercise the same write with concurrent receivers using the [mixed probe](../../tests/perf/chat-builtin.mts).

Exercise restricted writers in two pools. Verify same-room exclusion, cross-room progress, mixed-version exclusion, rollback and publication order. Hold a combined plain post open while a separate counter increment waits in another pool. Check that a failed post leaves no message, cursor change or position gap, then retry the same id on the peer. Check confirmation across committed and rolled-back outbox events. Verify that the transaction result and the independent event row check agree even when COMMIT answers ROLLBACK. Compare unread totals and mention counts on deep history before and after migration 851.

Hold one partition open, queue eight more writers on it and prove another organization progresses with three connections. Roll back the holder and drain the queue. Run the common retry, sequence and reader-role contracts on both engines.

## Queue isolation (W14)

Use two PostgreSQL pools to hold a scheduler in one queue, advance another, block a second scheduler of the first queue and block a whole-store change. Reject a lease for the wrong queue. Recheck quota rollback, lease expiry and stale owners in `src/postgres/cluster-database.test.ts`.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## AP2.1 Single-use grant receipts

Migration 245 stores the operation and task of a consumed item. Migration 246 records the acts spent. Both repositories bind an operation to its root task once. Withdrawing the item or its parent grant also ends the task's right to reuse the receipt.

- [x] Recheck spent acts under their root task across worker and database connections.
- [x] Run grant item scenarios in the native test process with shared fixture cleanup on SQLite and PostgreSQL.

## Chat thread navigation (CA11)

- [x] Verify room visibility, latest-reply paging, personal read and follow filters and resolution with the shared Chat repository tests.
