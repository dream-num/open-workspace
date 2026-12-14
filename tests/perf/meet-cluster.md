# Meet cluster and publisher drills

Run these on an otherwise idle host with Node 24, the workspace, the [optional media service](../../services/media/README.md) and desktop Chrome. Use a private report directory. Run one command at a time. The fixtures create temporary OWS identities, PostgreSQL data and loopback listeners. They use the test object store and in-memory bus. No production cluster is contacted.

```sh
node --test --test-concurrency=1 apps/api/src/rtc-cluster.test.ts modules/rtc/server/media-leases.test.ts modules/meet/client/call/roster.test.ts modules/meet/client/call/session.test.ts
MEET_REPORT=/tmp/leases.json node --test tests/perf/meet-cluster-leases.mts
MEET_PEOPLE=8 MEET_REPORT=/tmp/stage8.json node --test --test-force-exit tests/perf/meet-cluster-stage.mts
MEET_PEOPLE=100 MEET_REPORT=/tmp/stage100.json node --test --test-force-exit tests/perf/meet-cluster-stage.mts
```

## Three local profiles

Run from the repository root after installing the workspace and the optional native media service. Use Chrome with H.264 and VP8 simulcast and MediaRecorder support for H.264/AAC in fragmented MP4. The tests start temporary PostgreSQL databases with the existing workspace test helper. Allow enough file descriptors for 2,000 WebSockets on both sides of the loopback connection. No remote credentials, billing account, model, FFmpeg or CDN are needed.

```sh
node tests/perf/meet-qualification.mts /tmp/meet-reports smoke
# On an idle machine only, repeat with more participants and origin requests.
node tests/perf/meet-qualification.mts /tmp/meet-reports large
```

The [runner](meet-qualification.mts) starts one drill at a time, strips inherited deployment and generator settings except for an optional `MEET_CHROME` path and the local stage browser count (one or two) and prints a fresh private directory. Check each status in `summary.json`. Exit code zero requires all three tests to pass and write reports. A failed gate may still have a JSON sample. An early failure can leave only a progress file or a test log. Capture stdout and stderr if retaining a run for comparison.

| Report | Smoke | Large | What is exercised |
| --- | --- | --- | --- |
| stage.json | 4 publishers | 8 publishers | Two APIs and two SFUs. Each participant sends a simulated 720p30 camera and audio and decodes one other publisher. A second two-person room loses its SFU. The drill uses a three-second lease and rebuilds its transports after the epoch changes. |
| meeting.json | 32 seats | 2,000 seats | Signed-in WebSockets, overflow rejection, one stage read per seat, chat and slide state. No media in this phase. |
| broadcast.json | 4 seats and 100 playlist reads | 8 seats and 100,000 playlist reads | Two senders in a mixed WebRTC meeting, a browser compositor, a private [rolling window](../../services/recorder/live-window.ts), two or four independent playback pages and at most 16 concurrent authenticated playlist requests. |

These are regression tests. The release targets still require separate sustained runs at 25, 50 and 100 interactive seats, 500, 1,000 and 2,000 total meeting seats, and 10,000, 50,000 and 100,000 concurrent broadcast players. Hold each level for 30, 60 and 120 minutes respectively. The meeting target includes the stage. Broadcast viewers are additional. Only the explicit focus, gallery and soak commands launch 25 HD encoders.

### Sustained 25-seat gallery

Run on an idle local host after installing the workspace, optional media service and Chrome. Run only one profile at a time.

```sh
node tests/perf/meet-qualification.mts /tmp/meet-reports recovery
node tests/perf/meet-qualification.mts /tmp/meet-reports control 45
node tests/perf/meet-qualification.mts /tmp/meet-reports uplink 45
node tests/perf/meet-qualification.mts /tmp/meet-reports soak
```

The four-seat recovery drill disables only the high RID on seat 1 after seat 0 has decoded 720p. It waits for the native preference to fall and for a decoded 90p frame before enabling the high RID again. The drill repeats three times. The report retains each trial and the median time to detect the loss, decode a thumbnail, prefer HD again and decode 720p again. The last two times start when the sender enables its high RID. Polling adds up to one observation interval plus scheduling delay. Audio packets and decoded frame counters must advance across both changes. This deliberate interruption precedes steady sampling and is forbidden in qualification.

The control probe omits microphone prioritization and the camera layer controller. The uplink probe uses the same gallery configuration as the soak run for a shorter diagnostic interval. Its exit code does not qualify a release. The soak, split-soak and ingress-soak runs apply the full freeze and per-seat gate. The runner waits up to two minutes for three consecutive two-second observations with at least 50% CPU idle for diagnostics and 58% for qualification on the generator host. The private `host.json` records these observations. For isolation and soak runs, `hostCores` reports average CPU cores used by the test process tree and other processes over the steady window. The fixture compares cumulative CPU times at both ends. Processes that start, exit, change group or reset their counters are excluded. Other processes can include the system compositor working on behalf of the test. No process names or identifiers are saved. A busy host exits before creating the browsers and must not be scored as a failed meeting. This local scheduling heuristic cannot reserve CPU or prevent later contention.

