# The content index

Search is optional. A product owns its source, enumerates existing IDs in bounded pages and checks candidates against current originals. The index can lag a successful write or Live notification. A committed change enters the outbox, a delivery task runs the registered subscriber, and an idempotent resource task updates the index. Resource, ACL and backfill handoffs opt into waiting for queue space. Monitor all three stages, including undispatched events. A full index queue must not turn a transient capacity refusal into a permanently failed delivery. A retry reads the current source again and every result still needs a current access and revision check (KAT-01).

Each producer supplies a resource reference, the places containing it, a revision, and passages with source-local keys and anchors. Drive reads immutable input inside a file transaction. Office projects text after the transaction ends. The producer alone decides which current revision each reader may see. A resource, an index entry and a cursor confer no permission.

W7 delivers source events to a subscriber which schedules W14 tasks with the workspace's internal actor. Installing the module over an existing organization also schedules a paged backfill. A monotonically increasing reservation lets the store discard a late result from an earlier read. Replacing a resource removes its obsolete passages and search entries together.

Local calendars, task lists, personal address books, published sites and ready transcripts use the same index (SRC-002a). Contact identities include the address book owner. The original readers still open earlier citations and answer occurrence-specific calendar queries. Mail and Google coexistence calendars stay live. Ordinary queries use the index for local passages so the live reader cannot add a second copy of the same result.

A live search can share identical organization settings within one provider response. Each group of final checks reads the settings again. Separate connections and places stay separate. Product readers still check each original for the caller, and opening a citation starts a fresh read.

The query segments words with the supplied language, fetches ranked candidates from one organization and checks their current readable revisions in batches. It returns a continuation only after finding another visible result. The signed continuation belongs to the caller, organization and query.

Indexing and semantic queries call the organization's `knowledge.embedding` use through Models. The private-connections setting defaults to enabled and applies to every fallback and retry. The queue checks the connection and current source revision again before releasing text. The index stores each vector with the actual connection and model that answered. Search compares only vectors from the same connection, model and dimension, and keeps lexical results available when no permitted model answers. A change to the model, its connection or the organization's privacy setting schedules a paged backfill.

An optional OpenSearch backend ranks keyword candidates. The worker keeps a publication checkpoint by organization and connection, exports keyed term digests and revisioned passage IDs, and removes obsolete entries. A query accepts a candidate only after hydrating the exact current revision and confirming its words and source permissions. Indexing rules, model ranking, graph and place restrictions continue to run in the workspace. The database serves the first page whenever the replica is behind or unreachable. Cursors preserve the backend that created them. [Service configuration and protocol](../../services/opensearch/README.md)

[Decision 0031](../../docs/decisions/0031-knowledge.md) specifies the two database adapters, vector ranking and the graph.

# The graph and the ontology

## The ontology

The core's types and relations are in [`platform/core/src/ontology.ts`](../../platform/core/src/ontology.ts), each with its meaning and the schema.org term it corresponds to where there is one (KNO-010). A module adds to it in its manifest, in the field `knowledge`: types and relations of its own, under names that start with its id, and facts. A fact declaration names one of the module's events, the resource the fact is taken from (its source) by a field of the event's data, an optional condition on one field, and relations whose two ends are whoever caused the event, a principal by the id in a field, or a resource by the id in a field. `manifestProblems` in `platform/server-core` refuses a declaration the ontology's rules break, so the server does not start with one and `pnpm check`, which starts the server to read its catalog, fails. A module uses the core's types and relations and its own, never another module's.

`ontology.ts` here reads the loaded manifests once. `knowledge.ontology.describe` answers the core's types and relations and those of the modules that are on for the caller's organization, with the resource types that are entities of each type and the events that state each relation.

## From an event to a fact

The subscriber that follows the sources' events also reads each event against the declarations. What an event states is handed to the indexing task of the fact's source, in the task's input. The task reads the source as it is now and publishes its passages and the facts under one reservation: a fact is stored only together with a current index of its source. So a fact is never kept for a source that is gone, trashed or switched off, with no check of its own. When a later reservation wins, the task is tried again, because the later one does not carry these facts. A fact whose source no module offers to the content index is not kept, since nobody could say who may read it; the server logs which.

