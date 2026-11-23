# Content index acceptance

KG1 remains in progress. The first source covers Drive and Office. Query-time authorization, resource revision checks, two-database indexing and the W7/W14 update path must qualify together. Search results carry typed anchors for file names, document positions, cells and slide elements.

KAT-10 has a dual-database test with synthetic private and external connections for indexing, query vectors, retries, fallback and live policy changes. The real provider registry and W14 queues serve these calls.

Admin covers whole sources and Drive folders and shared drives. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill. The literal KAT-05 space scenario needs the Chat producer.

Full acceptance also includes the specified search filters, browser navigation to a result, the two reference comparisons, and joint Chat and Mail results as their source packages become available. The graph and ontology belong to KG2 and KG3. Track acceptance against [#86](https://github.com/dream-num/open-workspace/issues/86).

KNO-050 requires a separate reference-deployment load test with ten million passages and search latency below one second at the 95th percentile. The functional SQLite/PostgreSQL fixtures have a small corpus. No scale measurement has been recorded.

Run **Knowledge search reference load** before a release. Its reference profile seeds 10,000 Drive documents with 1,000 indexed passages each in a fresh PostgreSQL 15 database. The smoke profile uses 120 documents with 100 passages each. Both call the signed-in HTTP `knowledge.search` capability over loopback with four concurrent requests, real file ownership and the normal full-text GIN index. The corpus repeats twelve document templates; each stored paragraph has a real source and anchor. The seven queries cover frequent and selective terms, Chinese, Japanese, an owner-only passage and an absent term. The run checks the ordered contents of every response. It reports hardware, database settings and sizes, indexes, throughput, and overall and per-query latency percentiles in a JSON artifact. The smoke profile checks correctness only. The reference profile requires an overall warm p95 below 1,000 ms; it covers lexical Drive/Office search on this runner. Semantic search, more sources, and other deployments need their own measurements.
