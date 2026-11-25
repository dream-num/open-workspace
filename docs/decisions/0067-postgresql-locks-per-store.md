# 0067 PostgreSQL's transactions take turns by store, and the outbox's readers wait behind what is still being published

Date: 2026-11-25. Status: accepted, by the owner's request of that day that the lead write it. Supersedes the second item of [decision 0010](0010-postgresql-in-practice.md) and the second item of [decision 0037](0037-live-channel.md); the rest of both stands. Its last consequence, that finer locks than a store are not taken, is superseded by [decision 0068](0068-chat-locks-per-organization-taken-at-start.md): Chat's transactions take turns by organization, with those locks taken when a transaction begins.

## Context

Decision 0010 gave every PostgreSQL transaction the same advisory lock, kept to its end, so that PostgreSQL kept SQLite's promise: what a transaction read is still so when it writes. Decision 0037 then confirmed the live channel's events after commit by relying on that turn: the outbox's own transaction began only once the publisher's had ended.

One lock for the whole database serializes every write of every organization and module. A cluster (decision 0017) runs several machines on one PostgreSQL, so that lock became the limit of every machine together, and a rolling upgrade (CL-05) runs two releases side by side. N6 replaced it. Its first version took a store's lock only when a statement reached the store, which let a change to group membership commit inside a move that had already read the groups (W15's test failed one run in three), and let a reader of the outbox pass an event whose transaction had not committed yet, so a live reader could miss or reorder events.

## Decision

1. **A transaction takes turns with those of the stores it touches, not with every transaction.** Each PostgreSQL repository names its store (`lock`) and the stores its transactions read inside them (`reads`). `atomically` takes, when it begins and in the order of their names, its own store's lock exclusive and the locks of the stores it reads shared, and keeps them to its end. Two transactions of different stores that read nothing of each other run at once; a change to what another transaction read waits for it. A store that names nothing shares one lock, as before.
2. **Two releases never overlap.** Every transaction also takes the former single lock shared; a machine of the release before takes it exclusive, as it always did. Neither release's transactions see the other's half done.
3. **A reader of the outbox never passes an event that may still commit.** A publisher takes a shared advisory lock keyed by the sequence's value before it draws its event's number, and keeps it to its end. A reader that goes on from a cursor reads only below the lowest such key `pg_locks` shows. The live channel (decision 0037) is confirmed by this rule instead of by the turn of decision 0010; events in memory and in SQLite still follow the turn, which their transactions keep.
4. **SQLite is unchanged.** Its writers take turns as before.

## Consequences

- A new PostgreSQL repository names its store's lock, and every store its transactions read; a missing `reads` is the kind of mistake W15's test found, so the database's contract tests run each module's transactions against a concurrent change of what they read.
- Locks are taken at a transaction's start, in name order, so two transactions cannot wait for each other in a cycle through these locks.
- A publisher that stays open holds every outbox cursor back until it ends: a long transaction that publishes delays the live channel and the outside deliveries by as long.
- Finer locks than a store, per organization or per resource, are not taken; Chat's load figure (CAT-27, decision 0064) waits for them, and they are kept in the second phase's list.