A fact stays while its source is indexed, through edits. It leaves when the source leaves the index, by removal or by the organization's switches, in the same transaction as the passages. A relation is kept while one source states it and an entity while one relation names it.

## Storage

Three tables on both databases (migration 167): `knowledge_entities`, `knowledge_relations` and `knowledge_provenance`, which holds for each relation the resources it was taken from, the module that declared the fact and its origin. The origin is `module` for every fact so far. An entity is a resource or a principal as a type; its id is a hash of that, so two sources that name the same thing meet in one entity. The SQL is in `platform/database/src/knowledge-graph.ts`, shared by both databases.

## Indexed search and publication

The default `hybrid` search can use the organization's embedding model. Explicit `keyword` searches skip the query embedding. Both databases apply the module, resource type, place, entity, field, person and half-open modification-time interval before a page limit. Formula text requires the formula field. Resolving an existing passage ID for a filtered question applies the same predicates.

On PostgreSQL, migration 322 groups identical normalized word sequences within each workspace. Each group holds its native text search vector and a lower bound on its smallest passage ID. The query scores matching groups with PostgreSQL's existing `ts_rank_cd` expression. It uses an index ordered by passage ID to select members and stops only when the remaining groups cannot improve the page. Publishing, replacing or withdrawing passages updates the groups in the same transaction. Unique word sequences each have their own group. Deployment measurements include the size of the additional indexes.

Each publication maintains a bounded vocabulary with occurrence counts for the resource. Sparse changes subtract the old words of the changed keys and add their replacements. PostgreSQL indexes the vocabulary with its native text search dictionary. A vocabulary over 128 KiB or a publication from an older worker is included conservatively. SQLite finds candidate resource identities through FTS5. After a whole lexical page is denied, the service batches the identities through the source's current access and revision check, restricts subsequent ranking to its allowed candidates and checks each returned passage again. A shared answer retains its own explicit sharing boundary. The bounded warm ranking cache stores passage IDs and scores under the workspace publication version.

Drive can publish a source checkpoint for a canonical Office revision. A provider that proves the full list of changed keys supplies replacements and deletions. A transaction checks the previous checkpoint and the indexing reservation before replacing those keys, updating the resource revision and retaining all other text and vectors. Every read, including pinned citations and exports, uses the current resource revision. A new placement or protection state, unrecognized checkpoint, structural edit, import or missing history takes the full snapshot path. An embedding configuration change also queues a full rebuild.

The index queue reserves one of its two concurrent slots per organization. Live events enqueue interactive work. Backfill enumerates bounded source pages and queues one batch task per resource, so the next live update can run after the current resource. Prometheus and cluster heartbeats expose process totals for search calls, search time, calls finished within one second, index attempts, initial queue wait and execution time. These measures contain counts and milliseconds.

## What a caller sees

For an app, personal agent or service account, the indexed product admits its own resource-bound read before releasing a projection. This includes organization Flow steps. Each outer capability call can reuse that exact read's receipt while rechecking current access. A later call needs a current grant. Shared Chat questions use a dedicated reader that checks the named service, the shared source and the room's current audience. Chat also checks whether its service is enabled when it reads indexed revisions.

Nothing in the store decides access. `graph.ts` cuts every answer at the time of the query, by asking the module that owns each source the question the passages are checked with (`readableRevisions`):

- A source counts when the caller may read that resource now, and both the module that declared the fact and the module that owns the resource are on for the organization.
- A relation is shown with at least one such source, and only when both its ends may be seen.
- An entity is shown through at least one such source of a relation that names it. An entity that is itself a resource of the content index must be readable too: a reference to a file or a message grants nothing.
- A name is the text of the entity's own passage, read under the passages' rule with its revision, or a member's name from the directory. A source the caller may not read contributes no name, no source and no count.
- An entity that does not exist and one the caller may not see answer the same `not_found`.

`knowledge.entity.related` follows relations one level at a time and cuts each level before it asks for the next. The frontier of a level holds only entities reached through relations the caller sees, so nothing is reached through a hidden relation or entity. Its cursor is a position among the caller's own results; a next page is offered only after another visible relation was found, so a cursor says nothing about what is hidden. `knowledge.entity.search` ranks the passages of resources that are entities, checks each passage as any search result, then each entity. `knowledge.search` with `entity` first refuses an entity the caller may not see.

