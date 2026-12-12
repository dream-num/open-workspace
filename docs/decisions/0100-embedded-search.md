# 0100 Embedded keyword search and native engines

Date: 2026-12-11. Status: proposed. Extends [0031](0031-knowledge.md) and [0006](0006-chat-and-meet-built-here.md).

## Context

KNO-050 requires useful search at ten million passages. The [reference runs](../../modules/knowledge/PLAN.md)
show how much latency varies with the database plan, the cache and the share of readable documents.
An OpenSearch cluster adds a service to administer. A local inverted index can skip most private
documents before touching the database and can be regenerated from it.

## Decision

Use Tantivy (MIT) behind a Node-API binding built with napi-rs (MIT). Its library provides BM25,
exact term filters and immutable segments in the server process. Reuse the workspace's word
segmentation. Keep the database as the owner of passages, revisions, access checks and vectors.
Knowledge and, under [0106](0106-search-replicas.md), built-in Chat use the binding. Neither the engine nor the optional OpenSearch cluster
decides access. A projection of principals and labels narrows candidates. Current revisions,
source permissions and graph provenance are checked again for each reader.

Prefer a current, approved OpenSearch replica, then the current per-organization Tantivy index,
then database search. Each target consumes the same changes with its own checkpoint. Bind each
page to its ranking backend. Keep the local index out of backups and rebuild it after a restore.
Deployments can select database ranking locally with `WORKSPACE_SEARCH_ENGINE=database`.

## Consequences

One Cargo workspace and one release matrix build the native libraries. Installations use a
matching platform binary when available. Missing binaries leave database search available.
The build adds Rust to engine development and CI. It adds no service or compiler to a running
installation. Index files contain derived terms and must receive the same filesystem protection
as the database. Nodes without a current local copy use another available ranker.
