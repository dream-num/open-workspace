# 0068 Chat's transactions take turns by organization, and every lock is taken when a transaction begins

Date: 2026-11-25. Status: accepted, by the owner's decision of that day on N6 ([#56](https://github.com/dream-num/open-workspace/issues/56)), answers 1a, 2b and 3b. Supersedes the last consequence of [decision 0067](0067-postgresql-locks-per-store.md), that finer locks than a store are not taken; the rest of 0067 stands.

## Context

Decision 0067 gave each store of PostgreSQL one turn: a transaction takes its own store's lock exclusively and the locks of the stores it reads shared, all when it begins and in the order of their names, so no two transactions wait for each other in a cycle through these locks. It kept finer locks for the second phase.

N6 then gave Chat locks by organization, since every rule Chat keeps holds within one organization and CAT-27's load figure (decision 0064) needs two organizations' messages kept at once. A Chat transaction did not say which organization it worked in, so it took an organization's lock when a statement first reached it. That broke 0067 in three places:

1. 0067 says finer locks are not taken.
2. Locks were no longer all taken when a transaction began. Two Chat transactions that reached two organizations in opposite orders could deadlock; PostgreSQL ended one after a second, refused as one to try again.
3. A call's transaction (rtc), which reads Chat's conversations and members to admit people, took the organization's lock when it read, so a change of members asked for after the call's transaction began, and before it read, went first.

## Decision

1. **Chat's transactions take turns by organization.** A store whose every rule holds within one part names the part each statement reaches (`repositoryOf(…, { partOf })`); Chat's parts are its organizations. Two organizations' Chat transactions run at once; one organization's take turns.
2. **Every lock is taken when the transaction begins, in one fixed order.** A transaction of a store with parts names its parts when it begins (`atomically(organization, change)`, or several). It takes, in its first statement: the one lock of before shared, then the stores' locks in the order of their names (its own store's shared), then the parts' locks in the order of their stores' names and their own (its own parts exclusively). Naming none takes the whole store exclusively. Chat's repository asks every transaction for its organization.
3. **A statement that reaches a part its transaction did not name is refused.** It is a mistake of the code, and failing loudly lets the tests and development find a missing name. A server may instead take the part where it is reached (`unnamedParts: "lock"`), as before this record.
4. **Another store's transaction that reads a store's parts names them too.** Its repository says which stores' parts it reads (`readParts`), and those parts' locks are taken shared when it begins: a call's transaction names its organization, and a change of that organization's members waits for it, which answers by the members it began with. Its read of a part it did not name is refused as above.
5. **SQLite is unchanged.** Its writers take turns as before; the names are accepted and change nothing.

## Consequences

- No two transactions wait for each other in a cycle through the locks they take when they begin. Two Chat transactions over two organizations in opposite orders take turns instead of deadlocking.
- A transaction that names an organization holds that organization's Chat from its first statement, so it holds it a little longer than one that reached it late; one that names several holds them all.
- Two kinds of statements still take a part's lock where they reach it, shared, because the transaction they run in cannot know the part: a write of Chat handed to another store's transaction (Chat's claim of its upload folder inside Drive's creation of the folder), and a read another store did not plan (Chat's members, read through the conversations Drive's access checks ask about). Chat's own transactions take no lock of the store that reaches it, so the cycle that this record closes does not form through them; a deadlock that would still form elsewhere is ended by PostgreSQL and refused as one to try again, as before.
- A new store with parts asks its transactions for their parts in its repository interface, and a store that reads it in its transactions lists it in `readParts` and names the parts.
- Locks finer than an organization, per conversation, still wait for CAT-27's load test on its reference deployment, and are kept in the second phase's list.
