# Content index acceptance

KG1 is done by its scenarios. Three sources offer passages through the port in the core: Drive, Office and Chat. Query-time authorization, resource revision checks, two-database indexing and the W7/W14 update path qualify together. Search results carry typed anchors for file names, document positions, cells, slide elements and messages.

| Scenario | Held by |
| --- | --- |
| KAT-01, KAT-02 | `apps/api/src/knowledge-chat.test.ts`: a document and a reply in a space's thread come back from one search, each at its place, to whoever may read each. The mail of the scenario waits for Mail (E2) |
| KAT-03 | The same test: a direct message is found by its two people, and not by an owner of the organization, over HTTP and MCP |
| KAT-04 | The same test: a removed message is not returned at the next query and leaves the index; a removed member finds nothing of the space; someone added without history does not find what was written before |
| KAT-05 | The same test through `admin.indexing.change`, and `tests/knowledge-indexing.spec.ts` through Admin › Apps › Knowledge: a space's switch removes its passages, and turning it on again indexes what the space holds then |
| KAT-08 | The same test: words that read like an order are kept and returned as written |
| KAT-09 | `apps/api/src/knowledge.test.ts` for documents and the same test for messages: Chinese and Japanese are found by their own words |
| KAT-10 | `apps/api/src/knowledge-embeddings.test.ts`: synthetic private and external connections for indexing, query vectors, retries, fallback and live policy changes, through the real provider registry and the W14 queues |

`apps/api/src/knowledge-topic-suggestions.test.ts` and `tests/knowledge-chat-topics.spec.ts` cover KNO-012. Three distinct readable Chat messages make a recurring topic eligible for an editable type draft. Tests exercise restricted sources, withdrawal, explicit publication and the published type’s exact topic filter.

Admin covers whole sources, Drive folders and shared drives, and Chat's spaces. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill.

Chat keeps no message text in the workspace database; the index does, for the messages it holds, where this module is installed and Chat's indexing is on. A message that is removed, by its author, a manager, an administrator or retention, leaves the index with the event that says so, and a deleted space takes its messages with it.

At KG1's handover, the following items went to later packages.

- **The other sources.** Mail joins with E2, which also completes KAT-01 and KAT-02; calendar events and to-dos with their packages; meetings' transcripts and minutes with R6 and R7; Sites has no source yet. Each registers through `PASSAGE_SOURCES` as Chat does (`modules/chat/server/knowledge.ts`).
- **Filters.** KG2 added entity scope. KG4 applies person, modification time and explicitly selected fields to ranked search and pinned citations.
- **Opening a result in the client.** A passage carries its resource and anchor; no page of the client lists results yet, so nothing navigates to one.
- **KNO-050.** The second phase owns the ten-million-passage reference workload. [Decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md)
- The graph and the ontology are KG2, below; knowledge drawn by a model is KG3.

## Search latency at ten million passages

On 2026-12-03, code commit `e97ec8c77` passed the full fresh PostgreSQL 15.20 reference. First-query p50 was **107.21 ms** and p95 was **996.22 ms**. The slowest request, a frequent three-term query, took **1,281.44 ms**. The separate 500 repeated requests had p95 **137.64 ms**. A first query matching 605,837 private paragraphs in 2,500 files returned no content in **716.80 ms**. All 525 responses matched the independent oracle. The four-account precursor on the same machine reached first p95 1,206.68 ms and 1,857.49 ms for this denial. [Passing raw report](benchmarks/2026-12-03-postgres-15-first-search.json) · [Precursor raw report](benchmarks/2026-12-03-postgres-15-four-readers-before.json)

The API and PostgreSQL shared two pinned logical CPUs on an Intel i7-14700 WSL2 host. The PostgreSQL container had a 6 GiB limit, 128 MiB shared buffers and 4 MiB work memory. Node 24.22.3 used a 1,250 MiB old-space limit. The fresh database held 10,932 distinct normalized word sequences, 10,000 source vocabularies and 11.01 GB of data and indexes. The first p95 cleared the threshold by 3.78 ms on this deployment. Retain the run before each release.

The 2026-11-23 reference runs reached warm p95 values of 78.63, 33.65 and 29.14 seconds. A later 300,000-passage experiment reduced repeated p95 from 234–285 ms to 57–61 ms by caching ranks under the workspace publication version. Its warm-up placed every measured query in that cache. [Original report](benchmarks/2026-11-23-postgres-15.json) · [Native ranking](benchmarks/2026-11-23-postgres-15-lexical-ranking.json) · [Ranking and ancestry](benchmarks/2026-11-23-postgres-15-ranking-and-ancestry.json) · [Repeated-ranking experiment](benchmarks/2026-11-23-postgres-16-repeated-rankings-300k.json)

