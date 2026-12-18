# Engines: technical design

The [plan](PLAN.md) and [status](README.md) track the implementation.

## Search evaluation (SRC-001, SRC-012, KNO-050)

[Decision 0006](../docs/decisions/0006-chat-and-meet-built-here.md) lists two candidates. Meilisearch Community Edition (MIT) would require a separate server. [Tantivy](https://crates.io/crates/tantivy/0.27.0) is a maintained MIT Rust library, released on crates.io, with BM25, a whitespace tokenizer, memory-mapped indexes and an atomic commit payload. It fits the single-machine installation and takes pre-segmented words without a second language dictionary. The npm installation needs prebuilt Node bindings for each supported target. The public [napi-rs](https://crates.io/crates/napi/3.17.0) release (MIT) lets us ship these without a Rust toolchain at runtime. Building locally needs Rust 1.90 or later. Only the server loads the platform binary, expected to add several MB. Database search remains available when the native binding is absent.

## Contracts

Each engine is a separate Cargo package in this workspace. Knowledge and Chat call [search/index.ts](search/index.ts) through distinct interfaces. Knowledge supplies opaque terms and passage identifiers, hydrates hits and checks current access and revisions before revealing anything. This supports notice, preparation, discussion and review.

For Chat, the index stores normalized searchable text alongside room and event IDs. It uses one- to three-character terms to find candidates, verifies literal substrings against the text and returns identifiers in descending sequence order. The provider sequence is part of the same Tantivy commit as its additions and removals. The workspace's data directory must have the same access restrictions as its message store.

## Index lifetime

The versioned directory under the data root uses the SHA-256 digest of the workspace identifier. Each commit carries the source change cursor with the segment metadata. Readers can compare the cursor with the database without a writer. For Knowledge, a page supplies the exact previous cursor and a nondecreasing version. The source database orders keys within a version using its own collation. With no previous cursor to compare, the writer still rejects a decrease in byte order at the same version. A missing or corrupt index is a cache miss. A busy writer or a permission failure must never trigger destructive recovery. Only the provider decides when to drop a derived index and replay the database.

For SRC-013 the optional `snapshotTo` and `hydrateFrom` hooks describe a future transfer of one workspace's committed snapshot through a caller-supplied blob store. Its checksum and checkpoint identify a consistent copy. Phase 1 stores segments locally and leaves these hooks absent. The engine has no storage connector or network dependency.

## Native PostgreSQL experiment (RT1, CAT-27)

The binding writes numeric fields directly into the result buffer and skips column metadata for empty row sets. The adapter exposes row objects, command and count. Preserve the latter two for empty results. Keep the original SQL borrowed unless the optional prepared statement cache needs a copy.

Compare the existing pg client with PostgreSQL's own libpq through a test-only Node-API binding. libpq already ships in the test fixture under the PostgreSQL License and handles authentication, parameter binding and server errors. A separate Rust SQL stack would add a runtime and a second dependency graph. Keep the database package in charge of statements and connection leases. The engine handles opaque requests, prepared statement lookup and result packing on worker threads. Keep one connection for every operation in a transaction, including its advisory locks and durable events. The experiment does not interpret permissions or replace the final live check. Exclude it from distribution and from the default build.

## Live routing (RT1)

The optional native experiment maps opaque recipient keys to local socket slots. A second map supports rebinding and removal. Return a sorted, deduplicated typed array for the entire list in one call. The host owns the connection objects and both authorization and delivery. Each live process has an independent index. Unhinted broadcasts use the existing route.

With the optional `route_bounded` export, the host passes half the number of open connections as the candidate budget. Rust checks bucket sizes before copying. A zero pointer discards partial results and selects the ordinary Node scan. Overlapping patterns can trigger this fallback early without affecting correctness. Older artifacts retain the unbounded interface. Both paths run the same final checks.

The live hub owns the [TypeScript adapter](../platform/server-core/src/events/live-router.ts). One Wasm instance per hub indexes opaque local numbers under workspace and subscription keys. The host writes a key into the region returned by `reserve`, calls `subscribe`, `unsubscribe` or `route`, and consumes the returned numbers synchronously before memory can grow again. No identity, grant, payload or network crosses this interface. Overlapping exact, dotted prefix and global matches yield each number once. The last unsubscribe removes the key. See [decision 0101](../docs/decisions/0101-chat-live-delivery.md).

### HTTP connections (RT1, N5, discuss)

Mail terminates its own TLS and chooses its own router. The shared [connection driver](network/src/lib.rs)
adapts the stream to Hyper, runs the service and observes shutdown. Each process owns its listener, its
connection limit, its drain deadline and any upgraded sockets. A transport change cannot introduce a
second source of identity, authorization or history. See [the evaluation](../docs/decisions/0119-native-live-transport.md).

The parent confirms a canonical probe by its per-connection input serial after submitting the response. Any newer parent-bound text invalidates that confirmation, including when a client repeats a sequence number. The qualification gateway gives a probe bounded time to enter the shared parent pipe. It flushes consecutive control records together without crossing a receipt boundary. A full per-device queue still evicts only that device. Every end record reports which side closed or which deadline expired.

After the hub has sent the first application pong, the qualification gateway echoes canonical safe-integer probes at the socket. The initial round trip still passes through the parent. The fast path requires a parent pulse less than one second old. After another control request or a missed pulse the next probe goes through the hub again. All noncanonical requests, events, subscription state and policy stay with the parent. A diagnostic record follows the local write and reports elapsed microseconds, without a second response.
