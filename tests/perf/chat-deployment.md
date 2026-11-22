# CAT-27 local deployment measurement

The 2026-11-23 handoff still needs a passing CAT-27 release run. The open page missed the one-second p95 requirement and nine of ten notification samples exceeded five seconds.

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