The reference profile now seeds 10,000 Drive documents with 1,000 indexed passages each in a fresh PostgreSQL database. Every stored paragraph resolves to its source and anchor. Twelve document templates include account-specific operational paragraphs, common agreements, Chinese, Japanese and restricted ledger entries with different row numbers. Four employees own different files and search concurrently through the authenticated HTTP `knowledge.search` capability with `ranking: "keyword"`. An independent oracle compares the ordered IDs, anchors and text of every response and checks empty results.

Each of the first 25 queries has a distinct set of search terms. No application query warms that set before measurement. PostgreSQL and filesystem caches reflect seeding, statistics collection and earlier requests in the run. A second phase repeats each query 20 times. Both p95 values must stay below 1,000 ms. The separate high-fanout denial also has a one-second limit. The smoke profile runs the same correctness checks on 12,000 passages. Run **Knowledge search reference load** before a release. Model-backed queries, arbitrary document distributions and external OpenSearch clusters require deployment-specific measurements.

# Graph and ontology acceptance

KG2 is done by its scenarios, on SQLite and PostgreSQL, over HTTP and MCP.

| Scenario | Held by |
| --- | --- |
| KAT-03 | `apps/api/src/knowledge-graph.test.ts`: a direct message between Ada and Grace speaks of a customer everybody may read. Ada and Grace find the message, who wrote it, its conversation and the relation to the customer. Bob, a member, his agent over MCP, and an owner of the organization who is in nothing find none of it: not by `knowledge.search`, `knowledge.entity.search`, `knowledge.entity.get` by id or by what it is, `knowledge.entity.related` from the customer, from the writer or to a depth of three |
| KAT-06 | The same test: an agent with Bob's token calls `knowledge.ontology.describe`, `knowledge.search`, `knowledge.entity.search` and `knowledge.entity.related` on a project over MCP, and gets the installed types, Bob's results, and the project's people, decisions and action items Bob may see, each relation with its sources, which open with `knowledge.passage.get`. `tests/knowledge-graph.spec.ts` follows the same steps on the production build for a document and who made it |
| KNO-031 | `apps/api/src/knowledge-answer.test.ts`: an answer from the passages the asker may read, with the model stand-in behind the use `knowledge.answer`; the model is handed nothing else; it says when it found nothing |

Projects, customers, decisions and action items have no module yet. The test declares them with a module of its own, in the test file, exactly as a module would: types and facts in its manifest and its resources offered to the content index. Chat and Drive are the real modules in it.

The same test holds, for facts, what KAT-04 and KAT-05 say of passages: a removed message is no source at the next query and what was taken from it leaves the store; switching Chat's indexing off removes the facts taken from its messages.

What KG2 leaves, and to whom:

- **Declarations of the other modules.** Chat declares a message's writer and conversation, Drive a document's maker. Mentions, members, owners, meetings and their minutes, to-dos and events are each module's own to declare ([extending](../../docs/guides/extending.md#what-a-module-knows-for-the-knowledge-graph)).
- **What is under Open in the [design](DESIGN.md)**: facts for content that existed before, taking a fact back, properties, the two points to confirm against the requirements and decision 0031.
- **The client.** Admin lists the ontology and lets a reader explore relations on an accessible example. A general workspace graph and answer page remains open.
- **KG3** covers cited meeting observations and organization mappings. Shared Chat questions can cite the original message in spaces where a manager enables it. Worker-backed HTTP/MCP tests cover edits, removal and changes to the audience while the model is answering. The Chat browser scenario opens a cited reply in its thread. Chat topics and employee controls are covered by `apps/api/src/knowledge-chat-topics.test.ts` and `tests/knowledge-chat-topics.spec.ts`. `apps/api/src/knowledge-opensearch.test.ts` exercises optional keyword ranking, current source authorization, residency, removal, outage fallback and catch-up on both databases. `tests/knowledge-opensearch.spec.ts` verifies the administrator's connection and enable/disable controls.

Organization-defined terms and field mappings now have a versioned draft, preview, publication and rollback. SQLite and PostgreSQL integration coverage includes a pinned Flow, concurrent editor rejection and source permissions before and after a rollback. KAT-07 is covered by `apps/api/src/knowledge-meeting-facts.test.ts` on both databases. It generates a weekly-report meeting, follows a decision and its actions over HTTP and MCP, changes a confirmed owner, and withdraws a share during an answer. `tests/knowledge-meeting-facts.spec.ts` opens the citation in the browser and plays its original audio. The same API and browser fixtures verify a human-confirmed speaker, a second source timestamp and the employee's hide/restore controls, including withdrawn shares and replaced transcript revisions.
