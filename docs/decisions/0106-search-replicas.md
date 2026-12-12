# 0106 Dedicated search replicas

Proposed on 2026-12-13. Extends [0100](0100-embedded-search.md) and [0017](0017-several-machines.md) for notice, discussion and review.

## Decision

Offer a dedicated `search` role with one full local index per member. Use the same release, trust boundary, shared stores, roster, heartbeat, drain and mutual TLS control listener as the API and workers. The roster supplies active members. Only API and worker members can request candidates. A gateway cannot route public requests to this role.

Keep the embedded default for one machine. Preserve the optional OpenSearch connection for Knowledge. Replicas can increase read concurrency and isolate native index work from the API. Each node still needs disk for the entire corpus and independently processes every change. More replicas cannot increase the maximum corpus size. Sharding would require routing writes, merging scores and rebalancing partitions. That remains outside this step.

## Data and access

Each Knowledge replica follows the existing PostgreSQL change stream. Only candidate identities, scores and revisions come back. The API checks current rows and product access. Independent merges can give the same passage different BM25 scores. Bind the signed cursor to the selected node. Start the search again if that node is lost.

Built-in Chat follows its ordered provider stream and commits a sequence in each Tantivy checkpoint. The API resolves event IDs to the current message, checks room membership, recall and expiry, and pages by sequence across nodes. A copy at most one provider page behind combines matching newer events with its committed results and removes recalled identifiers. A larger gap or incomplete replay declines the request. An empty result from a current copy counts as success. If no usable copy answers, the original SQL search remains available. Continuous writes can make that path frequent.

Live products such as Mail use the product's access checks and provider search. Indexing those mailboxes independently would require another synchronization and erasure protocol. Meeting transcripts, minutes and permitted OCR text are indexed through their existing sources. Search nodes never perform recording, speech recognition or OCR.

## Operations

Follow the [deployment and recovery instructions](../../modules/knowledge/README.md#dedicated-search-members). The control listener and the index files are privileged. A node removed from the roster stops serving and syncing when it learns of removal. Removing a node does not erase its disk or rotate shared credentials. Maintain the same host access controls as on the database.
