# Engines

What costs performance, written in Rust and kept behind TypeScript interfaces.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | [SR](../docs/roadmap.md), embedded Knowledge search |
| Decision | [0006](../docs/decisions/0006-chat-and-meet-built-here.md), which lists the candidates; [0015](../docs/decisions/0015-calls-meetings-and-minutes.md), which records two engines that are not Rust; [0001](../docs/decisions/0001-stack.md) |
| Depends on | Nothing in the repository |
| Today | Knowledge can use the [Tantivy binding](search/index.ts) on the server for keyword ranking (SRC-001 to SRC-009, SRC-012, SRC-014). |

## Owns

- One directory per engine, each a Rust project of its own
- How engines are built, tested and shipped with the server

## Offers to others

- A process or a library with a narrow interface, used by exactly one module through a provider

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| Media and speech | Evaluated in [decision 0015](../docs/decisions/0015-calls-meetings-and-minutes.md): mediasoup and sherpa-onnx come from npm with prebuilt binaries and run in the optional services `services/media` and `services/speech` ([decision 0016](../docs/decisions/0016-heavy-work-optional-and-queued.md)), not here. A Rust provider of media may come later, as an optional service too | done |
| Search | Shared Cargo workspace, per-platform Node bindings and native tests | in progress |
| Later | Engines for transcoding, for delivering messages, and the isolated runtime for Workspace Script, each when its module asks for it | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Build and verify

Prebuilt bindings require Node 24 and no compiler. To work on the native code, use Rust 1.90 or later and run `pnpm build:engines` and `pnpm test:engines` from the repository root. In `engines/`, run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked` and `cargo deny check licenses advisories`. The release binding for Windows x64 measured 5,516,800 bytes before compression.

## Rules here

- See [AGENTS.md](AGENTS.md)