Each interval records host idle percentage and sampling overrun, the worst per-sender average high-layer packet queue delay in milliseconds, the number of senders held at reduced resolution by client policy at the sample or newly held since the previous observation (`limited`) and how many have been explicitly returned to full resolution (`restored`). The latter is permission to send HD. Check actual encoding and decoding progress separately. Zero delay with zero sent packets cannot prove a healthy queue.

This profile uses the default media lease (five seconds). It fixes the two local Chrome generators, 25 publishers, 325 subscriptions, native 720p30 simulated input, H.264 simulcast, four selected voices and nine selected cameras per seat. It requests 4 MiB per shared SFU UDP receive queue to test burst tolerance. The OS may cap or reject it. Production uses the OS default unless the operator sets `WORKSPACE_RTC_SHARED_UDP_RECEIVE_BYTES` on the SFU. Check local receive queue occupancy, UDP drop counters and media latency together. Machine-wide counters may include unrelated workloads.

A pass requires at least 1,800 seconds and 1,800 steady observations for every seat. The nearest-rank fifth percentile must meet both 720 lines and 25 decoded frames per second for each main camera. An interval below either target counts toward that seat's budget. The 90th slow interval on any one seat makes a pass impossible. Stop early on that condition, a primary audio or video interruption, a thumbnail with no new decoded frames, a browser-reported freeze on any of the 225 camera subscriptions, a client camera backoff or a missing freeze counter. A failed or truncated run never qualifies. The second room loses its SFU before the steady window. Primary interruptions during recovery also count. The gallery is static and does not qualify active speaker rotation, screen sharing or real-camera diversity.

The private report contains a per-second timeline. Each sender is matched by negotiated encoding RID to avoid counting stale dimensions. Its receiver is correlated with the native SFU's current layer by endpoint. A bandwidth pause requires increasing capture frames, unchanged encoded frames and sent packets on the same high encoding, and an explicit bandwidth limitation. A missing target bitrate is unknown. SFU layer notifications and browser reports have separate clocks. These samples localize shortfalls and cannot identify a network bottleneck by themselves. The progress file is overwritten every ten observations and on an early stop.

Use these short controlled probes to reproduce the congestion comparison. The local floor is an experiment confined to synthetic loopback H.264 senders. It can cause excessive packet queues. The soak profile rejects it.

```sh
MEET_PEOPLE=25 MEET_STAGE_GRID=1 MEET_STAGE_HD=1 MEET_STAGE_NATIVE=1 MEET_STAGE_H264=1 MEET_SHORT_LEASE=1 MEET_STAGE_BROWSERS=2 MEET_STEADY_SECONDS=40 MEET_STAGE_UDP_RECEIVE_BYTES=4194304 MEET_STAGE_LOCAL_FLOOR=0 MEET_REPORT=/tmp/meet-queue.json node --test --test-force-exit tests/perf/meet-cluster-stage.mts
```

For each repeat, use a fresh report path. Compare queue sizes 0 (system default) and 4194304, first with the local floor off and then with it set to 1 (1,000 kbit/s). Do not use external receiver or deployment settings.

### Adaptive playback and 30-minute resilience

Use the same local prerequisites as the gallery. Run these serially with Node 24 on a quiet machine. The first is a diagnostic. The second has a fixed duration and refuses a shorter override.

```sh
node tests/perf/meet-qualification.mts /tmp/meet-reports adaptive 35
node tests/perf/meet-qualification.mts /tmp/meet-reports resilience
```

Two local OWS APIs alternate requests. The main SFU assigns one worker to publishing and one to receiving using the test engine's placement hook. The second SFU keeps a small side room running. The stage has 25 signed-in publishers, 25 main cameras, 200 thumbnails, 100 microphone subscriptions and 24 remote copies of one changing synthetic desktop. This makes 349 main-room subscriptions. The desktop uses a 640 by 360 canvas at 5 fps. It never captures a real window. This drill does not move the side room or establish performance across physical hosts.

The simulated users exercise the same camera sender controller and receive policy as Chrome meetings. The drill gives the receive policy each transport's existing stats report once per observation. The client polls independently with a randomized initial offset. The load generator fixes the nine cameras and four voices per seat. It does not drive the full UI or measure loudspeaker quality. Every 30 seconds and during each fault the host sends an absolute slide operation through `meet.present.view`. Every participant must read that operation back through `meet.present.get`. This checks the state of a real meeting presentation, without measuring rendering in the Office editor or granting viewers file access.

