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