An administrator's role gives no reading of the graph, as it gives none of the index.

## Answers

`knowledge.answer` searches the question as the caller, hands the model the passages found, numbered, as data, and asks for an answer with the numbers it used. The call goes through the models module by the use `knowledge.answer`; the capability is offered only where a model serves the use. The answer is returned only with the passages it names. When nothing the caller may read matches, it says so without calling the model.

## Answers for a shared place (AX2)

An answer given where others hear or read it, a call's agent that speaks or a space's agent that posts, rests only on passages every person present may read ([the agent as host and manager](../../docs/design/agent-host.md#9-audience-safety-ax2)). `audience.ts` holds both sides.

- **The reader of passages.** The module registers with the audience service how one person's reading of a `knowledge.passage` is checked: by `visible`, which asks the module that owns each passage's source, in its candidate mode where asked. The audience reader excludes private calendar, task and contact passages, including those already in the index.
- **`AUDIENCE_ANSWERS`** (`platform/server-core/src/knowledge.ts`): `search` and `answer` for a reader and a place. The question is searched as the reader, the agent's person, in the index alone. Live mailbox results and private indexed sources are excluded. The top 40 candidates are asked of the audience in candidate mode, the ones kept get the full check, and only those reach the model, numbered, without their names. Before the model is sent anything (`authorize`) and before the answer is returned, each passage is read again at its revision and the audience is read and asked again. An answer names its sources as the audience service is asked about them (`checked`) and the audience's revision, for the check immediately before speaking or posting, and says `withheld` when something that matched was left out: never what, how much or for whom. For private meeting answers (MA6, AGH-154), `searchBetween` and `answerBetween` apply the same index-only, pre- and post-model re-verified intersection to two named people (the requester and the agent's person).
- The single reader's `knowledge.answer` is unchanged: the two share the instructions, the output's shape and the reading of what the model named.

## For KG3

The optional recurring-topic picker counts separate readable message revisions in shared spaces with extraction enabled. It groups exact source topic names and rechecks citations, organization settings, the editor’s standing and the three-message minimum when writing a draft. The draft keeps the topic filter and editable projection. Source counts, quotations and links stay in the caller’s checked view.

Organization mappings project existing graph entities and relations through the ordinary permission-checked graph reads. Entity fields can project the source name, type, ID, principal or resource ID. A mapping cannot invent a source, identify a principal from free text or widen the readers of a relation. Each organization has its own draft and immutable published revisions in `knowledge_ontology_versions` (migration 310). Publication and rollback append revisions with optimistic concurrency. The public ontology and graph queries use the active revision. The explicit `knowledge.ontology.apply` step resolves a pinned version and always checks current source access. A rollback preserves every prior published version.

Minutes registers a passage source with the knowledge module. It checks the minutes, transcript and recording permissions for each reader and supplies the meeting, any resolved action owner, a quoted passage and its recording time. When the organization enables extraction, a worker calls `knowledge.extract` with numbered passages. It sends points already marked as decisions or actions, and accepts only a matching kind with a quotation in the original point. Disagreements and discussion topics remain searchable passages. The server supplies every entity ID and owner. Migration 315 stores the source revision, passage and confidence for model observations and records which revision has been processed. The worker checks permission at dispatch and when publishing. A generation check prevents stale work from replacing a newer revision. Graph reads check the source revision and the organization's current setting. Turning extraction off also queues removal of stored observations.

Minutes also supplies a cited utterance after someone confirms its transcript speaker. Index publication replaces these source facts transactionally. A `minutes.speakerOf` relation carries the exact original segment, recording time and minutes revision, and the organization can turn these suggestions off immediately. Employee corrections use the same relation ID after a reindex. An anonymous track, invitation or roster entry supplies no speaker attribution.

For shared Chat extraction, the organization chooses its model and opts in, and the internal space's manager enables topic extraction separately. Space eligibility is part of a message's source revision. Revoking it immediately invalidates its model observations; message edit, removal and history cutoffs take effect at read time. Project, Customer and Topic observations require verbatim evidence. The message author comes from Chat. Direct messages, group messages, guest spaces, service-authored messages and encrypted spaces supply no topics.

Expertise is computed on demand from the permitted graph of a source. It reports actual authorship, ownership, assignment and documented project membership. Chat sources require an active, cited topic. The optional organization setting and source checks apply to people and programs. Employees exclude or restore their own relations. Migration 318 stores an opaque relation ID by organization and employee; exclusions survive a reindex. The private change event carries the choice without source text. The underlying author, source and graph remain available to their legitimate readers.

## Bitemporal knowledge and conflicts (BP68, U.1–U.8)

Migrations 685–687 add bitemporal intervals on both SQLite and PostgreSQL without losing existing rows:

- `knowledge_provenance` gains `valid_from`, `valid_to`, `recorded_at`, `superseded_at`, `fact_key`, `source_time`, `extracted`, `confidence`, `conflict_group_id`, and `in_conflict`, backfilled from each existing provenance row's timestamp with open-ended `valid_to = NULL` and `superseded_at = NULL`.
- `knowledge_facts` stores append-only entity attribute and relation fact versions with valid-at `(workspace_id, valid_from, valid_to)`, known-at `(workspace_id, recorded_at, superseded_at)`, and `(workspace_id, fact_key, recorded_at)` indexes. Corrections close `superseded_at` and insert a new version; source retractions close `valid_to` without mutating prior belief intervals.
- `knowledge_passages` gains `document_version`, `version_valid_from`, and `version_valid_to`; `knowledge_passage_versions` archives prior document versions when a new revision is indexed, honoring Drive version retention. When an `asOf` query matches a document whose covering version was purged, `knowledge.search` and `knowledge.answer` surface `missingHistoricalVersions` and explicitly state that the document version for that date is no longer retained instead of silently substituting the current version.
- `knowledge_conflicts` holds open and resolved overlapping valid-time conflicts between distinct sources (`knowledge.conflict.{list,resolve}`), routed to the entity type's KG3 `ownerId` (or knowledge administrators via `ADMIN_PRIVILEGES.whoCan`), emitting `knowledge.conflict.raised` / `knowledge.conflict.resolved` and P2 attention items (`knowledge.conflict`). Until resolved, `knowledge.answer` and `knowledge.search` keep both values marked `inConflict: true` and cite both values and their sources.
- Every historical query (`asOf`, `knownAt`, `knowledge.fact.history`) evaluates the caller's current query-time access to each version's backing sources ([decision 0081](../../docs/decisions/0081-bitemporal-knowledge-access.md)).
- Personal erasure (`knowledge.person.erase` and `KNOWLEDGE_ERASURE_PORT`, invoked by `models.learning.erasure.request`) physically deletes every bitemporal version of facts, relations, exclusions, and orphaned conflicts for the person and writes a content-free audit entry.

## Open

- **Decision 0031 says the graph is walked with recursive queries.** It is walked one level at a time by plain indexed queries instead, each level checked for the caller before the next. A recursive query follows relations the caller may not see, and its result could only be cut afterwards, after it had already passed through them. To be confirmed, or the decision amended.
- **KNO-021 lets a member, group or agent of the caller's own organization be seen without a source.** Built stricter: a Person is shown, like any entity, only through a source the caller may read, and takes only the name from the directory. Otherwise the existence of a Person's entity would say that some source names them. To be confirmed.
- **Facts come from events only, so what existed before the module was installed, or before a place's indexing was switched on again, has passages and no facts.** A backfill needs a source to state its facts with its snapshot (`PassageSnapshot`), which changes each source module. Not built.
- **A fact ends only with its source.** A relation that stops being true while its source stays, such as an owner who changed, needs a declaration that takes a fact back. Not built; the two modules that declare facts state only what does not change: who wrote a message and where, who made a file.
- **Properties.** The ontology describes `name` and `due`. Only the name is served, read from the entity's own passage. Events refer to what changed and carry no values, so other properties need the source's snapshot too.
- **People are not found by `knowledge.entity.search`.** Their names are the directory's, not the index's. A Person is read with `knowledge.entity.get` by type and id.
- **Which modules an organization turned off** is read from the platform's setting `workspace.servicesOff`, as the host reads it, because no port offers it to a module.
- **Cost on large hubs.** Reading an entity scans its relations until a readable source is found, and following relations checks every adjacent relation. Neither is bounded by a budget, since a budget would make the answer depend on what is hidden. The ten-million-passage reference measures lexical search. Graph traversal on highly connected entities still needs a separate workload.