The first outage starts after eight seconds. Every five minutes the runner disables only the high RID of a different camera for at least 3.5 seconds on its existing WebRTC sender. It records the previous height and hold count, observes a decoded lower layer and the policy's thumbnail holds, then measures the first fresh HD frame and release of the last hold from the time it re-enables that RID. The gallery timer measures the policy decision. Actual thumbnail progress is checked separately. Natural load and recovery remain in the samples. A source already degraded at the start of a drill can also be slow to recover.

The synthetic desktop requests one capture on each 200 ms draw to avoid drift between two timers. Compare changes in `desktopDraws` and `maxDesktopGapMs` with `screenDecoded`, `screenPresented` and `screenFreezes` across 24 receivers. The maximum gap includes setup. A draw request does not prove that a frame was encoded. Earlier runs with a separately timed canvas capture use different source timing. The sender's `trials` counter includes repeated economy recovery attempts. Use `economy` and `hd20` to check their outcome.

The following local R9 acceptance criteria operationalize the excellent target. They are experimental budgets. Every seat must pass independently. A failed quality observation remains in the report and does not stop sampling. A setup failure, lost browser or failed control operation can still abort the fixture.

| Area | Required for the resilience run |
| --- | --- |
| Coverage | At least 1,800 seconds and 1,800 observations, six outages, at least 60 verified slide updates, no disconnects |
| Main camera | Nearest-rank P05 of at least 720 lines and 20 decoded fps. Fewer than 5% of observations miss either target. No interval without frame progress or playback |
| Brief freezes | At most one main freeze per five minutes of observations, rounded up, with at most one second frozen in total per seat |
| Gallery | Fewer than 5% of observations with any intentional hold, none left held, no unplanned thumbnail stalls and at most one thumbnail freeze per five minutes per seat. Exclude paused tiles and their transition interval from thumbnail counter deltas |
| Audio | Packets and sample counters advance on all four tracks. The primary microphone contains both injected tones in at least 95% of observations |
| Sharing | Desktop decode and presentation advance without reported freezes. Every slide update and its 25 reads complete within five seconds |
| Recovery | Each induced outage must show a lower frame height and paused thumbnails. Both HD and a fully released gallery return within five seconds |

A separate 3.5-second timer restores the publisher layer. Navigation never suspends receiver and publisher sampling. The report separates view submission, reader checks and narration time. The existing five-second combined gate still applies. Overlapping slide attempts fail the document check without launching another request.

Inspect `resilience.json.progress.json` for the latest checkpoint and `resilience.json` for per-seat budgets, fault times, slide checks and the complete timeline. The resolution and rate count for this target is `hd20`. The separate `encodingHd` field still requires 25 fps on the sender. `reduced` and `economy` count active sender budget selections. `paused` counts intentional local thumbnail holds. An audio stall counts a subscription interval. The freeze counters can increase even when a whole observation has frame progress. The original zero-freeze challenge remains a separate release measurement.

Set `MEET_STAGE_ASSISTANT=1` on the local adaptive or resilience command to run a hosting agent in the same room. Both APIs join with worker roles. Leave loopback UDP ports 50000–50024 free. The drill requires recent microphone RTP from the native SFU on every exit. It substitutes scripted speech for the test tones and uses local model, synthesis and playout doubles. Each slide change checks narration from speaker notes, the presenter's view and 24 followers. The final report checks private translation delivery, isolation of other listeners, retained words and a cited draft. The same media gates apply. Inspect the hosting counts separately from the media failures.

### Local capture, encoder and decoder isolation

Keep the same 25 publishers and 325 subscriptions. Run each command separately on the same idle machine. Two local Chrome processes still share the CPU scheduler, GPU, memory, loopback interface and audio stack. These commands never attach to an operator's existing Chrome instance.

```sh
node tests/perf/meet-qualification.mts /tmp/meet-reports paired 35
node tests/perf/meet-qualification.mts /tmp/meet-reports split 35
node tests/perf/meet-qualification.mts /tmp/meet-reports feedback 25
node tests/perf/meet-qualification.mts /tmp/meet-reports encoded 25
node tests/perf/meet-qualification.mts /tmp/meet-reports encoded-ingress 25
node tests/perf/meet-qualification.mts /tmp/meet-reports witness 25
node tests/perf/meet-qualification.mts /tmp/meet-reports witness-ingress 25
node tests/perf/meet-qualification.mts /tmp/meet-reports ingress 25
node tests/perf/meet-qualification.mts /tmp/meet-reports stagger 25
node tests/perf/meet-qualification.mts /tmp/meet-reports stagger-ingress 25
node tests/perf/meet-qualification.mts /tmp/meet-reports steps 35
node tests/perf/meet-qualification.mts /tmp/meet-reports batch 35
node tests/perf/meet-qualification.mts /tmp/meet-reports split-soak
node tests/perf/meet-qualification.mts /tmp/meet-reports ingress-soak
```

