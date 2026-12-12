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

## One conversation with 10,000 connected members

This development probe uses the built-in chat backend, a PostgreSQL 15 database and one Windows host (Intel Core i7-13700H, 32 GB, Node 24.14.1). The load generator runs in its own process. Every trial starts fresh API processes and restores the same conversation, history and 10,000 distinct member identities. Every member opens an authenticated WebSocket and subscribes to message creation. An additional nonmember on each API subscribes to the same event. Measurement starts after all subscriptions are active and all members have received a warm-up message.

One API uses the in-memory bus and a 30-connection database pool. Two APIs share one Redis 7.2 broker on loopback, split the 30 database connections equally and hold 5,000 member sockets each. Sends alternate between the two APIs. One embedded worker runs in both configurations. The broker is used for cross-process events. This trial covers two processes sharing a host and a single Redis server.

The client measures HTTP launch to receipt on each distinct member WebSocket. It also counts messages delivered to **every** member. The 1/s trial sends for 120 seconds. The 100/s trial schedules for 60 seconds and permits 32 outstanding HTTP requests and 256 messages awaiting full delivery. A saturated generator skips the offered send and records it. Each trial allows a further 90 seconds to drain. Receipt coverage uses the messages actually posted. Admission is reported separately so a saturated run cannot appear to have sustained the offered rate. A percentile over received messages alone can hide disconnected readers.

The experimental Windows Rust writer accepts only sockets that passed the same Node resource check. It groups authorized recipients of an identical frame within a microtask, looks up loopback handles on the current libuv loop and calls `uv_try_write`. Node handles incomplete writes. A JavaScript control constructs the same shared frame and batch and calls the ordinary socket writer. All measurements use plaintext loopback. The production install continues to use the TypeScript transport.

### One send per second for two minutes

Each arm acknowledged all 120 POSTs and expected 1,200,000 unique receipts. CPU is mean API process CPU during the sending interval, in fully occupied cores. RSS is the peak API working set during that interval, summed across simultaneous samples for two processes. The database, broker and driver are measured separately. The p95 column shows launch-to-receipt time. An incomplete arm shows only the observed p95 of the recipients that arrived by cutoff.

| Writer | APIs | Mean cores | Peak RSS, GiB | Receipts at stop | Receipts by cutoff | Messages received by all | Push p95 | Resets |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| Original Node | 1 | 1.00 | 2.32 | 210,000 | 430,000 | 43/120 | incomplete (167.67 s observed) | 0 |
| Optimized Node | 1 | 0.60 | 1.77 | 1,200,000 | 1,200,000 | 120/120 | 0.56 s | 0 |
| Optimized Node + Redis | 2 | 0.88 | 1.97 | 1,200,000 | 1,200,000 | 120/120 | 0.49 s | 0 |
| JavaScript shared frames | 1 | 0.63 | 1.87 | 1,200,000 | 1,200,000 | 120/120 | 0.86 s | 0 |
| Rust writer | 1 | 0.98 | 1.52 | 582,824 | 886,354 | 19/120 | incomplete (89.08 s observed) | 3,345 |
| Rust writer + Redis | 2 | 1.52 | 1.84 | 191,379 | 191,379 | 0/120 | incomplete (56.92 s observed) | 9,683 |

The two Node APIs delivered all 600,000 cross-node receipts. HTTP acknowledgement p95 was 120 ms with one and 150 ms with two. For one Node API, the first member's receipt had p95 230 ms. The sampled final read decision had p95 at most 500 ms, and the connection's delivery queue wait had p95 at most 10 ms. PostgreSQL averaged 0.30 cores during input and 0.02 lock-waiting backends over the observation period. The two-API configuration used 0.36 PostgreSQL cores and 0.002 Redis cores during input.

The two Rust APIs made 21,624 native batches to deliver 191,379 received frames during input. Each batch walked the current process's libuv handles. At cutoff, 6,670 readers had reset while waiting for authorization and 3,013 had exceeded their pending delivery limit. No Node write fallback was recorded in either Rust arm. A single-API pilot on an earlier revision did reach all 1,200,000 receipts with the Rust writer at 700 ms p95. The isolated final run did not reproduce that result. Each final arm ran once. Median host CPU during the optimized steady arms ranged from 24% to 32%, and was 59% in the original implementation's arm.

### One hundred offered sends per second for one minute

The schedule offered 6,000 messages per arm, or 60 million potential member receipts. Every posted message received an HTTP acknowledgement. The admitted column shows how much of that schedule actually reached the server. The client counts only unique receipts of those messages. Across all ten isolated trials there were zero duplicate or nonmember receipts.

| Writer | APIs | Admitted / 6,000 | Mean cores | Peak RSS, GiB | Receipts at stop | Receipts by cutoff (% of admitted) | Messages received by all | Push p95 | Resets |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: |
| Optimized Node | 1 | 182 | 1.06 | 1.90 | 1,419,695 | 1,820,000 (100%) | 182/182 | 21.08 s | 0 |
| Optimized Node + Redis | 2 | 282 | 2.07 | 2.81 | 2,198,710 | 2,801,010 (99.33%) | 195/282 | incomplete (22.56 s observed) | 248 |
| Rust writer | 1 | 89 | 1.01 | 1.06 | 342,128 | 772,464 (86.79%) | 7/89 | incomplete (84.78 s observed) | 1,937 |
| Rust writer + Redis | 2 | 272 | 1.93 | 2.69 | 1,870,969 | 2,163,541 (79.54%) | 79/272 | incomplete (25.80 s observed) | 3,144 |

One Node API acknowledged 150 messages before input stopped. It drained the 182 admitted messages in another 11.1 s. HTTP acknowledgement p95 was 15.73 s and the first member's receipt had p95 15.72 s. The sampled per-recipient read decision had p95 at most 500 ms, while queued delivery work had p95 at most 10 s. An average of 2.89 PostgreSQL backends waited for locks over input and drain. These overlapping measurements describe separate stages of the same requests.

Two Node APIs acknowledged 250 messages before input stopped. They delivered 1,400,360 of the 1,410,000 expected cross-node receipts by cutoff. All 248 resets came from the pending delivery limit. PostgreSQL used 0.92 cores and Redis used 0.003 cores during input. Across concurrent database sessions, advisory transaction lock statements accumulated 419 s of database execution time during the phase. Both API processes together delivered 4.67% of the original 60 million offered receipts. This configuration increases delivered volume and still falls short of the 100/s release target.

Use the TypeScript writer for this workload. Qualifying a group-size recommendation for a deployment also needs its target message rate, number of simultaneously connected readers, network and latency objective. The writer experiment covers only Windows loopback TCP and the final socket-write stage.

## Release gate

Run the reference deployment with deep history, page insertion, notification, second-device reads and membership revocation as specified in the [plan](../../modules/chat/PLAN.md#rt1-live-delivery). Sample pool occupancy and PostgreSQL lock waits separately from the local wait queue. Repeat with two API machines, stop one, break the Redis subscription and check ordered recovery or reset. Compare a single hot room with many busy rooms before changing the remaining organization-wide commit order.
