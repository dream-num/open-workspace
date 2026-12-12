# Engines: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

## Media and speech

Settled by [decision 0015](../docs/decisions/0015-calls-meetings-and-minutes.md): mediasoup from npm, sherpa-onnx from npm for speech, each in an optional service under `services/` ([decision 0016](../docs/decisions/0016-heavy-work-optional-and-queued.md)). Neither is Rust and neither gets a directory here. A Rust implementation of `RtcProvider` is a later step of its own, evaluated like any engine.

## SR: Embedded search (SRC-001 to SRC-014)

1. Use Tantivy behind an asynchronous TypeScript API. Verify ranking, exact filters, stable cursors, change checkpoints and physical deletion with the native binding.
2. Build the native modules in the shared Cargo workspace and ship only the matching binary per platform.
3. Verify the integrated Knowledge provider with both databases and the reference workload (KNO-050).
4. Verify the Chat binding's literal matches, sequence cursors, redactions and restart behavior with the [native tests](search/index.test.ts) (CHAT-070).

## RT1 Portable live routing

1. Install the Rust target on the build machine with `rustup target add wasm32-unknown-unknown`. From the checkout run `cargo test --locked --manifest-path engines/live/Cargo.toml`, then `cargo build --locked --profile live --target wasm32-unknown-unknown --manifest-path engines/live/Cargo.toml`.
2. [CI](../.github/workflows/live-delivery.yml) uploads `engines/target/wasm32-unknown-unknown/live/ows_live.wasm` once. Windows, macOS and Linux download the same artifact and test subscription isolation, wildcard overlap, memory growth and removal in Node 24.
3. Run the hub suite with `WORKSPACE_TEST_LIVE_ROUTER` pointing to that file and without it. Follow [installation](../docs/guides/installation.md#optional-live-routing) to opt in or roll back. The default installation has no Rust build step.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