| Profile | Arrangement | What to compare |
| --- | --- | --- |
| paired | Send and receive in the same page, with pages alternating between two browsers | A reference for shared browser queues |
| split | Main-room senders in the first browser, receivers in the second, using the same authenticated endpoints | Process isolation with unchanged traffic |
| feedback | Split with a local UDP relay on the first publishing transport | Compare TWCC arrival intervals to that sender’s ICE RTT and available bitrate |
| ingress | Feedback with an extra native worker for all gallery receivers | Isolate the publisher feedback timer from downlink forwarding |
| encoded, encoded-ingress | Same transports as feedback or ingress, counting complete encoded frames on all 25 receiver seats | Forwarding and assembly with no receiver video decode in the main room |
| witness, witness-ingress | Keep the final seat on normal playback, with the other 24 counting encoded frames | One real grid with the same number of subscriptions |
| stagger, stagger-ingress | All seats play, with thumbnail jitter buffer targets spaced from 40 to 110 ms | Compare freezes and buffering against feedback or ingress. The browser controls actual decode timing |
| steps | Split, adding three additional voices, then four thumbnails, then another four | The first phase where queues or encoding change |
| batch | Same as steps, submitting each extra group to mediasoup-client in one turn | Whether fewer SDP negotiations help. Server creation and resume still run in order |
| ingress-soak | Same as split-soak with the test engine assigning a dedicated ingress worker | Same 1,800-second gate without a feedback relay. This only qualifies that worker placement |
| split-soak | Split with the full 1,800-second qualification gate | No diagnostic preview, staged holds, batch consumption or bitrate floors |

The diagnostic profiles first preview the seven native simulated inputs for five seconds. Each page then clones its input for up to four independent encoders. The main room holds each diagnostic phase for eight observations. Publishing alone has no main-room receivers. The ring adds one camera and microphone per seat. The side room exercises the other SFU and contributes a small background load to the first browser. All profiles subscribe to the final gallery. The encoded and witness diagnostics skip the side-room failover to measure uninterrupted forwarding. The short profiles cannot qualify a release.

The encoded and witness controls require Chrome's WebRTC encoded transforms. A worker per instrumented receiver page drains complete frames before decoding, retaining counts only. All 100 audio subscriptions must advance. The report checks that instrumented receivers show no decoded frames. A complete frame does not prove resolution, successful decoding or smooth playout. The worker adds overhead and samples counts instead of collecting full per-seat WebRTC statistics each second. In witness mode, seat 24 plays the camera of seat 0 with eight thumbnails and four voices. Check its individual playback samples separately from the 24 instrumented seats. Neither control is evidence for 25 simultaneous grids.

For full playback, `receiverStats` records missing progress at RTP, assembly, decode and presentation, and the P95 across receivers of interval mean decode and jitter-buffer time in milliseconds. A browser freeze may occur inside a window with progress. Receiver NACK, PLI and retransmitted-packet deltas cover the final WebRTC hop. A total requires comparable reports from every primary receiver. Missing measurements stay unknown. `slowStages` counts the first shortfall seen for each slow main tile. Check sender rate and resolution, the selected thumbnail, then whether enough complete frames arrived for 25 fps. Decode includes any receiver scheduling delay after assembly. The SFU layer is a snapshot and the browser clocks are independent. These buckets guide investigation. They cannot establish causation.

The stagger profiles leave the main camera and audio on browser timing. Every extra camera must accept its hint. A larger target can trade fewer freezes for more latency, so these experiments stay outside the default client and all soak gates.

- The phase sidecar retains completed diagnostic windows. Browser CPU is measured in average cores from Chrome process CPU counters across each window. Only processes present at both ends count. For split runs the first number includes capture, encoding, transport and the side room. The second includes decoding, playback and transport. For paired runs each browser does both. This excludes the APIs and SFU. Host idle CPU includes other workloads.
- Setup checkpoints after each group of at most four receivers show when uplink estimates decline. They have variable duration. During steady sampling the report separates timer wake delay from the parallel collection times of sender and receiver statistics. These times include browser control overhead.
- Each publisher's RTCP RTT is the increase in total round-trip time divided by the increase in measurement count across its current video RIDs. Only a matching report with fresh measurements contributes. The interval P95 is over those publishers. Check the contributing count. Missing feedback stays unknown. ICE candidate RTT is reported separately. Neither measures the internal transport-wide congestion controller's feedback queue directly.
- Feedback, ingress and their encoded, witness and stagger variants run a worker thread bound to loopback. It accepts a local STUN binding request and relays that sender to the fixed local SFU. It never stores packet bodies. The first visible SRTCP header identifies RTPFB FMT 15. Each `twcc` observation reports arrivals, P95 and longest gap, age of the last arrival, outgoing RTP packet count and maximum gap, and the local event-loop delay maximum at 10 ms resolution. Arrival gaps span observation boundaries. The first sample includes setup. `failoverTwcc` also includes the settling period. A gap can reflect low media traffic, the SFU feedback timer or scheduling on this host. The relay adds a hop and cannot measure time inside Chrome. These diagnostics cannot qualify a release.
- Ingress assigns worker 0 to publishers and worker 1 to receivers through the test engine's placement hook. It checks the selected receiver ports and reports `workerUsage` for the main SFU only. The second room still starts on a separate SFU. Compare both workers' combined CPU to the single worker and compare idle CPU across runs before attributing any difference to placement.
- Compare estimated available uplink, camera sample progress, high-layer encoding and receiver decoding. A low capture rate after an intentional high-layer hold can reflect the remaining 5 fps thumbnail demand. It does not prove an input device failure. Correlated delays under local contention do not establish production network capacity.

