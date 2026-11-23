# The content index

Each producer supplies a resource reference, the places containing it, a revision, and passages with source-local keys and anchors. Drive reads immutable input inside a file transaction. Office projects text after the transaction ends. The producer alone decides which current revision each reader may see. A resource, an index entry and a cursor confer no permission.

W7 delivers file events to a subscriber which schedules W14 tasks with the workspace's internal actor. Installing the module over an existing organization also schedules a paged backfill. A monotonically increasing reservation lets the store discard a late result from an earlier read. Replacing a resource removes its obsolete passages and search entries together.

The query segments words with the supplied language, fetches ranked candidates from one organization and checks their current readable revisions in batches. It returns a continuation only after finding another visible result. The signed continuation belongs to the caller, organization and query.

[Decision 0031](../../docs/decisions/0031-knowledge.md) specifies the two database adapters, vector ranking and the future graph.
