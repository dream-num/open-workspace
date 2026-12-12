# Engines: technical design

The [plan](PLAN.md) and [status](README.md) track the implementation.

## Search evaluation (SRC-001, SRC-012, KNO-050)

[Decision 0006](../docs/decisions/0006-chat-and-meet-built-here.md) lists two candidates. Meilisearch Community Edition (MIT) would require a separate server. [Tantivy](https://crates.io/crates/tantivy/0.27.0) is a maintained MIT Rust library, released on crates.io, with BM25, a whitespace tokenizer, memory-mapped indexes and an atomic commit payload. It fits the single-machine installation and takes pre-segmented words without a second language dictionary. The npm installation needs prebuilt Node bindings for each supported target. The public [napi-rs](https://crates.io/crates/napi/3.17.0) release (MIT) lets us ship these without a Rust toolchain at runtime. Building locally needs Rust 1.90 or later. Only the server loads the platform binary, expected to add several MB. Database search remains available when the native binding is absent.

## Contracts

Each engine is a separate Cargo package in this workspace. Knowledge and Chat call [search/index.ts](search/index.ts) through distinct interfaces. Knowledge supplies opaque terms and passage identifiers, hydrates hits and checks current access and revisions before revealing anything. This supports notice, preparation, discussion and review.

For Chat, the index stores normalized searchable text alongside room and event IDs. It uses one- to three-character terms to find candidates, verifies literal substrings against the text and returns identifiers in descending sequence order. The provider sequence is part of the same Tantivy commit as its additions and removals. The workspace's data directory must have the same access restrictions as its message store.

## Index lifetime

The versioned directory under the data root uses the SHA-256 digest of the workspace identifier. Each commit carries the source change cursor with the segment metadata. Readers can compare the cursor with the database without a writer. A missing or corrupt index is a cache miss. A busy writer or a permission failure must never trigger destructive recovery. Only the provider decides when to drop a derived index and replay the database.

For SRC-013 the optional `snapshotTo` and `hydrateFrom` hooks describe a future transfer of one workspace's committed snapshot through a caller-supplied blob store. Its checksum and checkpoint identify a consistent copy. Phase 1 stores segments locally and leaves these hooks absent. The engine has no storage connector or network dependency.

## Live routing (RT1)

The live hub owns the [TypeScript adapter](../platform/server-core/src/events/live-router.ts). One Wasm instance per hub indexes opaque local numbers under workspace and subscription keys. The host writes a key into the region returned by `reserve`, calls `subscribe`, `unsubscribe` or `route`, and consumes the returned numbers synchronously before memory can grow again. No identity, grant, payload or network crosses this interface. Overlapping exact, dotted prefix and global matches yield each number once. The last unsubscribe removes the key. See [decision 0101](../docs/decisions/0101-chat-live-delivery.md).