### Interactive and cascade comparisons

Use these opt-in runs on an idle machine. For either stage profile the last argument sets the steady sample from 5 through 7,200 seconds. The default is 30 seconds. Set it to 1800 for a half-hour endurance run. One desktop can become the limiting factor with 325 subscriptions. Never extrapolate to a production capacity from this run.

```sh
node tests/perf/meet-qualification.mts /tmp/meet-reports focus 30
node tests/perf/meet-qualification.mts /tmp/meet-reports gallery 30
node tests/perf/meet-qualification.mts /tmp/meet-reports cascade
node tests/perf/meet-qualification.mts /tmp/meet-reports edge-loss
```

- Both stage profiles send 25 HD cameras and microphones through the same meeting. Each seat receives four microphones. Focus selects one camera (125 total subscriptions). These are fixed load-generator selections. The meeting client still subscribes to active audio and has no automatic four-speaker selector. Gallery adds eight thumbnails (325 total). Each browser page clones a simulated camera input for its publishers. Each publisher encodes independently, with its own authenticated session and WebRTC transports. Identical low-motion test content understates real video diversity. All additional subscriptions must advance over the full window. Each gallery thumbnail must also decode fresh frames in every steady interval. The report counts stalled tile intervals and the longest consecutive stall for any tile. The primary pair is checked during recovery as well.
- The runner uses the [client camera policy](../../modules/meet/client/call/camera-layers.ts) with a negotiated H.264 profile. It fails if the requested codec or dual encodings are unavailable. For a VP8 comparison use the stage drill below without `MEET_STAGE_H264`. Omit `MEET_STAGE_NATIVE` to drive the canvas generator. Native camera simulation is restricted to the test-launched Chrome on loopback.
- The edge-loss profile closes the receiving service in an eight-seat scheduled room after measuring the original paths. It waits for all signaling sessions on both APIs to observe the next epoch. The harness explicitly resynchronizes, republishes the camera and synthetic screen, and verifies decoded tracks with both tones on the surviving SFU. This measures scripted recovery. It does not establish automatic recovery in the full page.
- The cascade profile compares a single service, the loopback factory and two independently registered OWS agents. All three use two presenters and 23 audience members. The factory keeps presenters on the origin and relays three tracks. OWS puts all receiving transports on the edge and relays four tracks, including both microphones. It uses two API processes for signaling, while presentation and chat commands go to one API. The test verifies selected ICE ports, worker reservations, decoded media, chat and slides. The OWS case also checks that departure releases both registries' objects and consumer reservations. All traffic stays on the same host.
- Run `MEET_STAGE_BROWSERS=2 node tests/perf/meet-qualification.mts /tmp/meet-reports gallery 30` to split local generators between two Chrome processes. This does not add CPU capacity. Record the host load, browser version, encoder and steady window. Use an idle host and run one profile at a time.

```sh
MEET_STAGE_HD=1 MEET_STAGE_NATIVE=1 MEET_STAGE_FOCUS=1 MEET_SHORT_LEASE=1 MEET_PEOPLE=25 MEET_STEADY_SECONDS=30 MEET_REPORT=/tmp/vp8.json node --test --test-force-exit tests/perf/meet-cluster-stage.mts
```

The separate broadcast fixture uses a private HTTP origin and an [edge cache](../../services/recorder/live-edge.ts). The edge coalesces concurrent misses and invalidates playlists on publication. It checks admission before every lookup, including cache hits. `MEET_BROADCAST_PLAYERS` selects 1–8 independent Chrome contexts, each playing four fragments. The edge then serves the configured playlist request loop. Compare `playbackTraffic` with `playlistOriginReads` separately. Repeated authenticated reads measure traffic to the origin and do not qualify concurrent playback.

### Isolating failures

