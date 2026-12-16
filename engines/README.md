# Engines

What costs performance, written in Rust and kept behind TypeScript interfaces.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | [SR](../docs/roadmap.md), embedded Knowledge search, and [RT1](../modules/chat/PLAN.md#rt1-live-delivery), live routing |
| Decision | [0006](../docs/decisions/0006-chat-and-meet-built-here.md), which lists the candidates; [0015](../docs/decisions/0015-calls-meetings-and-minutes.md), which records two engines that are not Rust; [0001](../docs/decisions/0001-stack.md) |
| Depends on | Nothing in the repository |
| Today | Knowledge uses the [Tantivy binding](search/index.ts) for keyword ranking (SRC-001 to SRC-009, SRC-012, SRC-014). Search nodes can use the same binding for [literal Chat search](#chat-search-capacity) (CHAT-070). The optional [live index](live/src/lib.rs) builds as portable WebAssembly without third-party crates. A separate [Node-API experiment](PLAN.md#rt1-portable-live-routing) reuses the workspace's MIT-licensed bindings for local recipient selection. It is excluded from the default build. |

## Owns

The [network crate](network/src/lib.rs) shares the HTTP connection lifecycle with the native
Mail service. The [RT1 transport comparison](../docs/decisions/0119-native-live-transport.md)
keeps the normal API listener and its authorization service as the reference.

- One directory per engine, each a Rust project of its own
- How engines are built, tested and shipped with the server

## Offers to others

- A process or a library with a narrow interface, used by exactly one module through a provider

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Media and speech | Evaluated in [decision 0015](../docs/decisions/0015-calls-meetings-and-minutes.md): mediasoup and sherpa-onnx come from npm with prebuilt binaries and run in the optional services `services/media` and `services/speech` ([decision 0016](../docs/decisions/0016-heavy-work-optional-and-queued.md)), not here. A Rust provider of media may come later, as an optional service too | done |
| Search | Shared Cargo workspace, per-platform Node bindings and native tests | done for Phase 1 |
| RT1 | [Build and test](PLAN.md#rt1-portable-live-routing) one portable subscription index with a dense audience fallback | done |
| Later | Engines for transcoding and the isolated runtime for Workspace Script, each when its module asks for it | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Build and verify

Prebuilt bindings require Node 24 and no compiler. To work on the native code, use Rust 1.90 or later and run `pnpm build:engines` and `pnpm test:engines` from the repository root. In `engines/`, run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked` and `cargo deny check licenses advisories`. The release binding for Windows x64 measured 5,523,968 bytes before compression.

Run `node --experimental-strip-types --test scripts/knowledge-tantivy-10m.ts` for the selective-access benchmark. On Windows x64, 10 million indexed passages with 10,000 readable passages yielded 1.61 ms P95 for native top 50 and 18.14 ms for the authorized API. The [workload and limits](../modules/knowledge/README.md#local-keyword-search) explain how the corpus is constructed.

### RT1 database experiment

The optional `postgres-bench` feature of `ows-live` uses the local PostgreSQL client library for isolated [Chat comparisons](../tests/perf/chat-live.md). It is excluded from release artifacts. See [build and test instructions](PLAN.md#rt1-native-postgresql-transport).

### Chat search capacity

Run [Chat search capacity](../.github/workflows/chat-search-capacity.yml) with `extended` enabled to compare PostgreSQL with `pg_trgm`, the generic Tantivy adapter and the dedicated [Chat index](search/src/chat.rs). The standard native build includes this index. Older runners can still pass `--features chat-bench`. The [Chat replica](../modules/chat/server/search-replica.ts) follows committed provider events. Chat reads the messages and checks current membership, edits, recalls and expiry.

The jobs restore the same synthetic snapshot of 100 rooms with 200,000 messages each. All three use an index on edited event IDs. The [driver](../scripts/chat-search-bench/run.ts) checks ordered pages through authenticated HTTP and measures 64 first-page requests per query, scope and concurrency level. It also races searches with edits, recalls and revocation, and compares paced sends with and without eight searchers.

Read `measurement` records for latency and throughput. Phase percentiles describe separate distributions. The PostgreSQL counters include background work and count block I/O, excluding reads served from memory. For a short miss, `incomplete` records identify partial samples. PostgreSQL limits individual application statements and the generic adapter checks elapsed time between pages without hits. The dedicated index looks up short tokens directly. These controls bound expensive scans in different ways, so a partial sample has no comparable P95.

The build discovers each package with an `openWorkspace.engine` declaration. The [matrix](../.github/workflows/rust-engines.yml) builds glibc Linux x64 and arm64, musl Linux x64, macOS x64 and arm64, and Windows x64. The npm server uses platform-specific optional dependencies. Offline installers stage their matching module, and the container builds against Debian's glibc. From a checkout, `pnpm engines:fetch` verifies the release digest before populating the local cache. Unreleased revisions can build locally. Keep generated binaries out of Git.

Before publishing another version of a binding, bump its package version in the engine's `package.json`. The generated platform packages and the server's optional dependencies take that version from the same manifest. npm cannot replace a published version.

## Rules here

- See [AGENTS.md](AGENTS.md)
