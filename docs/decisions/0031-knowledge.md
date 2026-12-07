# 0031 Knowledge: one index, a graph with provenance and a core ontology, in the workspace's database, cut to the caller at query time

Date: 2026-11-21. Status: accepted for the direction, by the owner's statement and answer of that day; the storage and the names are proposed.

## Context

The owner asked that what people write, messages included, become the organization's knowledge, indexed and linked in a knowledge graph on an ontology settled beforehand, for the workspace's agents and outside ones over MCP, each seeing only what its person may see; the index covers every source, cut to the caller ([requirements-knowledge.md](../requirements-knowledge.md)). The models module already reserved uses for search (`search.embedding`, `search.rerank`, `search.answer`) and left open where embeddings live ([design/models.md](../design/models.md)). What was not settled:

- where the index and the graph are kept: the workspace database, a search engine, a graph database;
- whether access is copied into the index or checked at query time;
- whether the ontology is settled beforehand or grown from what a model finds;
- how Chinese and Japanese text are cut into words on both databases;
- which module owns it.

## Decision

1. **A module of its own, `knowledge`.** It owns the content index, the graph and the registry of the ontology, and serves `knowledge.*`. The models module's search uses become its uses: `knowledge.embedding`, `knowledge.rerank`, `knowledge.extract` and `knowledge.answer`.
2. **In the workspace's database, on both databases.** Passages, their vectors, entities, relations and provenance are tables of the module. On PostgreSQL, full text with `tsvector` and vectors with the pgvector extension (PostgreSQL License); on SQLite, FTS5 and the sqlite-vec extension (MIT or Apache-2.0). Both are added to the license inventory when installed. The graph is two tables and their provenance, walked with recursive queries; no graph database is added, and Neo4j's community edition is excluded by decision 0019 in any case. An outside search engine, OpenSearch first, may come later as an optional service behind the same interface (decision 0016).
3. **Words are cut by the application.** Text is segmented in the server with `Intl.Segmenter` by the passage's language before it is stored, so Chinese, Japanese and Korean are searched the same way on both databases without a database extension for segmentation.
4. **Access is decided at query time.** The index may carry the organization, the place and a version of its access to narrow quickly, but every result, passage, entity and relation is checked through the authorization service's batch checks before it is returned or given to a model. A relation needs both its ends and one of its sources visible to the caller. Indexing reads content as the module's internal principal, which no caller can use and whose reads never leave the module except through checked results. Bitemporal historical queries (`asOf`, `knownAt`, `knowledge.fact.history`) follow the same rule, documented in [decision 0081](0081-bitemporal-knowledge-access.md).
5. **A core ontology settled beforehand, extended by declaration.** The core types and relations are in `platform/core`, mapped to schema.org where it has them; modules declare their types, relations and the events that feed them in their manifests, and an organization adds its own later. A model extracts only into declared types, and what fits none becomes a Topic. This lets an agent ask what exists before it explores, instead of guessing from similarity alone.
6. **Facts from modules first, a model's later.** What modules know for certain, authors, members, mentions, owners, meetings and their minutes, enters the graph without a model in the first package; extraction by model follows, marked as such.

## Consequences

- The roadmap gets packages KG1 to KG3: the index with its access checks and capabilities; the graph from modules' facts and the ontology; extraction, the organization's types and an optional outside engine.
- `platform/core` gets the ontology's contracts, and the manifest a `knowledge` declaration, each in a small commit of its own.
- Every module that holds content offers its passages through a port in the core and publishes the events the index follows; Chat, Mail, Office, minutes and to-dos list theirs in their designs.
- The open question of the models design on where embeddings live is settled here.
- Search across the workspace, COM-08's "global search", is this module's.