```sh
# Compare the complete roster to the stage projection under the same load.
MEET_CLUSTER=1 MEET_MEDIA_PROFILE=control MEET_ROSTER=1 MEET_PEOPLE=2000 MEET_REPORT=/tmp/full.json node --test tests/perf/meet-media-room.mts
MEET_CLUSTER=1 MEET_MEDIA_PROFILE=control MEET_ROSTER=stage MEET_PEOPLE=2000 MEET_REPORT=/tmp/stage.json node --test tests/perf/meet-media-room.mts
# Resource intensive. Use a dedicated test host for the gallery.
MEET_STAGE_HD=1 MEET_STAGE_GRID=1 MEET_SHORT_LEASE=1 MEET_PEOPLE=10 MEET_REPORT=/tmp/grid.json node --test --test-force-exit tests/perf/meet-cluster-stage.mts
```

The HD drill waits five seconds for layer negotiation. It requires a P05 main resolution of at least 720 lines and P05 decoded frame rate of at least 25 across receiver intervals. The steady window uses one-second waits and measured elapsed times. Set `MEET_STEADY_SECONDS` from 5 to 7200. Any interval without new main video frames or audio packets fails, including during the other room's recovery. Check sender height, encoded fps and browser quality limitation reasons separately. The report includes the first twelve slow or low-resolution receiver intervals alongside the matching sender statistics. It also retains up to twelve intervals with the most affected receivers, the director load average, the actual interval duration and the number of constrained senders. The director load describes the local machine only. The HD generator assigns two people per page for up to eight publishers and four per page above that. `MEET_STAGE_SINGLE=1` disables the second camera encoding for comparison. The grid verifies nine cameras and four microphones per seat, including the primary pair. Extra tracks must show fresh packets and decoded frames or audio samples across the window. Bitrate and packet totals cover the primary pairs only. The worker CPU sample covers the first worker. The grid does not rotate speakers or add screen sharing. For separate generator machines use the private interface and forwarded loopback controls described in the [receiver guide](meet-media-room.md). No remote controls are used by the local runner.

The broadcast fixture mixes decoded audio with a synthetic desktop and camera inset. The player reads the playlist, appends the initialization data and fragments through Media Source Extensions and checks video progress and both tones. The playback timer starts with a program already buffered. It excludes capture and distribution latency. The request loop fetches playlists only. A production broadcast still needs OWS authorization, source switching, multiple renditions, distribution, revocation and sustained independent player measurements.

### Local samples on 2026-12-13

The following runs used Chrome 159 and an 11-core Apple M3 Pro on loopback. An interruption means a receiver interval without main audio packet or decoded video progress. The test fails even if P05 passes. New reports record up to twelve interruptions, including source, receiver, phase, sample duration and RTP and decoder deltas.

| Interactive run | Primary P05 | Result |
| --- | --- | --- |
| 25 dual VP8 publishers, native simulated camera, one pair per seat, 5 s | 180p at 14.59 fps | Failed, 21 senders reported bandwidth limitation at close |
| 25 dual H.264 publishers, one pair per seat, 15 s | 720p at 29.08 fps | Passed with five slow samples |
| 25 dual H.264 publishers, four voices and one camera per seat, 30 s | 720p at 29.10 fps | Passed with 125 subscriptions and no slow samples |
| Same focus configuration, 60 s | 90p at 4.86 fps | Failed despite continuous progress. 348 of 1,500 samples missed a target. All 25 senders reported HD at close, which missed the earlier drops. |
| 25 dual H.264 publishers in gallery, 180p thumbnails, 30 s | 180p at 0 fps | Failed with 63 interrupted samples |
| Same gallery with primary priority and 90p thumbnails capped at 5 fps, 30 s | 720p at 28.92 fps | Failed with one interrupted sample. All 275 extra subscriptions progressed over the window. 22 of 750 steady primary samples missed a quality target. |

- In the two-presenter comparison, the single SFU held 73 consumers. With cascade the origin held seven including three pipes, and the receiver engine held 69. All 25 heard both tones and all 48 tiles played in both runs. Join P95 was 477 and 428 ms respectively. A single short pair supports a claim about placement only. In a publisher ring, one pipe for each unique source can cost as much as direct delivery.
- Four independent playback pages each advanced 24 frames in one second at 720p with both tones. Six upstream HTTP reads (177,137 bytes) served 24 successful playback reads (708,548 bytes). The subsequent 100,000 edge playlist reads took 16.766 seconds with 12 upstream reads. Both depend on the publication cadence, cache residency and concurrency.

Earlier generator and origin observations follow for comparison.


