# 0047 Authorization reads in file transactions

Date: 2026-11-22. Status: accepted.

## Context

A file can move between locations with different owners and access rules. Drive owns the file transaction. Authorization evaluates the caller's role using grants, organization membership and the file's position in the catalog. DRV-04, AUTH-03 and AUTH-06 apply to moves across these boundaries.

## Decision

For a move, including a restore that changes the parent, evaluate the required permissions with the authorization service inside the transaction that writes the new placement. Grant changes and organization membership changes that affect this evaluation follow the same write ordering. A change committed before the move obtains its lock participates in the decision. A later change can take effect after the move completes.

A transaction may explicitly admit the repository reads its authorization decision requires. Each adapter restricts this access by method, binds it to the active transaction and ends it when the callback completes. Each module continues to own its writes. A denied move leaves the placement, ownership and outbox as they were. When a deployment loads Organization without Authorization, Drive uses the same transaction for its membership read. Any installed adapter used for these checks must support transaction-scoped reads.

## Consequences

SQLite and PostgreSQL must implement and test the same ordering. A new source of effective access used by this check must define how its reads join and its writes participate. This approach reuses the authorization evaluator. A Drive-specific SQL query would duplicate the rules across modules. An optimistic revision would require each source of permissions to maintain a shared version.

The database design describes the scope of the implementation. [Database design](../../platform/database/DESIGN.md)
