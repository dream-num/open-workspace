# 0081 Bitemporal knowledge: query-time current access for every historical query

Date: 2026-12-07. Status: accepted (BP68, Supplementary Requirement U.4). Extends [0031](0031-knowledge.md).

## Context

Supplementary Requirement U (BP68) adds bitemporal intervals — valid time (`validFrom`/`validTo`) and record time (`recordedAt`/`supersededAt`) — to knowledge facts, relations, and indexed document passage versions, along with historical queries (`asOf`, `knownAt`), `knowledge.fact.history`, and a conflict review queue (`knowledge.conflict.*`).

When a caller asks what was true on a past date (`asOf`) or what the organization believed on a past date (`knownAt`), or inspects every recorded version of a fact (`knowledge.fact.history`), two incompatible access models exist:

1. **Current query-time access (chosen)**: evaluate whether the caller may read each fact's or passage's underlying source resource **right now**, using the live authorization service and source-module batch readers (the same rule [decision 0031](0031-knowledge.md) established for current knowledge).
2. **Historical access as it was at `asOf` or `knownAt` (refused)**: reconstruct or snapshot the access-control list as it stood on the queried date and return facts the caller *used to* be able to read, even after access has been revoked.

## Decision

1. **Access in every bitemporal query is always checked at query time against the caller's current access to the underlying sources.**
   - `knowledge.search`, `knowledge.answer`, `knowledge.entity.{get,search,related}`, `knowledge.facts.list`, `knowledge.fact.history`, and `knowledge.conflict.list` all run every candidate fact, relation, and historical passage through the owning source module's live batch access check before returning data or passing passages to a model.
   - If a person had read access to a folder or file in September and lost access in November, querying `asOf: "2026-09-30"`, `knownAt: "2026-09-30"`, or `knowledge.fact.history` returns **zero** facts or passages backed solely by that folder or file.
   - Historical passage versions follow Drive version retention: when a matching document is currently readable by the caller, historical passages are served for `asOf` only while that version is still retained. If the version covering `asOf` was purged, the workspace explicitly reports that the document version for that date is no longer retained rather than silently substituting the current version.
2. **Historical access ("access as it was at `asOf`") is explicitly refused.**
   - **Revocation must be immediate and complete.** When an employee leaves a team, changes role, or is removed from a confidential folder, allowing them to recover confidential facts by shifting `asOf` to an earlier date would defeat access revocation and turn the knowledge graph into an unrevocable shadow copy of restricted files.
   - **Auditability and compliance.** Security teams, data protection officers, and legal holds require one unambiguous invariant: removing a principal from a resource immediately stops all API, MCP, CLI, and assistant channels from exposing facts derived from that resource, past or present.
   - **No second permission store.** Reconstructing point-in-time ACLs across Drive inheritance, department trees, dynamic groups, sharing links, and Chat membership would require mirroring authorization history inside Knowledge, violating the repository's single-authorization-service rule ([decision 0076](0076-roles-approvals-forms-learning-data.md)) and [decision 0031](0031-knowledge.md).
3. **Erasure wins over bitemporal history (U.6).**
   - While ordinary edits and corrections never overwrite record-time rows, personal erasure (`knowledge.person.erase` and `models.learning.erasure.request`) physically deletes every bitemporal version of facts, relations, exclusions, and orphaned conflicts about or attributed to that person, leaving only a content-free audit record.

## Consequences

- Every bitemporal repository query filters on `(valid_from, valid_to)` and `(recorded_at, superseded_at)` using database indexes, and the service layer filters every returned row through `readableResourceKeys` / `visible` against the live source modules before returning or citing it.
- Conflict review items (`knowledge.conflict.list`) only reveal candidate facts whose backing sources the reviewing owner or knowledge administrator can currently read.
- M.4 sandbox replays (`BITEMPORAL_KNOWLEDGE_PORT.searchAsKnown` with `knownAt: caseTimestamp`) isolate model evaluation from facts recorded after the historical case timestamp while still honoring the caller's live authorization boundaries.
- End-to-end and dual-database acceptance tests explicitly verify that a member removed from a folder receives zero facts for every `asOf`, `knownAt`, and `knowledge.fact.history` call.