- Using the interval check, four HD publishers on a single page produced P05 7.19 fps at 720p. A repeat with two per page produced P05 28.80 fps at 720p across 20 receiver intervals, with no slow samples and 3.940 s assisted recovery. Host load and process priority differed too. Keep both results when evaluating repeatability.
- The initial eight-publisher HD ring reached P05 720p at 29.91 fps. The second room resumed after 3.872 s with scripted assistance. At 25 publishers the main stream fell to P05 180p at 14.75 fps. Eight senders still reported HD at close and 19 reported bandwidth limitation. All 130 subscriptions in the ten-seat grid progressed over the window, but one primary interval stalled and P05 fell to 180p at 12.11 fps. These early samples used whole-window frame rates per receiver. The runner now checks individual intervals.
- For 2,000 connected seats, join P95 was 148 ms. Seat 2,001 received HTTP 409. All 2,000 read chat and slides after 500 posts. The stage responses totaled 13,212,261 uncompressed JSON bytes in 16.485 s. An earlier full-roster run used 1,332,932,071 bytes in 96.57 s. The roughly 99% byte reduction applies to this quiet audience. More publishers, raised hands and waiting participants increase the response. Host load differed between runs.
- In the eight-seat mixed run, one player decoded 1280 × 720 video with both tones and advanced 24 frames in one second. The local origin served 100,000 playlist reads in 15.198 s. This gives no concurrent viewer capacity estimate.

## What the tests prove

| Test | Pass criteria | Limit |
| --- | --- | --- |
| [OWS routing](../../apps/api/src/rtc-cluster.test.ts) (RTC-051) | A draining owner retains its room. New calls avoid it. A missing room moves once. Removal and invalid credentials prevent placement. A concurrent burst of 100 discoveries reads membership once and the next read sees the drain. | Real mTLS agents with stand-in media services |
| Two API listeners | A grant crosses API boundaries. Two people racing for the last seat get one success and one conflict. | One process with shared PostgreSQL |
| [Browser session](../../modules/meet/client/call/session.test.ts) (RTC-030, RTC-031) | 100 initially muted sources allocate no audio consumers. Unmuting one allocates one. When a camera leaves, a waiting camera can start without disrupting a screen. | Injected signaling and media device |
| [Roster](../../modules/meet/client/call/roster.test.ts) | A large connected room uses revision notices for arrivals. Other events, a failed read, small rooms and disconnected signaling retain a refresh path. | Tests scheduling separately from full roster transfer |
| [Publisher ring](meet-cluster-stage.mts) | Every publisher sends video and audio. Every receiver decodes the next sender's video and both tones. Chat crosses APIs and stays in its room. During loss of the other SFU, every interval has fresh frames and audio packets. The second room changes epoch and resumes. Both rooms release their media. | One incoming camera and microphone per seat. No gallery or full UI load |
| [Lease wave](meet-cluster-leases.mts) | All device identifiers cross the signed RPC and the mTLS agent. Omitting one per room from the next renewal expires only those devices first. | Generated identifiers without user sessions, transports, RTP or database admission checks |

