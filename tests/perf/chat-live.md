# RT1 built-in Chat measurements

On 2026-12-12 a Windows development machine ran Node 24.14.1 and a disposable PostgreSQL 15.20 in WSL, with 30 application pool slots. This is a short diagnostic run for [RT1](../../modules/chat/PLAN.md#rt1-live-delivery). [CAT-27](chat-deployment.md) remains open.

## Send and receipt

The [probe](chat-builtin.mts) creates 1,000 accounts and two 500-member spaces. Each active reader has its own authenticated WebSocket. A warm-up message must reach every reader before measurement. The generator sends plain text through HTTP at a requested 100/s for 3 seconds. Throughput includes the time to drain all requests. Latencies start at actual request launch and end at the HTTP response or the corresponding live event. They exclude reading the body and rendering it. Every row has 300 successful sends and all expected receipts, zero duplicates and zero wrong-room events.

| Readers per space | Revision | Confirmed/s | Send p95, ms | Live p95, ms | Receipts |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Base A | 70.2 | 1174 | 2510 | 300 |
| 1 | RT1 A | 60.0 | 2008 | 2358 | 300 |
| 1 | Base B | 61.6 | 1687 | 3073 | 300 |
| 1 | RT1 B, concurrent local verification | 38.2 | 4720 | 5232 | 300 |
| 8 | Base A | 54.7 | 2160 | 4683 | 2400 |
| 8 | RT1 A | 52.7 | 2631 | 2919 | 2400 |
| 8 | Base B | 57.7 | 1731 | 4641 | 2400 |
| 8 | RT1 B | 50.8 | 2902 | 3165 | 2400 |

These paired development runs used the original sources from `6e938b567` and the implementation with four local writer slots per organization before the final tab-close and authorization scheduling fixes. The live router was off. With eight readers per room, receipt p95 fell by 32–38% and HTTP acknowledgement was slower in both pairs. A single reader showed substantial variation. No overall throughput improvement is established. At this rate the queue grows and both the 100/s and one-second objectives remain unmet.

To repeat, use the same probe on each revision and run `node --test tests/perf/chat-builtin.mts` alone. Set `WORKSPACE_TEST_DATABASE_URL` to a disposable PostgreSQL server with permission to create databases. Omit it for SQLite. Set `CHAT_LOAD_PEOPLE=1000`, `CHAT_LOAD_READERS=8` per room, `CHAT_LOAD_RATE=100` and `CHAT_LOAD_SECONDS=3` for the table. Repeat with 1 reader, then use 20, 50 and 100/s for 10 seconds each. Run on an idle reference host, alternate revisions and retain all errors and late samples. A timeout or missing receipt fails the probe.

## Deployment retest after the live fixes

Retested on `5c9580aaf` using `node --test tests/perf/chat-builtin.mts` on the same host after stopping local verification. The first three rows use 1,000 active WebSockets across two 500-member spaces. The last three use 1,000 members with 16 WebSockets in all. Each case was run once. The load generator and server share a process. These numbers are sensitive to machine load.

| Readers per space | Router | Offered/s × seconds | Confirmed/s | HTTP p95 | Live p95 | Receipts |
| ---: | --- | --- | ---: | ---: | ---: | ---: |
| 500 | Base `6e938b567` | 20 × 3 | 5.6 | 9.08 s | incomplete | 17,500 / 30,000 |
| 500 | Default scan | 20 × 3 | 10.2 | 3.28 s | 3.44 s | 30,000 / 30,000 |
| 500 | Rust | 20 × 3 | 10.2 | 2.92 s | 3.91 s | 30,000 / 30,000 |
| 8 | Rust | 20 × 10 | 20.0 | 0.05 s | 0.42 s | 1,600 / 1,600 |
| 8 | Rust | 50 × 10 | 48.6 | 0.93 s | 1.52 s | 4,000 / 4,000 |
| 8 | Rust | 100 × 10 | 60.3 | 6.58 s | 6.80 s | 8,000 / 8,000 |

Only the original implementation missed the observation deadline. None of the candidate runs had missing, duplicate or wrong-room deliveries. Both routing modes had similar confirmed rates with every member connected. No stable Rust benefit in dense rooms is established.

For the three fully connected rows, set `CHAT_LOAD_READERS=500`, `CHAT_LOAD_RATE=20` and `CHAT_LOAD_SECONDS=3`. For the other three set `CHAT_LOAD_READERS=8`, `CHAT_LOAD_SECONDS=10` and the listed rate. Set `WORKSPACE_LIVE_ROUTER` only for the Rust rows. The base was run with the same probe against unchanged sources. A concurrent verification run had a material effect on timings. At 1,000 active connections it took the default scan 14.00 s and Rust 8.73 s at p95, with only 15,460 of the original server's 30,000 receipts observed by the deadline. Avoid ranking the routing modes from these samples.

## Routing alone

Run `node tests/perf/chat-routing.mts` with `WORKSPACE_TEST_LIVE_ROUTER` set to the [built artifact](../../engines/PLAN.md#rt1-portable-live-routing). Each path checks the same set of peers before 20 warm-ups and 200 alternating measurements. This isolates candidate selection and final pattern matching. It excludes access, network, storage and JSON encoding.

| Matching out of 10,000 | Scan median, ms | Rust and Wasm median, ms |
| ---: | ---: | ---: |
| 100 | 0.204 | 0.010 |
| 500 | 0.248 | 0.042 |
| 10,000 | 0.341 | 0.602 |

Sparse subscriptions benefit. Returning every connection across the Wasm boundary costs more than scanning. Leave the index disabled for a dense room unless the actual workload demonstrates a gain.

## Release gate

Run the reference deployment with deep history, page insertion, notification, second-device reads and membership revocation as specified in the [plan](../../modules/chat/PLAN.md#rt1-live-delivery). Sample pool occupancy and PostgreSQL lock waits separately from the local wait queue. Repeat with two API machines, stop one, break the Redis subscription and check ordered recovery or reset. Compare a single hot room with many busy rooms before changing the remaining organization-wide commit order.
