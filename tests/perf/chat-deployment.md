# CAT-27 local deployment measurement

The first 2026-11-23 handoff run missed the one-second timeline requirement and nine of ten notification samples exceeded five seconds. The [latest three-page release measurements](#three-open-pages-on-the-refreshed-product) include a passing SQLite run and a repeat outside the deadline.

The runs used Node 24.22.3, SQLite, the embedded workspace worker, Tuwunel 2.0.0, and one Chromium tab on the same shared Linux machine. Each run started with fresh workspace and provider databases. The workspace included 1,000 people divided into two 500-member spaces. An independent worker scheduled 1,000 authenticated HTTP sends over ten seconds. Each person sent one message and mentioned one other member. The browser subscribed to the first space through its normal Chat route.

| Measurement | Before notification projection change | Check pause state for eligible recipients only |
| --- | ---: | ---: |
| Send attempts per second | 99.99 | 100.01 |
| HTTP request bodies flushed per second | 52.18 | 71.03 |
| Sends acknowledged | 1,000/1,000 | 1,000/1,000 |
| Sends acknowledged per second over the whole burst and drain | 28.14 | 35.97 |
| Send acknowledgement p95 | 25,024 ms | 17,486 ms |
| Messages inserted in the open timeline | 500/500 | 500/500 |
| Timeline insertions within one second | 49/500 | 83/500 |
| Open timeline delivery p95 | 27,186 ms | 19,567 ms |
| Mention notifications visible through recipient API within five seconds | 1/10 | 1/10 |
| Slowest sampled notification | 25,433 ms | 17,948 ms |
| Read position visible through second session after burst | 36 ms | 20 ms |
| Removed member denied when locating message after burst | 48 ms | 42 ms |

Time starts when the client submits each request. The HTTP flush rate measures writes to client sockets, and the acknowledgement rate includes the time to drain the backlog. Notification polling starts during the burst, once for each second's sampled mention, at 250 ms intervals. Read position and removal were probed once after the burst. The 100,000-message SQL pagination benchmark runs separately. Full provider-backed paging, read and removal propagation on open devices during load, and an identified release machine remain to be measured.

Reproduce with the two commands in `chat-deployment.mts` and a built client. The test exits unsuccessfully when the measured latency exceeds the requirement. A six-user harness check with three people per space and six sends at two per second observed all three messages on the open page within 50 ms.

Both columns used the same assembled M1 server source tree, `51c7d9be6fc452377b892107becf1f7a7abd7c15`, before applying the isolated projection change in the second column. The before/after Git blobs for `projection.ts` were `db5d260b563afa004cfe4c4fc60269330d055545` and `7266e1675b79934855a297d7f44d59a5e64eeec5`. For `rules.ts` they were `03ba45f3868edb9ed74a51bcc71f742139937c71` and `42a6f993dc9afc64762f420bf791a71ac80219fc`. Both used the CI client built at `38d76b3f87fc77624f5a5e6f5d2f252aaa57855c`; its `Chat-ZG7y7KDF.js` had SHA-256 `7e739fd9013ecd9b05fd8109bfd6ed06d5f82ab49ccc19fbaf89969c5a98ac6f`. Each sender had logged in and joined their Matrix room before the timed burst.

## Integrated candidate 3209a187

The API and tests used PR #138 commit `3209a187312811a28967c8a65a395e5ace493d05`, tree `1100ba3e528726d65468869edc43068cc74c09dd`. The client came from Verify run `45057843707`, artifact `14768495878`, ZIP SHA-256 `3ef1d91c78bfbe5fb9bb81f5d611b51162c220d151224d473e2769e3bf247788`. This includes the bulk roster lookup and coalesced browser reads. Each column below is a separate fresh deployment with the same people, room sizes and ten-second send schedule as above. The deep-history seeder was paused for both runs.

| Measurement | One open timeline | With two more open pages for read and removal |
| --- | ---: | ---: |
| Send attempts / second | 99.97 | 100.00 |
| HTTP request bodies flushed / second | 100.04 | 100.07 |
| Sends acknowledged | 1,000/1,000 | 1,000/1,000 |
| Sends acknowledged / second over burst and drain | 56.33 | 47.92 |
| Send acknowledgement p95 | 10,687 ms | 11,196 ms |
| Timeline insertions within 1 s | 110/500 | 91/500 |
| Timeline insertion p95 | 11,623 ms | 12,427 ms |
| Mention notifications visible via recipient API within 5 s | 2/10 | 1/10 |
| Slowest sampled mention notification | 10,990 ms | 13,533 ms |
| Post-burst read through second session | 13 ms | 16 ms |
| Post-burst removal to denied lookup | 60 ms | 60 ms |

Both timelines inserted all 500 messages. With `CHAT_LOAD_DEVICE_PROBE=1`, the generator also marked a message read and removed a member of a separate three-person space 5,000 ms into the burst. The read badge on the second session's open Chat page cleared after 11,126 ms. The removed member's open page showed the restricted state after 11,063 ms. The service confirmed both state changes. The measured times exceed CHAT-120 and CHAT-121. Notification sampling measures the recipient API. The local headless Chromium did not grant native desktop notification permission.

## Narrow membership reads

On the same client artifact, a candidate based on the preceding commit used projected-member selection and an active-role-only lookup (combined source tree `e00e8245dd5775dcf115c572a40e3f777a1251a8`). Both runs acknowledged all 1,000 sends and inserted all 500 messages in the open timeline. The single-page run completed 84.08 sends/s; 145 timeline insertions were within 1 s and p95 was 4,514 ms. All ten notification samples were visible within 5 s. With the two additional open pages, throughput was 69.84 sends/s, 131 insertions were within 1 s, timeline p95 was 10,486 ms, and six of ten notifications appeared within 5 s. The read badge cleared in 182 ms and the removed member's page changed in 623 ms after actions halfway through the burst. CHAT-120 remains open.

## Full Matrix-backed history

A separate test on the integrated 3209a187 server and its verified CI client read a two-person space containing 100,000 indexed, non-notice messages. Fixture preparation sent every body to the released Tuwunel and indexed its real event ID in SQLite. Timed reads used the normal Chat browser route and authenticated HTTP capability, with the worker off and no concurrent send burst.

The browser took 1,741 ms from navigation to insertion of the newest message. Loading three earlier pages of 50 messages took 263, 262 and 367 ms. The HTTP reader then verified all 100,000 message bodies in order over 2,000 pages of 50; page p95 was 54.23 ms and the maximum was 450.60 ms. The newest pages had already been opened by the browser. The release probe is `tests/perf/chat-deep-history.mts`; its header describes fixture preparation and resuming a long run.

### Selective pre-transaction roles

An independently reviewed third change reads only the expected recipients' roles for ordinary space messages. A new recipient detected under the write lock triggers a retry with the full active-role snapshot. The combined application tree was `b1785e17f56cd3ef0f4c5290a27625f03941f436`, using the same `3209a187` release client and 1,000-user workload above.

| Measurement | One open page | Three open pages |
| --- | ---: | ---: |
| Confirmed sends | 1,000 / 1,000 | 1,000 / 1,000 |
| Completed sends per second | 84.39 | 76.74 |
| Timeline messages seen within one second | 70 / 500 | 110 / 500 |
| Timeline insertion p95 | 3,429 ms | 4,472 ms |
| Notification samples within five seconds | 10 / 10 | 10 / 10 |
| Request launch to provider confirmation p95 | 1,910 ms | 2,788 ms |
| Provider confirmation to HTTP acknowledgement p95 | 4 ms | 5 ms |
| Provider confirmation to timeline insertion p95 | 1,555 ms | 1,705 ms |

The read badge and removed member's open page updated in 63 ms and 194 ms during the three-page run. All 500 messages reached the timeline. CHAT-120 and the 100-completed-sends/second workload are still open. A separate instrumented single-page run matched 1,000 request IDs. At p95, launch to Workspace HTTP ingress took 306 ms, ingress to creation of the Matrix PUT took 2 ms, and Matrix request creation to response headers took 3,336 ms. The last interval includes socket scheduling, transport and homeserver processing.

## Combined release fixture and transport controls

The candidate layered selective role prefetch onto the other membership projection changes (source tree `b1785e17f56cd3ef0f4c5290a27625f03941f436`). The client was the verified 3209a187 artifact. The combined fixture copied the stopped 100,000-message Tuwunel and SQLite history, granted full history to 498 further members through Chat, added a second 500-person space, and drained fixture outbox work before timing the ten-second burst. Three Chromium pages observed the timeline, read badge and removal.

| Measurement | Combined fixture, ordinary run |
| --- | ---: |
| Send scheduling / socket writes per second | 100.00 / 21.88 |
| Sends acknowledged | 1,000/1,000 |
| Acknowledgements per second through drain | 12.87 |
| All timeline insertions / insertions within 1 s | 500/500 / 9/500 |
| Open timeline p95 | 69,315 ms |
| Notifications visible via recipient API within 5 s | 0/10 |
| Second page read badge / removed member's restricted page | 38,803 / 40,124 ms |

In a separate diagnostic run, 1,000 application sends correlated across Node's inbound HTTP and outgoing Matrix HTTP channels. Launch to workspace ingress p95 was 72,945 ms, ingress to Matrix PUT creation 2 ms, creation to socket write 279 ms, and write to response headers 1,375 ms. The workspace SQLite unread summary was invoked 511 times and consumed 64.269 s in an 88.69 s measured window. Earlier columns' fresh-room results cannot substitute for this combined test.

The direct controls used the released Tuwunel and the same 1,000 already signed-in synthetic senders, two real 500-person rooms and message payloads. Each used a fresh copy; the application server and SDK were absent from the timed requests. The shared Linux machine reported 9 logical CPUs and 10,451,427,328 bytes of RAM; Node was v24.22.3. In the empty-room control, actual native HTTP writes to response headers took 763 ms median and 1,143 ms p95, 1,000 sends succeeded, and the homeserver consumed 21.70 CPU seconds. In the deep-room control, those figures were 156/350 ms, 1,000 successes and 20.50 CPU seconds. Each is a single run. Use `tests/perf/chat-provider-rate.mts` for transport controls and `CHAT_LOAD_HISTORY_DIR` with the deployment probe for combined acceptance.

On the same 100,000-message fixture, an independently checked unread-query change added migration 112 and started main and thread counts from the reader's high-water mark. It indexed active broadcasts separately from explicit mentions. The two formulas returned identical counts for 120 independently generated user snapshots. All three repository implementations passed their contracts. The application source for the first combined load run with this change was Git tree `0e4a7faeac99e1da9840789a8ac53952ffee20a0`.

The generator wrote 100.08 requests/s to sockets. All 1,000 sends were confirmed, averaging 64.52 completions/s. The browser displayed 500/500 and 89 within one second; timeline p95 was 10.878s. Two of ten notification samples met five seconds. The second page's read badge took 8.661s and the removed member's open page took 8.643s. These results improve the combined fixture from 12.87 completions/s but still miss its release targets.

A separate sequential control compared the officially released x86-64 and x86-64-v3 Tuwunel 2.0.0 executables on copies of the deep fixture. Each confirmed 1,000/1,000 at a target of 100/s. The x86-64 build completed 91.99/s and the v3 build 98.06/s. Socket write to response headers measured 587/962 ms and 50/180 ms at median/p95 respectively. The v3 asset SHA-256 was `e9041222f163393b45a269cbd1d92a100f466764aed29abc584e5c202cb3ec62`. These single native HTTP runs leave the Workspace release gate open.

With migration 112 in an instrumented three-page repeat, the unread summary took 60 ms across 228 calls during a 15.15-second main-thread capture. Reading complete Chat membership rows took 774 ms, organization profiles 687 ms and active roles 592 ms. The following revision limits profile reads to the visible participants and latest sender in each conversation preview while checking the whole roster's organization roles. Separately, the Chromium renderer profile attributed 11.048 seconds of self time to language fallback calculation. The client now reuses the fallback chain for consecutive lookups with the same interface and organization languages. Both changes passed scoped independent review.

## Release candidate 80029404

M1 merge `4455a5da` and the measured [#158 candidate](https://github.com/dream-num/open-workspace/pull/158) have the same tree, `0778abcf4cf25d4f9c11577d2a99c648e4cea9a6`. [Ordinary CI passed](https://github.com/dream-num/open-workspace/actions/runs/45067067921). Both combined runs below missed CHAT-120 delivery. [CAT-27](../../docs/requirements-chat.md#4-non-functional-requirements) specifies users, room size, history, rate and deadlines. No CPU, RAM or host minimum is specified.

The [qualification workflow and commands](https://github.com/dream-num/open-workspace/blob/bbcad79bba143dcc1c1b52534e23bc1c5908d4d1/.github/workflows/m1-cat27-qualification.yml) pin the release client, API, test probe and Tuwunel 2.0.0 binary. After all 100,000 message bodies are checked in order, the stores are stopped and copied. The burst uses 1,000 synthetic people, two spaces of 500, the release API with embedded worker, and three open browser pages. Each acknowledged send is matched to its Matrix response. The actual timeline must insert at least 475 of its 500 expected messages within one second.

| Combined measurement | Hosted v1 | Shared host, v3 |
| --- | ---: | ---: |
| HTTP request bodies flushed per second | 100.03 | 100.07 |
| Sends acknowledged / scheduled | 1,000 / 1,000 | 1,000 / 1,000 |
| Completions per second including drain | 48.81 | 83.73 |
| Open timeline within one second / eventually visible | 46 / 500 | 230 / 500 |
| Open timeline p95 | 10,262 ms | 2,022 ms |
| Notifications within five seconds / sampled | 5 / 10 | 10 / 10 |
| Slowest notification | 9,799 ms | 1,817 ms |
| Other page read update / removal | 106 / 182 ms | 139 / 35 ms |
| Workspace ingress to Matrix PUT creation p95 | 4 ms | 1 ms |
| Matrix socket write to response headers p95 | 10,042 ms | 1,796 ms |
| Provider timestamp to timeline insertion p95 | 173 ms | 136 ms |

The [hosted run](https://github.com/dream-num/open-workspace/actions/runs/45067530505/job/137346925377) used Ubuntu 24.04, two Intel Xeon 6975P-C vCPUs, 7.6 GiB RAM and Chromium 145.0.7632.6. All 2,000 history pages of 50 messages were verified. API page p95 was 51 ms. The shared Linux host had nine logical AMD EPYC 9V74 CPUs, 9.7 GiB RAM and Chromium 153.0.8010.0. Immediately before that run CPU idle averaged 89% over five seconds, with 4.74 GiB available. During it at least 2.28 GiB remained available and one-minute load peaked at 5.03. Both used Node 24.22.3, libsql 0.5.29, the default homeserver cache and the same release client.

### Binary and cache controls

The [Tuwunel release guide](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/docs/deploying.md) recommends the highest binary the CPU supports. V1 targets baseline x86-64. V3 requires an x86-64-v3 CPU. On the tested AMD host glibc's loader reported v3 support, including AVX2, BMI1/2, FMA and SSE4.2. Compressed release SHA-256 values are `1e4df9d39b6a62d4c98fd8732c57525b03e4c61654df1d2b7cfb61da9af97a0d` (v1) and `e9041222f163393b45a269cbd1d92a100f466764aed29abc584e5c202cb3ec62` (v3).

Native controls used `tests/perf/chat-provider-rate.mts`, a fresh copy of the same stopped fixture per run, and two full rooms. Tuwunel was bound to logical CPUs 7–8 and the generator to CPU 6. Every run acknowledged 1,000 requests at a target of 100/s. Cache is the official `[global.cache] capacity_modifier`.

| Run order | Binary | Cache | Socket write to headers p95 | Completed/s |
| ---: | --- | ---: | ---: | ---: |
| 1 | v1 | 1 | 630 ms | 94.84 |
| 2 | v3 | 1 | 179 ms | 99.93 |
| 3 | v3 | 2 | 2,538 ms | 75.23 |
| 4 | v3 | 2 | 749 ms | 93.60 |
| 5 | v3 | 1 | 2,777 ms | 77.39 |
| 6 | v1 | 1 | 7,958 ms | 50.60 |

Competing load varied. The first pair had over 4 GiB available throughout. The last run reached 1.36 GiB available and one-minute load 9.14. The cache increase gave no repeatable benefit. The largest measured end-to-end interval in both combined runs was inside the outbound homeserver request.

To reproduce the combined v3 run, use the qualification workflow's settings and stopped copies. Set `database_path` in the copied homeserver config to `$run/matrix/tuwunel/database`, start the verified v3 executable with `taskset -c 7,8 "$tuwunel" --config "$run/matrix/tuwunel/tuwunel.toml"`, and invoke the same deployment test under `taskset -c 0-5`. The release API, browser and generator inherit that mask. The uncompressed v3 binary SHA-256 was `6fe97b4bf6b1449af05f4aa2f078ae7e2f42d6c41d29c09b96942d18f6972881`. The stopped SQLite copy used here was `5ad90aeaf1652371f7c4e08179a3d4ec1855485c5571eb38cdac2f6e98c41f91`. [The issue handoff includes additional traces and PostgreSQL observations](https://github.com/dream-num/open-workspace/issues/32#issuecomment-7085026930).

The provider API confirms a send with the homeserver's event ID. The measured socket write rate quantifies offered load. Confirmations through drain quantify completed work. The open-page and notification deadlines apply during the burst. The release's [RocksDB settings](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/core/config/rocksdb.rs) already assume SSD/NVMe, with hardware-accelerated checksums and CPU-scaled buffer sizing. Tuwunel also supports tuning write-buffer size and background compaction threads. Choosing either requires evidence of flush or compaction stalls. A next diagnostic on an isolated deployment is to sample its read-only [database statistics](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/admin/debug/database_stats.rs) during the failing burst and profile the release binary with its matching debug symbols. The [timeline append](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/service/rooms/timeline/append.rs) awaits [notification processing for room members](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/service/pusher/append.rs). A function-level profile would quantify that work.

### Locating time inside the homeserver

These controls use the preceding release build, SQLite seed and two real 500-person rooms. For each run, copy the stopped seed's two directories again. Enable the official homeserver console on the copy and configure `[global.rocksdb] stats_level = 3`. After the 1,000 senders have logged in, take the first snapshot immediately before the paced burst. Take the second after all 1,000 responses. Collect the following read-only properties at both points.

```text
debug database-stats rocksdb.cfstats
debug database-stats rocksdb.estimate-num-keys
```

For native thread CPU, take differences of the user and system ticks in `/proc/$pid/task/*/stat`, grouped by the corresponding `comm`. This host reports 100 ticks per second. The workload never changes notification rules or durability settings. The official v3 ELF build ID is `fbddb30b64615a66b6f8a8bbffc85caabda681f3`.

| Reserved homeserver CPUs | Confirmed | Completions/s including drain | Wire to headers p95 | Runtime worker CPU | RocksDB background CPU | Recorded column-family write stall count increase |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1,000 | 74.50 | 2,704 ms | 22.10 s | 1.52 s | 0 |
| 4 | 1,000 | 56.71 | 7,470 ms | 25.57 s | 1.10 s | 0 |

Both runs recorded an increase of 500,000 in `rocksdb.estimate-num-keys` for `useridcount_notification`. Across the 143 reported column families in the two-CPU run, that family accounted for about 0.045 GB of the 0.050 GB total reported flush increase. The counters round to 0.001 GB per family. Background compaction increased by 2.6 aggregate seconds across the families. Shared-host runtime-worker scheduler wait increased from 1.88 seconds in the two-CPU run to 7.43 seconds with four CPUs. These measurements give no basis for changing the production CPU allocation.

The pinned provider's send route awaits the timeline append while holding the room state lock. The timeline awaits the push service, which iterates over eligible local recipients and awaits each user's rule evaluation and notification work. The counters identify where recipient records accumulate. The thread measurements cover all the work on a thread. [Send route](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/api/client/send.rs#L92), [timeline append](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/service/rooms/timeline/append.rs#L245), [recipient loop](https://github.com/matrix-construct/tuwunel/blob/v2.0.0-assets/src/service/pusher/append.rs#L129).

To correlate each response with the event visible to a room member, add `CHAT_NATIVE_EVENT_TIMING=1` to the native control command above. The probe reads both room histories after the timed interval, matches the event IDs from the send responses and requires every confirmed event to be present. Client and provider use the same host clock. A fresh two-CPU run admitted 100.00/s and confirmed 1,000/1,000 at 80.04/s including drain. All 1,000 provider event timestamps matched. Wire to event origin measured 1,154 ms median and 2,338 ms p95. Event origin to response headers measured 16 ms median and 45 ms p95. Wire to response headers measured 1,176 ms median and 2,361 ms p95. Each percentile describes its own distribution. The provider assigns the event origin timestamp. The preceding interval includes time spent waiting to process the event.

A further two-CPU control changed only the official `runtime.stream.width_scale` setting and ran fresh seed copies in the order 0.5, 1.0, 0.5. The resulting p95 wire-to-header times were 8,389, 1,367 and 2,141 ms. The corresponding rates were 53.49, 87.95 and 76.13 completions/s. All runs confirmed every send and recorded the same 500,000 increase in the notification-key estimate. Host available memory at burst start ranged from 2.1 to 3.7 GiB. Keep the default stream width. The original three-page qualification and the CAT-27 timeline deficit remain open. [Issue #32 evidence](https://github.com/dream-num/open-workspace/issues/32#issuecomment-7086052427).

### Three open pages on the refreshed product

The Chat product at `fff713a8` includes its shared-storage and RTC integration. The client came from [Verify build 45072981722](https://github.com/dream-num/open-workspace/actions/runs/45072981722), artifact `14773679868`, SHA-256 `3345f1d39ef9fc786deb9de7e56819f4ae3a154687ce2287a8a54ceab88d2be2`. The build's merge commit `e1b98c9f` has zero file differences from the product at `4b2bdfd8`. The two files between that revision and `fff713a8` are the measurement report and the native transport probe.

All three SQLite runs used the same official Linux x86-64-v3 Tuwunel 2.0.0 executable and seed digests given above. Each started with new copies of the stopped SQLite and homeserver stores. The app expanded the existing 100,000-message space to 500 members and created the second 500-member space. The generator scheduled 1,000 sends at 100 per second over ten seconds. Three Chromium pages observed timeline insertions, cross-device reads and membership removal. The ordinary release API ran in its own Node process with its embedded worker.

| SQLite run, in order | Confirmed sends | Open-page inserts | Inserts within one second | Open-page p95 | Slowest notification sample | Second page read / removal |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Shared-host pressure | 960/1,000 | 471/500 | 229/500 | 1,676 ms among observed inserts | Incomplete | Incomplete |
| Passing release run | 1,000/1,000 | 500/500 | 480/500 | 969 ms | 2,328 ms | 144 / 128 ms |
| Fresh repeat | 1,000/1,000 | 500/500 | 322/500 | 1,522 ms | 1,608 ms | 144 / 67 ms |

In the passing run, 99.88 requests per second left the generator sockets and 91.31 per second returned confirmations including drain. All ten notification samples arrived. During the first run, 40 sends returned HTTP 500 and the runner was killed after Chromium crashed. One-minute host load reached 24.29. The fresh repeat confirmed all 1,000 sends, and its timeline missed the deadline. The one-second gate requires 475 of 500 timeline inserts.

To reproduce, use the [separate-API release probe](https://github.com/dream-num/open-workspace/commit/2fd67292a6cd4120ef9f9f6ed9e52aff279a150e) with the product and client above. The release API is `apps/api/src/main.ts`. Follow the stopped-copy instructions above. Run the homeserver with `TOKIO_WORKER_THREADS=2 taskset -c 5-8 "$tuwunel" --config "$run/matrix/tuwunel/tuwunel.toml"` and the test with `taskset -c 0-4`. Run with `CHAT_LOAD_RELEASE_API=1`, `CHAT_LOAD_DEVICE_PROBE=1`, `CHAT_LOAD_TRACE=1`, `CHAT_LOAD_HISTORY_DIR="$run/accounts"`, `CHAT_LOAD_WEB_ROOT` pointing to the release client's extracted `dist`, `CHAT_LOAD_PEOPLE=1000`, `CHAT_LOAD_RATE=100` and `CHAT_LOAD_SECONDS=10`. The host had nine logical CPUs and 9.7 GiB of RAM. Browser and generator clocks shared the same machine. [Issue #32 records the detailed timings.](https://github.com/dream-num/open-workspace/issues/32#issuecomment-7086615342)

The initial PostgreSQL 18.7 control used the normal database mover. Its verification counted 100,001 distinct message events in the migrated fixture. The same four-CPU/two-worker arrangement on the shared host confirmed 250 of 1,000 scheduled sends, with a measured socket-write rate of 66.93/s. Chromium crashed and the harness exited 137. A second run after PostgreSQL `ANALYZE` ended before a burst result. Ordered deep-history reads used `chat_messages_timeline` both before and after analysis. These runs provide no passing PostgreSQL measurement. The [dedicated PostgreSQL qualification](https://github.com/dream-num/open-workspace/actions/runs/45077031973) uses a standard GitHub-hosted runner, two real PostgreSQL databases cloned at the same recovery point and the original timeline, device and notification thresholds.

### PostgreSQL on a standard hosted runner

The release source was `fff713a89c6770d5453f18bbcbf37217f45031ea`. A standard Ubuntu 24.04 runner shared two AMD EPYC 7763 logical CPUs among the workspace API, generator, three Chromium 145 pages, PostgreSQL 15.20 and the released Tuwunel 2.0.0 v3 with two Tokio workers. The runner had 7.7 GiB of RAM. Available memory stayed above 5,272,588 KiB in two-second samples and one-minute load peaked at 5.32. The probe created a 100,000-message room and read every message in order across 2,000 pages of 50. API page p95 was 73.3 ms. First browser render took 1,094 ms and the three earlier pages took 113, 162 and 138 ms. After checkpoint and restore, both the PostgreSQL seed and burst databases contained 100,001 distinct message event IDs. [Workflow and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45077031973/artifacts/14776341668).

| Combined burst measurement | Hosted PostgreSQL |
| --- | ---: |
| Scheduled / written to sockets | 1,000 / 1,000 at 100.11/s |
| Confirmed by the Workspace API / confirmations per second through drain | 717 / 20.92 |
| Visible in the open room / visible within one second | 500 of 500 / 0 of 500 |
| Open-room launch-to-DOM p95 | 39,899 ms |
| Recipient notification polls within 5 seconds | 1 of 10 |
| Second page read badge / removed member's open page | 26,106 / 46,471 ms |

This run failed CAT-27. The workspace received the confirmed requests within 21 ms p95 of generator launch. Workspace ingress to Matrix PUT creation took 8,790 ms p95, PUT creation to wire took 8 ms p95, and wire to response headers took 13,885 ms p95. These distributions cover the 717 successful responses. Sample errors in this measured revision exposed the old generic HTTP 500 on the 15-second Matrix deadline. The [separate deadline correction](https://github.com/dream-num/open-workspace/pull/183) classifies the error and retains the transaction ID for a safe retry.

The open room displayed all 500 unique send markers, of which 344 also had a Workspace confirmation. At least 156 of the 283 unconfirmed sends therefore reached a browser. The other room had no open timeline observer, leaving the final disposition of its 127 unconfirmed sends unmeasured. A future diagnostic should reconcile each original transaction with its provider event and workspace index after drain, using the same transaction identity on any retry.

### PostgreSQL send phases and receipt reconciliation

A follow-up on `51728d1f1cd8f7e26ca800a4473fa0a467651c7f` included the Matrix deadline correction. A standard two-vCPU Intel Xeon Platinum 8573C runner used 7.7 GiB, PostgreSQL 15.20, Chromium 145 and released Tuwunel 2.0.0 v3. The real API read the 100,000-message history in 2,000 ordered pages of 50 (p95 63.6 ms). The burst wrote 1,000 requests at 100.05/s. It confirmed all 1,000, including drain at 34.55/s. Read-only reconciliation found the same provider event ID in Matrix and PostgreSQL for every original send, 500 in each room. This result establishes the disposition of this run's transactions.

| Phase during 1,000 confirmed sends | Median | p95 |
| --- | ---: | ---: |
| Workspace HTTP ingress to Chat service entry | 2,047 ms | 3,272 ms |
| Service entry through conversation and member checks | 639 ms | 988 ms |
| Member check through full permissions calculation | 2,013 ms | 2,792 ms |
| Permissions through idempotency lookup | 345 ms | 558 ms |
| Idempotency lookup through rate check | 342 ms | 554 ms |
| Matrix request written to response headers | 4,419 ms | 9,127 ms |

All 500 send markers appeared in the open room. None met one second and the open timeline p95 was 21.503 s. The second page's read badge took 16.535 s, the removed member's page did not display its refusal in the observation period, and one of ten recipient notification checks met five seconds. The run failed CAT-27. The CPU model and source differ from the earlier hosted PostgreSQL run. [Actual runner, history, burst and resource logs](https://github.com/dream-num/open-workspace/actions/runs/45080106281/artifacts/14777598209).

The first measured optimization at `1f82c477a5959b51f1dae640fdbdc3cb642f2169` removed six guest-administration lookups from normal member sends. This run used a standard two-vCPU Intel Xeon Platinum 8370C host, with the same PostgreSQL, released Tuwunel, three-page scenario, 1,000 senders and 100,000-message fixture. History pagination p95 was 63.4 ms. The sockets delivered the 1,000 requests at 100.06/s. All 1,000 membership-to-permission samples were 0 ms at millisecond resolution. Ingress to the Matrix PUT was 3,799 ms p95 across 938 confirmed sends. Wire to response headers for that group was 14,123 ms p95. The two machines used different CPU models, so their complete response times cannot isolate the change's contribution.

The workspace confirmed 938 calls, averaging 31.81/s through drain. Sixty-two calls were unconfirmed; sampled responses used the corrected 503 classification. After the burst, both rooms yielded the original 500 transactions each. All 1,000 mapped to the same event IDs in Matrix and the workspace's PostgreSQL projection, including all 62 unconfirmed sends. The browser displayed 500/500, none within a second, with p95 of 21.395 s. Its second page showed the read badge in 18.661 s. The removed member's page exceeded the observation window, and one of ten recipient notification checks met five seconds. CAT-27 remained open. [Raw post-change measurements](https://github.com/dream-num/open-workspace/actions/runs/45082299331/artifacts/14777858452).

On `6a8c01a7057e1d075c86ba1d61d158215f3d855f`, the account credentials were checked on each send and the issuer and audience were resolved during login. A two-vCPU Intel Xeon Platinum 8573C runner used the same PostgreSQL, Tuwunel, browser and test sizes. The ordered history page p95 was 55.6 ms. All 1,000 requests left the sockets at 100.05/s, all were confirmed, and all were matched by unique transaction and event ID across both rooms and databases. Through drain, 42.97 confirmations/s returned. Workspace ingress to Matrix PUT p95 was 3,433 ms, and wire to response headers p95 was 7,874 ms.

The open page displayed 500/500 markers, with zero within one second and p95 16.714 s. Two of ten notification polls met five seconds. The second page showed its read badge after 12.146 s. Removal exceeded the observation window. The complete workload again missed CAT-27. [Release client, hardware and raw logs](https://github.com/dream-num/open-workspace/actions/runs/45084084148/artifacts/14779162513).

The single membership read landed at `adf4c90d171c3c4c704c27b6476ffdeef4adf2e8`. Its standard two-vCPU Intel Xeon 6975P-C runner had 7.7 GiB of RAM, PostgreSQL 15.20, Chromium 145 and the same Tuwunel release and workload. The API paged all 100,000 messages at 53.1 ms p95. Socket writes averaged 100.03/s. The workspace confirmed all 1,000 requests at 51.61 completions/s through drain, and every original transaction matched its provider and indexed event, 500 per room.

Service entry through the workspace membership check took 472 ms p95. Ingress to Matrix PUT took 3,892 ms p95 and wire to response headers took 3,150 ms p95. The workspace provider's send timestamp to API confirmation took 6,813 ms p95. All 500 open-room messages appeared, with 12 within one second and 15.733 s p95. Three of ten recipient notification checks met five seconds. The second page's read badge took 14.340 s and removal exceeded the observation window. This runner used a different CPU than the previous run. The complete workload still missed CAT-27. [Workflow and raw measurements](https://github.com/dream-num/open-workspace/actions/runs/45085332903/artifacts/14780130430).

### PostgreSQL projection and result reads

Commit `64c10056beae049c330b41e5e79ac48c15481f76` ran the same three-page deployment on two AMD EPYC 9V45 vCPUs with 7.7 GiB RAM, PostgreSQL 15.20, Chromium 145 and released Tuwunel 2.0.0. The normal release API and browser read the 100,000-message history in 2,000 pages of 50 with API p95 56.0 ms. The burst wrote 1,000 requests at 100.05/s, acknowledged all 1,000 at 56.36/s through drain and reconciled all original Matrix and PostgreSQL records, 500 in each room. The open page rendered all 500, zero within one second, p95 13.238 s. Three of ten notification polls met five seconds. The second page's read badge updated after 12.762 s and the removal page exceeded the observation window. [Workflow and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45087967351/artifacts/14781250142).

| Interval across 1,000 sends | Median | p95 |
| --- | ---: | ---: |
| Matrix wire write to HTTP response headers | 640 ms | 1,477 ms |
| Parsed Matrix response to requesting the projection transaction | 2,527 ms | 3,457 ms |
| Requesting the projection transaction to acquiring its writer lock | 366 ms | 780 ms |
| Acquiring the lock to finishing the projection writes | 12 ms | 26 ms |
| Finishing the writes to transaction commit | 1 ms | 5 ms |
| Commit to the current, authorized Chat result view | 938 ms | 1,971 ms |

Permission and notification-recipient reads precede the projection transaction. Every load-generator send mentions a different ordinary member. On two isolated restores of the same 100,001-row real PostgreSQL 18 and Tuwunel seed, ten warm API sends with a real `@reader` mention each executed nine SQL statements before starting the Matrix PUT. With [the single identity check](https://github.com/dream-num/open-workspace/pull/227), they executed 36 after starting the PUT. [The guest eligibility change](https://github.com/dream-num/open-workspace/pull/234) reduced this to 30 by reading guest policy only if the returned roles include a guest. Readback found all ten corresponding durable reader notifications in each run.

A separate experiment at `cf5c082bd671e762f053aaf17dcffde30550058c` retained the database-wide PostgreSQL advisory lock and left one of ten pool connections available to standalone requests. An isolated 100-send control had observed nine connections waiting for the same lock and ordinary requests waiting for a pool connection. At full load on the same AMD model, ingress-to-service p95 was 333 ms and commit-to-result-view p95 was 204 ms. Transaction request-to-acquire rose to 4,367 ms and Matrix wire-to-response was 6,662 ms. This run confirmed all 1,000 at 50.62/s with 500 unique events in each store per room. It showed 13 of 500 within one second, DOM p95 10.271 s, three of ten sampled notifications within five seconds, read badge 4.304 s and removal 18.810 s. The read improvement and slower confirmation rate leave the pool change under evaluation. [Candidate and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45089599250/artifacts/14780708533).

The guest eligibility candidate `51cd73e77d0ed39933edd6a71b6b0c92b09ca258` ran on another two-vCPU AMD EPYC 9V45, with the same 7.7 GiB, PostgreSQL, browser and Tuwunel versions. It paged the 100,000-message history at 59.3 ms p95. It confirmed and reconciled all 1,000 original sends, with 49.21 confirmations/s. All 500 appeared, zero within one second, DOM p95 17.861 s. Two of ten notification samples met five seconds, the read badge took 15.334 s and the removal page exceeded the observation window. Matrix response to requesting the projection transaction was 2,245 ms p95, ingress to service entry 4,997 ms p95 and commit to the result view 4,117 ms p95. The scoped SQL reduction did not produce an end-to-end improvement in this deployment. This candidate and the pool experiment remain separate drafts. [Workflow and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45090163811/artifacts/14781472817).

### HTTP admission, projection and ambiguous confirmations

The post-#238 workload used source `6051fa36`, 2 AMD EPYC 7763 vCPUs, 7.7 GiB, PostgreSQL 15.20, release Tuwunel 2.0.0 and Chromium 145. A request-scoped diagnostic in the actual API process recorded Fastify admission, authentication, configuration and transaction phases. The 100,000-message API history took 2,000 pages with p95 62.2 ms. Of 1,000 socket writes at 100.06/s, 429 received confirmation (16.51/s through drain). All 571 unconfirmed transactions subsequently matched unique Matrix events and PostgreSQL rows. Each room contained 500 unique burst events. Sample unconfirmed responses reported the Matrix deadline as HTTP 503. [Run and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45092351048/artifacts/14782109086).

All 1,000 admission traces reached Chat. Session, membership and administrator reads took 178–182 ms p95 apiece and the configuration check took 334 ms. Among the 429 confirmed sends, arrival to Matrix PUT took 978 ms p95, and Matrix wire to response took 13,876 ms. After provider acknowledgement, PostgreSQL pool checkout took 150 ms p95, acquiring the transaction lock 291 ms, writes 65 ms and commit 6 ms. Sampling saw up to eight advisory-lock waiters. The open page displayed 498 of 500 markers, zero within one second, at p95 42.113 s. The second device’s read badge took 4.758 s, its removal page 24.289 s and one of ten notification polls met five seconds. CAT-27 remains open.

### Same-runner recipient crossover

A separate AMD EPYC 7763 two-vCPU runner restored both stores from one stopped 100,001-event seed for each arm. The A/B/B/A order held the 500 members in each room, production browser, real homeserver and 100/s workload constant across feature `b0c1c072` (A) and candidate `91f28cef` (B). Every original transaction matched one Matrix event and one PostgreSQL projection in each arm, including sends whose response was unconfirmed. [Run and raw evidence](https://github.com/dream-num/open-workspace/actions/runs/45092724774/artifacts/14783026290).

| Measured in order | A1 | B1 | B2 | A2 |
| --- | ---: | ---: | ---: | ---: |
| HTTP confirmations / 1,000 | 454 | 436 | 435 | 490 |
| Confirmations/s through drain | 17.18 | 16.37 | 16.14 | 18.53 |
| Visible markers / within one second | 497 / 0 | 500 / 6 | 500 / 2 | 500 / 0 |
| Open page p95 (s) | 40.769 | 41.261 | 42.095 | 39.110 |
| Matrix acknowledgement to requesting projection transaction p95 (ms) | 1,449 | 437 | 515 | 1,491 |
| Second-page read / removal (s) | 5.622 / 26.735 | 7.899 / 22.521 | 5.814 / 23.742 | 6.666 / 27.315 |

The candidate shortened its targeted interval in both trials. Both candidate trials had lower confirmed throughput and slower open-page p95 than either control. Matrix wire to response p95 ranged from 13.830 to 14.047 s; one of ten sampled notifications met five seconds per arm. All four arms missed CAT-27 and the recipient change remains an experiment.

### Homeserver worker CPU sample

A separate native control used Tuwunel 2.0.0's official Linux x86-64-v1 executable with debug information. Its ELF build ID was `0743006755e6721b4c1146f1a464be1a5cf59acb` and its uncompressed SHA-256 was `b99ebbfef65195c69d3575a11b26e80cbdb3188c823345eeb6add513402c4568`. The release publishes separate x86-64-v3 executables. Their addresses and timings are specific to those builds. This control copied the same stopped 100,000-message fixture, used two 500-person rooms and pinned the homeserver to two logical CPUs. The generator wrote 99.99 requests/s. All 1,000 were acknowledged, with 72.18 completions/s through drain. Wire to event origin p95 was 3,764 ms and event origin to response headers p95 was 45 ms. [Official release](https://github.com/matrix-construct/tuwunel/releases/tag/v2.0.0-assets).

Linux userspace CPU-clock sampling at 99 Hz measured all three `tuwunel:worker` threads from the first timed send through the final acknowledgement. Of 2,213 instruction-pointer samples, 719 (32.5%) landed in named RocksDB functions, including 114 in inline skip-list insertion and 88 in its greater-or-equal lookup. Memory move and compare contributed 212 and 87 samples. Another 77 landed in Ruma push-condition functions and 29 in Tuwunel's pusher. The sampler lost zero records. These are leaf functions; shared copy, allocation and database work cannot be assigned to a calling component with this measurement. Separate read-only RocksDB statistics found 500,000 more estimated keys in the per-recipient notification column family and zero recorded write-stall time. A change to notification persistence would need to preserve recipient counters, visibility, history and read-state recovery.
