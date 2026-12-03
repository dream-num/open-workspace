# Content index acceptance

KG1 is done by its scenarios. Drive, Office and Chat contribute indexed passages. Mail, Calendar, Tasks, Contacts, Sites and meeting transcripts register live query providers through the same service. Query-time authorization, resource revision checks, two-database indexing and the W7/W14 update path qualify together. Search results carry typed anchors for file names, document positions, cells, slide elements and messages.

| Scenario | Held by |
| --- | --- |
| KAT-01, KAT-02 | `apps/api/src/knowledge-chat.test.ts`: a document and a reply in a space’s thread retain their source locations and permissions. `apps/api/src/knowledge-products.test.ts` finds both alongside a message in the employee’s own mailbox and checks Bob’s narrower access |
| KAT-03 | The same test: a direct message is found by its two people, and not by an owner of the organization, over HTTP and MCP |
| KAT-04 | The same test: a removed message is not returned at the next query and leaves the index; a removed member finds nothing of the space; someone added without history does not find what was written before |
| KAT-05 | The same test through `admin.indexing.change`, and `tests/knowledge-indexing.spec.ts` through Admin › Apps › Knowledge: a space's switch removes its passages, and turning it on again indexes what the space holds then |
| KAT-08 | The same test: words that read like an order are kept and returned as written |
| KAT-09 | `apps/api/src/knowledge.test.ts` for documents and the same test for messages: Chinese and Japanese are found by their own words |
| KAT-10 | `apps/api/src/knowledge-embeddings.test.ts`: synthetic private and external connections for indexing, query vectors, retries, fallback and live policy changes, through the real provider registry and the W14 queues |

`apps/api/src/knowledge-topic-suggestions.test.ts` and `tests/knowledge-chat-topics.spec.ts` cover KNO-012. Three distinct readable Chat messages make a recurring topic eligible for an editable type draft. Tests exercise restricted sources, withdrawal, explicit publication and the published type’s exact topic filter.

Admin covers whole sources, Drive folders and shared drives, and Chat's spaces. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill.

Chat keeps no message text in the workspace database; the index does, for the messages it holds, where this module is installed and Chat's indexing is on. A message that is removed, by its author, a manager, an administrator or retention, leaves the index with the event that says so, and a deleted space takes its messages with it.

What KG1 leaves, and to whom:

- **Product sources.** Mail queries the current mailbox provider. Calendar, Tasks, Contacts, published Sites and full meeting transcripts check native permissions on each search and citation read. Meeting minutes remain incrementally indexed. The full transcript cites individual speech segments and a speaker filter matches human-confirmed identities.
- **Filters.** Search filters by module, type and place, and by entity since KG2. By people and by time are not built.
- **Opening a result in the client.** The search panel opens the cited source. Product links identify the original message, event occurrence, to-do, contact, published page or transcript passage.
- **KNO-050**, the figure at ten million passages: the second phase, by [decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md). The measurements follow.
- The graph and the ontology are KG2, below; knowledge drawn by a model is KG3.

KNO-050 requires a separate reference-deployment load test with ten million passages and search latency below one second at the 95th percentile. On 2026-11-23 all 140 timed responses were correct on 10,000,000 passages, but the warm p95 was **78.63 seconds**, above the one-second target. The p50 was 11.57 seconds and p99 was 89.91 seconds. The common two-term search had a p95 of 89.91 seconds; the private term had a p95 of 3.23 seconds for its owner and 23.74 seconds for a caller denied access. The workload used PostgreSQL 15.20, a 2-vCPU AMD EPYC 7763 runner with 7.75 GiB RAM, a 128 MiB PostgreSQL shared buffer and 4 MiB work memory. The database was 8.12 GB, including 1.66 GB of passage indexes. See the [complete raw report](benchmarks/2026-11-23-postgres-15.json) and the [reference job](https://github.com/dream-num/open-workspace/actions/runs/45116159502/job/137499377965). Two changes to the ranking brought the same profile to 33.65 and then 29.14 seconds ([lexical ranking](benchmarks/2026-11-23-postgres-15-lexical-ranking.json), [ranking and ancestry](benchmarks/2026-11-23-postgres-15-ranking-and-ancestry.json)). KNO-050 is not met and is left to the second phase.

A repeated lexical search on PostgreSQL reuses its ranking while the workspace's index version stands, and reads the passages' current contents each time. On 300,000 passages (PostgreSQL 16.15, two vCPUs, four concurrent signed-in searches, order A/B/B/A) the repeated p95 over all seven queries went from 285 and 234 ms to 57 and 61 ms, and requests per second from 49 and 59 to 121 and 108; a first search of the common two-term query took 214 and 180 ms before and 191 and 253 ms after, the same within the runs' spread. See the [raw report](benchmarks/2026-11-23-postgres-16-repeated-rankings-300k.json). This does not answer KNO-050: the reference profile below repeats seven queries after one warm-up, so since this change its warm p95 mostly measures the reuse. The gate for KNO-050 has to time first searches, or distinct ones, and the profile is to be changed to do so before its result is read as a pass.

Run **Knowledge search reference load** before a release. Its reference profile seeds 10,000 Drive documents with 1,000 indexed passages each in a fresh PostgreSQL 15 database. The smoke profile uses 120 documents with 100 passages each. Both call the signed-in HTTP `knowledge.search` capability over loopback with four concurrent requests, real file ownership and the normal full-text GIN index. The corpus repeats twelve document templates; each stored paragraph has a real source and anchor. The seven queries cover frequent and selective terms, Chinese, Japanese, an owner-only passage and an absent term. The run checks the ordered contents of every response. It reports hardware, database settings and sizes, indexes, throughput, and overall and per-query latency percentiles in a JSON artifact. The smoke profile checks correctness only. The reference profile requires an overall warm p95 below 1,000 ms; it covers lexical Drive/Office search on this runner. Semantic search, more sources, and other deployments need their own measurements.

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

The same fixtures follow a decision and a task through their shared confirmed speech, wait for the employee's acceptance after a transfer, and check the approved file's digest against the native Office reader. They cover private drafts, an excluded task module and Drive ancestor, a changed file and withdrawn source rights. The graph reads these links live. The browser opens the actual task and checks the exact common recording passage.
