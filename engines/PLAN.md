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

Compare the native transport in [the RT1 qualification plan](../docs/decisions/0119-native-live-transport.md)
independently of the selector below. The single-machine install needs neither experiment.

1. Install the Rust target on the build machine with `rustup target add wasm32-unknown-unknown`. From the checkout run `cargo test --locked --manifest-path engines/live/Cargo.toml`, then `cargo build --locked --profile live --target wasm32-unknown-unknown --manifest-path engines/live/Cargo.toml`.
2. [CI](../.github/workflows/live-delivery.yml) uploads `engines/target/wasm32-unknown-unknown/live/ows_live.wasm` once. Windows, macOS and Linux download the same artifact and test subscription isolation, wildcard overlap, memory growth and removal in Node 24.
3. Compare sparse and dense candidates against the scan with [the routing probe](../tests/perf/chat-routing.mts). Exercise the bounded fallback after a partial match and reuse the same index after the fallback.
4. Run the hub suite with `WORKSPACE_TEST_LIVE_ROUTER` pointing to that file and without it. Follow [installation](../docs/guides/installation.md#optional-live-routing) to opt in or roll back. The default installation has no Rust build step.

For the separate native comparison, run `cargo build --manifest-path engines/Cargo.toml --locked --release -p ows-live --features native-bench`. Copy the resulting dynamic library to a temporary file ending in `.node`. Set `WORKSPACE_TEST_LIVE_NATIVE` to its absolute path. Run `node --experimental-strip-types --test platform/server-core/src/events/live-router.test.ts` and `node --experimental-strip-types tests/perf/chat-routing.mts`. The probe alternates the two implementations and verifies identical slots before reporting timings. The Windows x64 Node-API 8 release build measured 494,592 bytes. No platform package or production loader is enabled.

## RT1 Native PostgreSQL transport

1. On a test machine with libpq, run `cargo build --manifest-path engines/Cargo.toml --locked --release -p ows-live --features postgres-bench`. Copy the library outside the repository with a `.node` extension. On Windows x64, include the installed embedded PostgreSQL bin directory with libpq.dll and its dependencies in the test process search path. Other systems need the matching libpq development and runtime libraries. Only Windows x64 has been exercised.
2. Set `WORKSPACE_TEST_PG_NATIVE` to the absolute path of that trusted local artifact in an isolated process. Run `node --import ./platform/database/src/testing/native-client.mts --test --test-concurrency=1 platform/database/src/testing/native-client.test.ts platform/database/src/postgres/chat.test.ts`. Verify row conversion, rollback, retry keys, lock progress and publication with the [database plan](../platform/database/PLAN.md#rt1-writer-admission).
3. Run `node --test tests/perf/chat-company.mts` with the same fixture, pool budget and roles as the Node control. Confirm every peer reports native I/O. Leave `CHAT_PG_PREPARED` unset for ordinary parameterized queries. Repeat with `1` to test the bounded plan cache. Remove both variables for the Node control. The separate socket process in the measurements is a local experiment outside the package.
4. With the same driver and group size, compare the Node and native final statements. Check that native projection counts increase on the writing peers. Require an aborted transaction, an unexpected COMMIT tag and loss of the commit reply to fail closed. Use the original retry keys for reconciliation.
5. Keep the test build out of installers. Review platform linkage, cancellation, TLS, promotion, mixed versions, overload and capacity before proposing a production adapter.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
