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

Admin covers whole sources, Drive folders and shared drives, and Chat's spaces. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill.

Chat keeps no message text in the workspace database; the index does, for the messages it holds, where this module is installed and Chat's indexing is on. A message that is removed, by its author, a manager, an administrator or retention, leaves the index with the event that says so, and a deleted space takes its messages with it.

What KG1 leaves, and to whom:

- **The other sources.** Mail joins with E2, which also completes KAT-01 and KAT-02; calendar events and to-dos with their packages; meetings' transcripts and minutes with R6 and R7; Sites has no source yet. Each registers through `PASSAGE_SOURCES` as Chat does (`modules/chat/server/knowledge.ts`).
- **Filters.** Search filters by module, type and place. By people and by time are not built; by entity comes with the graph (KG2).
- **Opening a result in the client.** A passage carries its resource and anchor; no page of the client lists results yet, so nothing navigates to one.
- **KNO-050**, the figure at ten million passages: the second phase, by [decision 0064](../../docs/decisions/0064-load-figures-wait-for-the-second-phase.md). The measurements follow.
- The graph and the ontology are KG2 and KG3.

KNO-050 requires a separate reference-deployment load test with ten million passages and search latency below one second at the 95th percentile. On 2026-11-23 all 140 timed responses were correct on 10,000,000 passages, but the warm p95 was **78.63 seconds**, above the one-second target. The p50 was 11.57 seconds and p99 was 89.91 seconds. The common two-term search had a p95 of 89.91 seconds; the private term had a p95 of 3.23 seconds for its owner and 23.74 seconds for a caller denied access. The workload used PostgreSQL 15.20, a 2-vCPU AMD EPYC 7763 runner with 7.75 GiB RAM, a 128 MiB PostgreSQL shared buffer and 4 MiB work memory. The database was 8.12 GB, including 1.66 GB of passage indexes. See the [complete raw report](benchmarks/2026-11-23-postgres-15.json) and the [reference job](https://github.com/dream-num/open-workspace/actions/runs/45116159502/job/137499377965). Two changes to the ranking brought the same profile to 33.65 and then 29.14 seconds ([lexical ranking](benchmarks/2026-11-23-postgres-15-lexical-ranking.json), [ranking and ancestry](benchmarks/2026-11-23-postgres-15-ranking-and-ancestry.json)). KNO-050 is not met and is left to the second phase.

A repeated lexical search on PostgreSQL reuses its ranking while the workspace's index version stands, and reads the passages' current contents each time. On 300,000 passages (PostgreSQL 16.15, two vCPUs, four concurrent signed-in searches, order A/B/B/A) the repeated p95 over all seven queries went from 285 and 234 ms to 57 and 61 ms, and requests per second from 49 and 59 to 121 and 108; a first search of the common two-term query took 214 and 180 ms before and 191 and 253 ms after, the same within the runs' spread. See the [raw report](benchmarks/2026-11-23-postgres-16-repeated-rankings-300k.json). This does not answer KNO-050: the reference profile below repeats seven queries after one warm-up, so since this change its warm p95 mostly measures the reuse. The gate for KNO-050 has to time first searches, or distinct ones, and the profile is to be changed to do so before its result is read as a pass.

Run **Knowledge search reference load** before a release. Its reference profile seeds 10,000 Drive documents with 1,000 indexed passages each in a fresh PostgreSQL 15 database. The smoke profile uses 120 documents with 100 passages each. Both call the signed-in HTTP `knowledge.search` capability over loopback with four concurrent requests, real file ownership and the normal full-text GIN index. The corpus repeats twelve document templates; each stored paragraph has a real source and anchor. The seven queries cover frequent and selective terms, Chinese, Japanese, an owner-only passage and an absent term. The run checks the ordered contents of every response. It reports hardware, database settings and sizes, indexes, throughput, and overall and per-query latency percentiles in a JSON artifact. The smoke profile checks correctness only. The reference profile requires an overall warm p95 below 1,000 ms; it covers lexical Drive/Office search on this runner. Semantic search, more sources, and other deployments need their own measurements.
