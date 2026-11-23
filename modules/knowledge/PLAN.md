# Content index acceptance

KG1 remains in progress. The first source covers Drive and Office. Query-time authorization, resource revision checks, two-database indexing and the W7/W14 update path must qualify together. Search results carry typed anchors for file names, document positions, cells and slide elements.

KAT-10 has a dual-database test with synthetic private and external connections for indexing, query vectors, retries, fallback and live policy changes. The real provider registry and W14 queues serve these calls.

Admin covers whole sources and Drive folders and shared drives. Disabling a scope atomically deletes its passages and vectors. Enabling it again queues an authorized backfill. The literal KAT-05 space scenario needs the Chat producer.

Full acceptance also includes the specified search filters, browser navigation to a result, the two reference comparisons, and joint Chat and Mail results as their source packages become available. The graph and ontology belong to KG2 and KG3. Track acceptance against [#86](https://github.com/dream-num/open-workspace/issues/86).

KNO-050 requires a separate reference-deployment load test with ten million passages and search latency below one second at the 95th percentile. The functional SQLite/PostgreSQL fixtures have a small corpus. No scale measurement has been recorded.