The [deployment procedure](../../modules/rtc/README.md#running-meet-on-ows-media-machines) spreads separate calls across SFUs. A configured origin and edge may share one room. Each direction must still fit on its assigned machine. Use the [mixed and large-room drills](meet-media-room.md#large-room-drills) separately for a synthetic desktop, chat, presentation state and the 2,000-person admission and allocation checks. Live file presentations still need a single API process.

## Loopback observations on 2026-12-13

Apple M3 Pro, 11 cores, 36 GiB, Node 24.20.0. Two OWS API listeners serve alternating admissions. Each WebSocket uses the opposite API. Each of two media agents reaches its own native SFU with one worker. Four people negotiate at a time. Groups of up to 16 share a Chrome page and clone a two-tone audio fixture. Each publisher has its own transport, encoder and changing 320 × 180 canvas at 10 fps. These are low-motion sources.

With 100 publishers, all 100 receiving pairs decoded audio and video. In the first sample all 100 cameras gained at least 120 frames over 12.101 s. Aggregate received payload was 4.03 Mbit/s at 5,979 RTP packets/s. No signaling disconnect or interval without progress was observed in seven intervals. The highest closing jitter reading was 4 ms. The separate two-person room saw a new epoch after 5.234 s and resumed after 6.971 s. The drill stops its SFU, waits for both notifications, requests a snapshot, rebuilds transports and verifies playback. This includes polling and test-page setup. It does not measure unattended browser recovery or a network partition.

The 100-publisher repeat used Chrome 159.0.8154.59. The publisher setup P95 includes opening the session and publishing both tracks. The host joined during room creation. Worker CPU is a fraction of one core over the sample. It includes taking over the second room and excludes Chrome and the API.

| Metric | Repeat |
| --- | ---: |
| All publishers ready / additional time for subscriptions | 9.391 s / 15.738 s |
| Per-publisher setup P95 | 577 ms |
| Verified pairs / minimum new frames per camera | 100 / 155 |
| Sample length / intervals without progress | 15.452 s / 0 of 11 |
| Received RTP payload / packets per second | 4.02 Mbit/s / 6,070 |
| Sum of loss counter changes / maximum closing jitter | 0 / 2 ms |
| Surviving worker CPU / final resident memory | 29% / 46,160 KiB |
| Side room epoch notice / verified playback after shutdown | 9.363 s / 10.390 s |

Two recovery samples cannot establish a percentile. Compare the notice and playback times separately. The observed variation was mostly in the time until the epoch notice.

A separate 100-seat mixed run reached its media and chat checks but stalled during browser teardown and was stopped. After closing local test pages before the browsers, the repeat exited successfully. All 100 heard both tones and read chat and slide state. All 198 camera and synthetic desktop tiles decoded new frames over 5.238 s. Admission took 38.614 s with a P95 of 4.630 s, versus 380 ms in the [earlier run](meet-media-room.md#ows-measurements-on-2026-12-13). Chat POST P95 was 148 ms. At 70 joins the host reported a one-minute load of 12.35 and only 34 MiB free. Isolate the generators and repeat before setting a latency objective. These measurements do not isolate a cause for the variation.

For the separate lease wave, 50 rooms × 2,000 UUIDs would require a 3,903,723-byte request against a 524,288-byte signed body limit. Nine batches of at most 468,467 bytes renewed all 100,000 in 95 ms. A second pass renewed 99,950 in 90 ms. The injected clock expired 50, then 99,950. Timings include splitting and RPC but exclude constructing rooms and identifiers. A workspace check shared the host. The device count measures only the lease path.

## External comparisons

[LiveKit's single-node benchmarks](https://docs.livekit.io/transport/self-hosting/benchmark/) report these separate workloads on a Google Cloud c2-standard-16. These figures describe its own traffic and hardware. Use bytes per second for that table and bits per second for the Meet reports.

| Workload | Publishers | Subscribers | CPU | Outbound MB/s |
| --- | ---: | ---: | ---: | ---: |
| Audio room | 10 | 3,000 | 80% | 23 |
| Video meeting | 150 | 150 | 85% | 93 |
| Video broadcast | 1 | 3,000 | 92% | 531 |

A comparison must also match the subscriptions per receiver, bitrate, source motion, resolution, codec, active speakers and measurement time. The [Jitsi load driver](https://github.com/jitsi/jitsi-meet-torture/blob/master/src/test/java/org/jitsi/meet/test/MalleusJitsificus.java) separates room count, senders, participants and ramp. [Jitsi Last N](https://jitsi.org/jitsi-videobridge-performance-evaluation/) bounds forwarded video by recent speakers. Meet's camera backfill covers available slots only. [mediasoup sizing](https://mediasoup.org/documentation/v3/scalability/) counts consumers per worker. In a 100-seat room, subscribing to every other microphone and camera would mean 19,800 consumers before pipes, versus 200 in this ring.

## Broadcast qualification still open

[Zoom's webinar tiers](https://www.zoom.com/en/blog/zoom-webinars-expands-to-1-million-attendees/) distinguish panelists from attendees. [Teams capacity packs](https://learn.microsoft.com/en-us/microsoftteams/teams-add-on-licensing/attendee-capacity-pack) include 100,000 attendees. [Deutsche Telekom's tournament stream](https://aws.amazon.com/cn/solutions/case-studies/uefa-euro-2024-case-study/) reached 1.2 million concurrent devices. None of these figures specifies a comparable WebRTC subscription graph.

For a proposed 100-person stage and 100,000 viewers, keep the interactive stage on WebRTC. Select speakers, mix audio, render the screen or slide and encode a single program in multiple renditions for CDN distribution, following the [composition pattern](https://docs.aws.amazon.com/ivs/latest/LowLatencyUserGuide/multiple-hosts-broadcasting-client-vs-server.html). At an illustrative mean 2.5 Mbit/s, 100,000 viewers consume 250 Gbit/s or 112.5 TB per hour before overhead. Keep viewer counts and moderated questions separate from the stage roster. Require admission before promoting a viewer. Rendering a slide into the public program needs explicit broadcast authorization. It must not grant viewers access to the underlying file.

Proposed test sequence, separate from the measured results above.

1. Increase independent receiver hosts through 100, 250, 500, 1,000 and 2,000. Run one publisher first, then two, then vary the number of active speakers and visible cameras. Record P95 join, first audio, first frame, stalls, packet loss, jitter, CPU, memory and network use. Retain per-host evidence on failure.
2. Repeat on separate API and SFU machines with the deployed bus, TURN and realistic latency. Include simultaneous arrivals, reconnects, moderator removal, speaker rotation, screen changes, permission revocation, node drain, crash and network isolation. Check for stale grants and leaked consumers after departure.
3. Once production composition and distribution exist, use independent audience generators at 1,000, 10,000, 50,000 and 100,000. Measure sustained playback, startup, end-to-end delay, buffering, origin load, cache hits, questions and reconnection bursts. Fail over the encoder and origin during playback. Verify that viewer growth leaves stage subscriptions bounded.
