# Meet media capacity

## Camera backgrounds on loopback

Use the workspace dependencies, the installed optional media service (including its mediasoup worker), Chrome and a production build with Meet enabled. Run from the repository root in a local test checkout with no external service settings. The [configuration](meet-backgrounds.config.ts) starts a local test directory, workspace, preview and one SFU. Ports 3011, 3012, 4383 and 39373 must be available. It uses a separate test workspace and generates temporary media credentials. Run one profile at a time.

```sh
pnpm build
WORKSPACE_TEST_EXPECT_MEDIA=ready MEET_BACKGROUND_SECONDS=20 pnpm exec playwright test --config=tests/perf/meet-backgrounds.config.ts -g 'camera backgrounds'
WORKSPACE_TEST_EXPECT_MEDIA=ready MEET_BACKGROUND_SECONDS=20 MEET_BACKGROUND_CORES=4 pnpm exec playwright test --config=tests/perf/meet-backgrounds.config.ts -g 'camera backgrounds'
```

Each run uses two Chrome contexts with a synthetic camera and microphone. The receiver samples slight blur, stronger blur, a custom solid image, a built-in living room photo and the unprocessed baseline, for the requested seconds **per mode**. Without a duration only the assertions run. Each JSON line gives the final dimensions, presented frames per second from playback counters, dropped frames and callback gaps longer than 350 ms. A gap is a rendering observation, not a WebRTC freeze counter. The core override changes the processor's starting tier by changing the reported core count. It does not isolate cores or emulate a slower CPU. This measures the local media path, not human segmentation accuracy or multi-party capacity.

See [cluster and publisher drills](meet-cluster.md) for the two-API, two-SFU failover test, the device lease load test and the comparison with open-source benchmarks.

See [large-room drills](#large-room-drills) for 2,000-person server measurements. Browser media has **partial** 500-person coverage. The [original loopback test](https://github.com/dream-num/open-workspace/actions/runs/46205413458) reached 499/499 receivers. The [integrated repeat](https://github.com/dream-num/open-workspace/actions/runs/46214735153) reached 253/499 on the same class of machine. A separate [private-network rehearsal](https://github.com/dream-num/open-workspace/actions/runs/46215582980/job/141198814528) verified the receiver wiring at 7/7. A [two-host private LAN run](https://github.com/dream-num/open-workspace/actions/runs/46227157659) subsequently delivered the same live source to all 499 listeners. The measurement covers one audio publisher on the specified hardware.

Run `node --test tests/perf/meet-media-room.mts` after installing the workspace, the optional media service and desktop Chrome. `MEET_PEOPLE` selects 4 through 2,000 distinct people and defaults to 8. `MEET_REPORT` names a private JSON file for the measurements. The dedicated [workflow](../../.github/workflows/meet-capacity.yml) runs a 32-person regression on standard hosted Ubuntu for pull requests. Release qualification is a separate manual dispatch selecting 500 and the standard hosted macOS installer image. It runs the same 32-person reference followed by the 500-person acceptance; a failing full profile fails that workflow. Run larger profiles separately from development services.

The optional `MEET_MEDIA_PROFILE=camera` profile adds the browser’s test camera alongside the native microphone. It applies the same desktop camera constraints as Meet (1280 × 720 and 30 fps preferred) and uses the regular single encoding and the same two native workers. Every listener selects both tracks on its own transport. The report keeps each receiver’s negotiated codec, dimensions, received packets, bytes and decoded-frame increase in the shared five-second interval. Each browser waits up to five seconds for its opening camera statistics before the common measurement. It records elapsed time using its monotonic clock and credits only deltas between two reports for the same stream with nondecreasing counters. Missing reports, stream replacement and counter resets fail the camera gate. Passing requires all listeners to play and decode fresh video as well as the original two-tone audio. Use the stage-specific reports to qualify the actual resolution, frame rate and room size.

Each synthetic workspace member has a separate signed-in session, HTTP join and WebSocket signaling connection. A native browser publisher sends a two-tone microphone signal as Opus. Each listener has its own ICE/DTLS connection and browser decoder. The listeners share a browser process in groups to limit the cost of unrelated interface rendering. Both profiles require the same call and epoch for every person, distinct endpoints, ICE on both native worker ports and refusal of the additional participant. The media registry must count one consumer per selected track per listener and one internal pipe per published track.

After the last join, every receiver must see fresh RTP packets and bytes in a shared five-second window. Web Audio checks both expected frequencies above the level at an intermediate frequency. The report includes per-listener counts, aggregate received RTP bitrate (excluding protocol overhead), per-worker CPU and resident memory, hardware, join and leave counts and timing. These results apply to the measured single-sender, audio-only, loopback selective-forwarding profile. Camera galleries, TURN, cross-host networks and recording require their own measurements.

On a [2-vCPU hosted Linux runner](https://github.com/dream-num/open-workspace/actions/runs/46201889097), 32 people joined in 3.32 s. All 31 listeners decoded both tones and received fresh RTP at a combined 1.02 Mbit/s. In the attempted 500-person profile the first listener was still receiving at 261 joins. Its ICE connection had failed by 325 while the separate publisher continued sending. A new signaling connection failed after 445 people had joined. This run did not qualify 500 people.

On the [next Ubuntu run](https://github.com/dream-num/open-workspace/actions/runs/46204124383), the 500 sessions all joined. Only 497 of the required 500 native consumers, including the internal pipe, were still active at the end of admission. The first listener still decoded the pattern at 325, and its ICE connection had failed by 389. Linux CPU pressure exceeded 98% by 261 clients, while available memory stayed above 3.9 GB at the checkpoints. The final shared audio window, extra-person refusal and departure checks were not reached.

On the [standard hosted macOS run](https://github.com/dream-num/open-workspace/actions/runs/46205413458), all 500 people joined the same epoch in 41.426 s and all 500 left in 27.142 s. The 501st entry was refused with HTTP 409. All 499 receivers decoded both tones on their own audio transports during the same 5.045 s. Their individual RTP increases ranged from 254 to 259 packets and 20,574 to 20,979 bytes, for a total rate of 16.599 Mbit/s. Both native workers carried media, each used 15% of one CPU in that window, and their resident memory was 46,656 and 46,720 KiB. The machine was an Apple M2 Pro VM with 5 vCPUs and 14 GiB RAM, running Chrome 158.0.8127.37 and Node 24.22.3. Its initial 32-person reference took 1.303 s to join, and all 31 receivers decoded the signal at 1.010 Mbit/s in total. These aggregate figures disclose no accounts or session data.

Requalify with a fresh full 500-person run before release whenever admission, authentication or signaling, data access, the media service, its native dependencies, the client or the workload changes in a way that can affect this profile. Record its exact tested commit, environment and completed private report in this document. Passing the Ubuntu regression alone provides no 500-person qualification. The Mac measurement used commit `f88587fbd5288b072e80b6625dff791e5e9faf95`; the SHA-256 of its private 500-person report is `eacb166593fba655345372b628a3ba9444087a4609fd824aedbd88489f511c8f`. A [second two-core attempt](https://github.com/dream-num/open-workspace/actions/runs/46205802003) again admitted 500 but retained only 496 native consumers when admission ended.

The later integrated [private Mac run](https://github.com/dream-num/open-workspace/actions/runs/46214735153) used the same workload, browser, worker package and VM type at commit `bd506233bd5b5e5e092e47c15161f5fc14dcfaa0`. All 500 joined and left, the extra admission returned 409, and the publisher continued to send. Only 253 of 499 receivers obtained fresh RTP and decoded both tones during the common final window. The machine reported 172 MiB free at 453 joins and the first receiver's ICE connection had disconnected. Of the other 246 listeners, 245 had no new packets or bytes and neither tone. One still showed both tones with no new packets or bytes. All 32 receivers on the first browser page missed the common window, and every subsequent page had at least one miss. This candidate failed the 500-person acceptance. The private result SHA-256 is `8379aeda79dba17855a60b33c6aac4edb4274d52be5258047551b52e348f1fd1`.

For a private multi-machine qualification, use dedicated Chrome profiles on the receiver machines with autoplay enabled and background throttling disabled as in the test. Bind Chrome debugging to loopback on each receiver and forward that port to the director over an authenticated SSH connection. Keep those connections and profiles exclusive to the test. Supply the comma-separated **local** control ports in `MEET_RECEIVER_PORTS` and the director's own, mutually reachable RFC 1918 address in `MEET_MEDIA_LAN_IP`. The director keeps its HTTP API, signaling and media management on loopback. Only the native workers' two media ports use the private interface. Workspace session cookies and admission grants stay on the director.

The manual run accepts exact audience counts in the order of `MEET_RECEIVER_PORTS`. For example, `MEET_RECEIVER_COUNTS=496,2` places 496 audience members in the first browser and two in the second for a 500-person, two-presenter room. The two presenters use the director’s separate publisher browser. The default divides the audience evenly. Every configured receiver browser must produce its assigned number of complete receipts. When a receiver browser shares the director’s machine, report which audience members used a physically separate host.

Listeners are assigned in turn to the available browsers. Each keeps its own authorization, native transport, decoder and report. Every receiver in a distributed run must also report a successful UDP candidate pair terminating at the chosen interface. The private report records each receiver’s browser and page, transport state before and after the window, selected UDP pair state, and offered and selected native port indices. Indices refer to the sorted native ports for this run; an unavailable selected port is recorded as -1. Addresses and login credentials are omitted. This distinguishes an inactive transport from a connected one with no fresh audio. Record the physical hosts separately and remove dedicated Chrome profiles and tunnels after the run.

The [eight-person rehearsal](https://github.com/dream-num/open-workspace/actions/runs/46215582980/job/141198814528) used one disposable Ubuntu VM with two separate receiver network namespaces, each without a default route. An authenticated SSH tunnel reached each dedicated Chrome on loopback. Four receivers on the first private interface and three on the second passed the actual UDP path, fresh RTP and two-tone assertions. All eight left, and the ninth was refused. This verified the distributed wiring on one physical host.

## Mixed meetings on OWS (RTC-019, RTC-032, RTC-051, RTC-052)

Use Node 24 and the installed Chrome with the workspace and optional media service installed from their lockfiles. Run one room at a time. Choose an unused report name in a private directory.

```sh
MEET_CLUSTER=1 MEET_MEDIA_PROFILE=mixed MEET_PEOPLE=32 MEET_REPORT="${TMPDIR:-/tmp}/meet-mixed-32.json" node --test tests/perf/meet-media-room.mts
```

The mixed profile has two presenters. Both send a patterned microphone. One sends a camera and the other a changing 1280 × 720 canvas as a screen track. This exercises screen publishing and forwarding without reading the operator's desktop. The presenters receive each other. Each audience member selects both video tracks and the first microphone. The report uses the existing camera counters for both video sources. Input dimensions can exceed the actual decoded resolution.

During the common media window the host creates a private slide file, starts a presentation and changes the slide. Up to 500 people post one unique message each, matching the history window. Everyone reads the entire conversation and checks the presentation file and current slide through the API. The host stops the presentation. The sample lasts at least five seconds and extends until these operations finish. Both joining and each activity phase use batches of four. Join time includes signaling and transport setup. It does not measure first audible speech. The chat percentile times the POST response. The separate [presentation test](../../apps/api/src/meet-present.test.ts) covers the collaboration WebSocket and access revocation.

With `MEET_CLUSTER=1`, a temporary PostgreSQL instance holds the OWS roster, room bindings and calls. The test uses the S3 stand-in, in-memory bus, one API and a joined mTLS media agent in the test process with four native workers for the mixed profile through 500 people. Without the flag, it uses SQLite and direct signed media RPC. The [two-agent test](../../apps/api/src/rtc-cluster.test.ts) uses two signed media stand-ins to verify that placement, draining, room loss and removal do not route one room's objects to another machine.

### Local measurements on 2026-12-13

The working tree based on `83c44c2d0` ran on one Apple M3 Pro with 11 cores, 36 GiB RAM, Node 24.20.0, Chrome 159.0.8154.59 and mediasoup 3.32.2 over loopback UDP. Hardware was shared with other local work. These are individual runs. The direct and cluster profiles also differ in storage.

| Route and sources | People | Room join time | Join P95 | Fresh audio | Fresh video tiles | Chat POST P95 | Received RTP, audio + video |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct, one mic | 32 | 1.422 s | — | 31/31 | — | — | 1.01 Mbit/s |
| Direct, one mic | 100 | 3.066 s | — | 99/99 | — | — | 3.24 Mbit/s |
| Direct, two cameras | 32 | 2.038 s | — | 32/32 | 62/62 | — | 11.65 Mbit/s |
| Direct, mixed | 32 | 2.455 s | 353 ms | 32/32 | 62/62 | 14 ms | 6.76 Mbit/s |
| OWS, mixed | 32 | 3.415 s | 431 ms | 32/32 | 62/62 | 18 ms | 7.72 Mbit/s |
| OWS, mixed | 100 | 14.981 s | 783 ms | 100/100 | 198/198 | 89 ms | 51.83 Mbit/s |
| OWS, mixed, pressure run | 150 | 56.728 s | 4,621 ms | 150/150 | 298/298 | 721 ms | 42.33 Mbit/s |

The 100-person repeat completed a 5.067 s sample. All 100 participants read the 100 messages and the selected slide, the extra join returned 409, and 100 left in 3.805 s. The 307 consumers included forwarding pipes. Worker CPU was 8%, 7%, 7% and 7% of one core. The received video resolutions were 640 × 360 and 960 × 540. The first 100-person attempt produced receipts but was interrupted during browser teardown and is excluded. The repeat explicitly closed transports before closing Chrome.

At 150 people all 150 message and slide reads passed, the 151st person was refused and all 150 left in 11.521 s. The sample extended to 19.253 s. All 298 tiles played, with at least 178 fresh frames each. The service counted 457 consumers and each worker used 9% of one core. The same computer ran the repository checks during the test. Chrome helper processes held open the browser output after the browsers exited. Two orphaned test crash handlers were stopped during teardown. The test runner eventually exited successfully. Treat this as a pressure observation. A clean repeat with separate receiver machines is needed before sizing a deployment.

These measurements do not qualify simultaneous publishing by everyone, real display selection, long meetings, end-user rendering of shared files, file presentations across API processes, WAN, TURN, recording or inference. For all-to-all audio alone, 100 active microphones and 99 subscribers per microphone require 9,900 consumers before video and forwarding pipes. Keep the participant limit tied to the measured workload.

## Large-room drills

Use Node 24, the installed workspace and the optional media service. These two profiles run on loopback without Chrome. The OWS fixture uses one API, PostgreSQL, a test bus and object store, one joined media agent and the native SFU. Four joins run at a time. A session opens with a one-use grant over its own WebSocket. The host reads the full roster. The test checks the extra admission, 500 unique chat posts, the entire visible history and the selected slide for every account. It fails on an early signaling disconnect. The host ends the call.

```sh
MEET_CLUSTER=1 MEET_MEDIA_PROFILE=control MEET_PEOPLE=2000 MEET_REPORT=/tmp/meet-control.json node --test tests/perf/meet-media-room.mts
MEET_CLUSTER=1 MEET_MEDIA_PROFILE=allocation MEET_PEOPLE=2000 MEET_REPORT=/tmp/meet-allocation.json node --test tests/perf/meet-media-room.mts
```

- `control` opens sessions without transports. Add `MEET_ROSTER=1` to read and validate one full roster per user after the room fills. The JSON byte count excludes compression and headers. This measures one wave with four outstanding reads, not sustained client polling.
- `allocation` also uses the real signaling, database and SFU path to allocate two send transports, two microphones, a camera, a screen and a receive transport per person. Each person subscribes to every track from another person. The test checks the remaining objects and leases after chat and slides. The senders supply fixture DTLS parameters. Consumers remain paused. There is no remote DTLS handshake, RTP traffic or decoding in this profile.
- The browser profiles above 500 require `MEET_RECEIVER_PORTS` and a private `MEET_MEDIA_LAN_IP`. Spread the work over dedicated hosts using the same controls as the LAN rehearsal. Stage smaller rooms first. Check packet and frame receipts, device memory, port availability, worker CPU and network egress at the intended bitrates. Repeat on TURN and during node loss. The browser `mixed` profile selects one microphone per listener, while `allocation` selects both.

At 2,000 people the test budgets 5 workers for one microphone, 9 for one microphone and camera, 13 for mixed and 17 for allocation. These are test inputs. They keep the standard 500-consumer ceiling and target 480 direct consumers per worker to leave space for source pipes and partially filled batches. Provisioning needs actual traffic measurements. Set `WORKSPACE_RTC_WORKERS` on the SFU and choose a shared WebRTC port per worker with `WORKSPACE_RTC_PORTS`. Each room stays on one SFU. With every microphone subscribed by every other person, audio alone would need 3,998,000 direct subscriptions. A few presenters with a listening audience are the target here.

### OWS measurements on 2026-12-13

Local Apple M3 Pro, 11 CPU cores and 36 GiB of memory, Node 24.20.0. A separate direct SQLite control comparison used 500 accounts before and after the large-room changes. Total join time fell from 5.498 s to 2.549 s and per-person P95 from 69 ms to 27 ms. The chat and slide phase took 4.715 s and 2.899 s respectively. These are individual observations.

A post-change OWS mixed browser run at 100 people took 8.337 s to join (P95 380 ms). All 100 receivers heard both tones and all 198 video tiles decoded frames in the 5.020 s sample. All 100 read chat and slides. Chat POST P95 was 27 ms. This browser run used one host and loopback.

In each large OWS run, 2,000 distinct people joined one meeting, the 2,001st received HTTP 409 and all 2,000 read the 500 messages and the selected slide. The timings start after account provisioning. Join times include WebSocket setup and, for allocation, creating the subscriptions. The P95 is per person in batches of four. The host end time measures the HTTP response, excluding asynchronous teardown.

| Profile | All joins | Join P95 | Chat POST P95 | Chat and slides | End |
| --- | ---: | ---: | ---: | ---: | ---: |
| Control | 35.084 s | 80 ms | 18 ms | 16.148 s | 609 ms |
| Allocation | 197.766 s | 1,020 ms | 21 ms | 19.302 s | 657 ms |
| Control with roster wave | 40.811 s | 100 ms | 21 ms | 21.028 s | 825 ms |

Allocation held 7,996 paused consumers plus 64 forwarding pipes across 17 native workers. This intentionally oversubscribed the host's core count for an allocation test. Targeted tests ran on the same host during part of that run. The roster wave overlapped repository checks and took another 96.570 s to return 1,332,932,071 bytes of uncompressed JSON to 2,000 callers. This cost makes full refreshes on a three-second timer impractical. The page now coalesces reads, skips idle polls in larger live calls and refreshes on changes, reconnect and visibility changes. A wave after a change still returns full rosters. These runs use the signaling client and capabilities directly. They do not measure 2,000 rendered pages or sustained join and leave churn.

## Recording and concurrent model requests

Use a disposable workspace with desktop Chrome, Node 24, the optional media service and, for the configured case, the recorder's FFmpeg and ffprobe. `MEET_CHROME`, `WORKSPACE_FFMPEG` and `WORKSPACE_FFPROBE` can name local executables. Set `MEET_DATABASE` to `sqlite` or `postgres`; PostgreSQL uses the repository's isolated test database. Start one run at a time.

```sh
MEET_PEOPLE=4 MEET_RECORDS=configured MEET_DATABASE=sqlite MEET_REPORT=/tmp/meeting-records.json node --test tests/perf/meet-media-room.mts
MEET_PEOPLE=4 MEET_RECORDS=absent MEET_DATABASE=postgres MEET_REPORT=/tmp/meeting-without-recorder.json node --test tests/perf/meet-media-room.mts
```

The configured profile accepts 2, 4, 8 or 16 people. Each person has their own account, endpoint and native transport. One microphone publishes an identifiable two-tone signal. The host records it, everyone sees the recording indicator and the extra join must be refused. After filing the original in Drive, the host starts a second recording of the same call and requests a transcript of the first. The controlled speech endpoint holds its reply after receiving the first recording's actual audio. Every listener must receive fresh RTP and decode both tones during a measured interval with the second microphone recording. The JSON report records the sampled duration, per-listener packet and byte counts, microphone duration and upload verification.

Once released, the speech endpoint returns a fixed passage. A controlled chat response cites its real segment ID. The saved minutes must cite the transcript revision and exact passage interval. A different participant cannot read the host's private minutes. Deleting the recording invalidates its prior export URL and the derived transcript and minutes. The recorder must release its temporary sessions and tracks. In the absent-recorder case, the host sees which service is missing, starting recording returns 503 and all listeners continue to receive RTP.

The December 3, 2026 runs used Chrome 145.0.7632.6, Node 24.22.3, mediasoup 3.32.2 and FFmpeg 6.1.1 on a Linux container on an Intel i7-14700 host. Linux reported 27 logical CPUs and about 21.5 GiB of RAM. Each cell below gives the number of listeners receiving fresh RTP and decoding both tones, followed by the per-listener RTP packet increase inside the overlap. Every room admitted and released the requested people and refused the extra join with HTTP 409. The four-person absent-recorder case passed on both databases.

| People | SQLite | PostgreSQL |
| --- | --- | --- |
| 2 | 1/1, 50 packets | 1/1, 50 packets |
| 4 | 3/3, 50 packets | 3/3, 50–51 packets |
| 8 | 7/7, 50 packets | 7/7, 51 packets |
| 16 | 15/15, 50 packets | 15/15, 50 packets |

For a separate four-person CPU model check, install the [optional speech service](../../services/speech/README.md), supply a local Whisper model directory, and use a test FFmpeg with the Flite speech-synthesis filter. The test synthesizes a sentence about a weekly report due Friday, records it from Chrome and checks for the words in the real transcript. It times the native decoder directly. Both RTP samples must fall inside a single unpaused CPU decode while the next recording is active. The minutes endpoint still returns a controlled response.

```sh
MEET_PEOPLE=4 MEET_RECORDS=configured MEET_DATABASE=sqlite MEET_SPEECH_MODEL_DIRECTORY=/path/to/operator-installed-model MEET_REPORT=/tmp/meeting-native-speech.json node --test tests/perf/meet-media-room.mts
```

The Whisper Base INT8 sample on this host used two CPU threads. A 10.120-second, 43,000-byte microphone recording produced three transcript passages. Starting 7 ms into a 1,072 ms native decode, all three listeners received eight additional packets and 798 bytes in a 160 ms window. The second recording contained 3.360 seconds of microphone audio. The transcript contained both “report” and “Friday”, and the saved minutes cited a source passage. These are a single synthetic speech sample and the timings for this host.

The [32-person native LAN reference](https://github.com/dream-num/open-workspace/actions/runs/46227157659) exercises network transport separately. The media registry enforces per-worker slots and endpoint leases. Room placement currently uses one configured media service, with workers inside that process. The SFU has no active-speaker observer or multi-SFU draining interface, and the browser currently sends a single encoding per track. Speaker-based selection, bandwidth-driven layer changes and placement across draining SFUs require implementation. Production model quality and throughput, deployment-specific network paths, authorization loss and alerting across a production pool, restore followed by timed retention, and the operator's redistributable media build still require qualification. [R9](https://github.com/dream-num/open-workspace/issues/49)

## Physical two-host recording of the capacity drill

The [private preflight](https://github.com/dream-num/open-workspace/actions/runs/46226505102) verified an authenticated loopback-only browser control tunnel between the Mac and a second physical Windows host running WSL. Media traveled directly over the private LAN to the two native worker ports. The [first 32-person reference](https://github.com/dream-num/open-workspace/actions/runs/46226891905) delivered both tones and fresh RTP to 31/31 listeners but failed the route assertion. Two WSL selected pairs still reported an in-progress consent check when sampled. The 500-person stage did not run.

The [corrected private drill](https://github.com/dream-num/open-workspace/actions/runs/46227157659) required each listener's same selected ICE pair to report success at both ends of the unchanged five-second audio measurement. Each boundary allows up to eight seconds for that pair's consent check. A change of pair, a wrong native port, a missing tone or a missing RTP delta fails the profile. The reference passed with 16 Mac and 15 WSL listeners, 32 joins and departures, and the 33rd person refused.

The Mac director and publisher used an 11-core Apple M3 Pro with 36 GiB and Chrome 158.0.8127.89. The WSL receiver host exposed 27 logical processors and 21.5 GiB to Linux and used Chromium 145.0.7632.6. In the full room, all 250 Mac and 249 WSL listeners received 258–259 new packets (20,898–20,979 bytes) and decoded both tones over the assigned private UDP path in the same 5.051-second window. All 500 joined in 50.705 seconds. The 501st received HTTP 409, and all 500 left in 27.198 seconds. The two mediasoup 3.32.2 workers used 57% and 56% of one CPU during the window. Aggregate payload throughput was 16.52 Mbit/s. No receiver disconnected before measurement.

The measured source was `bd6681db5f4b9c11e31e23148cf8cdcb8384620a`. The native worker's SHA-256 was `d104b41b61e09f2c9d65c2ceb9f09e13f011b2fdb073b28638b2bf4cff9e7102`. The full JSON receipt SHA-256 was `f80753f980fca11cffdb4f48e97688c0816ded2dd708b9091989d4e1863b5d97`. The downloaded private archive matched GitHub's SHA-256 `0046771e50735b0afcdc77a7e3368ff4d04e0f3eb260b283e5a2b500a1405417`. The archive includes the two fixture and lockfile digests. Multiple simultaneous publishers, video and Internet paths need separate qualification.

## Camera and microphone

The four-person loopback reference at `bacf1db893c12bbce16583951b5c452d2c650c97` used Chrome 158.0.8127.89 on the Mac and two native workers. The Chromium test camera reported 1280 × 720 at 20 frames per second. All three receivers played a 320 × 180 VP8 stream and decoded 101 fresh frames each. The director measured 5.005 seconds. Each receiver measured 5.064–5.065 seconds between reads on its own monotonic clock. Each also received new Opus packets and decoded both microphone tones. The fifth person received HTTP 409 and all four people left. The private JSON receipt has SHA-256 `25285999c5c8a603ea85e68afd38bcf56223fb74b0d5323f3b0dc1112c36b822`.

With two dedicated receiver hosts, `MEET_RECEIVER_ROUTE=strict-udp` keeps the original UDP acceptance and gives Chromium the normal service offer. The `service` profile gives Chromium that identical offer and records its choice of UDP or the native TCP fallback. The separate `udp-only` probe gives the browser only UDP candidates actually returned by the signed-in session. Every profile requires the same selected pair at both ends of the sample, a successful connected state and the exact offered host address, native port and transport protocol. The report retains the selected protocol and worker port index for the publisher and each receiver. Private addresses and candidate identifiers stay inside the test.

The [first two-host camera reference](https://github.com/dream-num/open-workspace/actions/runs/46236994115) failed its strict-UDP check. All 32 people joined and left. The 33rd was refused. All 16 Mac and 15 Windows/WSL receivers decoded both tones and received 100–102 new VP8 frames at 480 × 270 during the director’s 5.020-second sample. Two WSL receivers retained an established TCP pair on the assigned media worker at both boundaries. The other 29 used UDP. The 500-person stage was gated. The 32-person JSON receipt has SHA-256 `7b29b66a7dd078b20be71e1bb33e5bfb58f4b241de831217eb76f82340dab406`.

### One camera and microphone with 500 people on a private LAN

The [physical camera qualification](https://github.com/dream-num/open-workspace/actions/runs/46243267487) used the same source, native worker and two named hosts for all three consecutive stages. Each listener opened a separate signed-in connection, played the VP8 stream, decoded new frames, received new Opus packets and decoded both microphone tones. Each receiver and the publisher kept the same successful ICE pair on the offered service address, protocol and worker port across the measurement.

| Room and offer | People joined / left | Receivers on Mac + WSL | Verified routes | New VP8 frames per receiver | Director's measurement |
| --- | ---: | ---: | --- | --- | ---: |
| 32, only the service's UDP candidates offered | 32 / 32 | 16 + 15 | 31 UDP | 101–102 at 480 × 270 | 5.017 s |
| 32, normal service offer | 32 / 32 | 16 + 15 | 31 UDP | 101–102 at 480 × 270 | 5.014 s |
| 500, normal service offer | 500 / 500 | 250 + 249 | 499 UDP | 61–63 at 320 × 180 | 5.151 s |

All three stages refused the additional person with HTTP 409. The service offered UDP and TCP in the two normal stages. Chromium selected UDP in this run. The earlier strict-UDP result above records the two genuine TCP selections. Every listener had a playing video element with a positive intrinsic size. The frame counts come from each decoder's RTP counters between reads.

In the full room, one browser captured a 1280 × 720 test camera at 20 fps and encoded 104 new frames. The 499 subscribers received 10.42 Mbit/s of video RTP payload and 16.44 Mbit/s of audio RTP payload together. Each media worker used 73% of one CPU and about 58 MiB of resident memory. Joining took 118.149 s, and leaving took 45.644 s. No connection closed before measurement. Per-browser sample intervals were 5.231–5.239 s on macOS and 5.157–5.172 s on WSL. The director ran on an 11-core Apple M3 Pro with 36 GiB, using Chrome 158.0.8127.89. The paired Windows host exposed 27 logical processors and 21.5 GiB to WSL, using Chromium 145.0.7632.6. These were shared development machines with other background processes during the run.

The workload source was `9dbce98166a5ed6485a616aa311fed5003747e44` with mediasoup 3.32.2 and native worker SHA-256 `d104b41b61e09f2c9d65c2ceb9f09e13f011b2fdb073b28638b2bf4cff9e7102`. The 500-person JSON SHA-256 is `21a5b966535d8292d49b4138057b36370596cb4fe13b4e17a16e5719d0550128`. The [private measurement archive](https://github.com/dream-num/open-workspace/actions/runs/46243267487/artifacts/15304052785) matched GitHub's SHA-256 `156ff52aadd753790969ef4dd7a400c378b8655d707e6ea2f1981588cbfec62e`. It contains all three stage measurements and separate cleanup receipts. Qualification for many simultaneous camera publishers, TURN relays, WANs and sustained sessions requires separate measurements.

### Two simultaneous camera publishers

Select `MEET_MEDIA_PROFILE=two-cameras` for the opt-in qualification. Two distinct signed-in presenters each send microphone and camera tracks and receive the other presenter. Each audience endpoint decodes the first presenter's microphone and both camera feeds. The workload checks the producer identity of each tile, then measures new packets, bytes and decoded frames from that tile within the common sample. At 500 people this is 998 video tiles and 1,498 direct subscriptions before cross-worker pipes. The two-camera profile starts four native workers at the service default of 500 consumers each. The audio and single-camera profiles use two workers. Each run checks every configured worker port and records the actual consumer count. The same admission, leave and private-network checks apply to this profile.

In the [two-host private LAN run](https://github.com/dream-num/open-workspace/actions/runs/46273033470), two publishers sent separate VP8 videos. The audience split evenly between the Mac and the 27-processor WSL machine. The Mac also ran both presenters, the API and two native media workers. The workload ran at `6fd99aa6030ef231e3e854f4ce9f41a84749db91` with Node v24.22.3, macOS Chrome 158.0.8127.89 and Linux Chromium 145.0.7632.6.

| People | Joined / left | Verified video tiles | Fresh frames per tile | Video RTP payload | Measurement |
| ---: | ---: | ---: | --- | ---: | ---: |
| 32 | 32 / 32 | 62 / 62 | 101–102 at 480 × 270 | 10.49 Mbit/s | 5.012 s |
| 100 | 100 / 100 | 198 / 198 | 101–103 at 640 × 360 | 53.80 Mbit/s | 5.040 s |

Every receiver decoded both test audio tones in the measurement window. Both stages refused the additional participant with HTTP 409. At 100 people the two native workers used 21% and 20% of one CPU. All 100 joined in 6.537 seconds and left in 1.744 seconds.

In the attempted 500-person stage, 330 people completed media setup before another receiver received a media-unavailable error. At the 326-person checkpoint the first listener was still playing and decoding both cameras. No signaling connection had closed. The director reported 135 MiB free and a load average of 20.5 on 11 cores. The stage ended before the common measurement, the extra admission and the departures.

The [three-host repeat](https://github.com/dream-num/open-workspace/actions/runs/46281773122/job/141405356028) used the same workload commit, browsers and mediasoup 3.32.2. The 11-core, 36 GiB M3 Pro ran both presenters, the API and two media workers. Two WSL hosts with 19 and 27 logical processors and 21.5 GiB each split the audience equally. Each Linux browser container had a 12 GiB memory limit, 2 GiB of shared memory and a limit of 2,500 tasks.

| People | Joined / left | Audience per Linux host | Verified video tiles | Fresh frames per tile | Video RTP payload | Measurement |
| ---: | ---: | ---: | ---: | --- | ---: | ---: |
| 32 | 32 / 32 | 15 | 62 / 62 | 101–102 at 480 × 270 | 10.67 Mbit/s | 5.032 s |
| 100 | 100 / 100 | 49 | 198 / 198 | 101–103 at 640 × 360 | 51.30 Mbit/s | 5.039 s |

All receivers decoded both audio tones over UDP on the private LAN. Both stages refused the extra admission with HTTP 409. At 100 people admission took 6.390 s and departure took 1.255 s. The two workers used 22% and 21% of one CPU during the common sample. The [director archive](https://github.com/dream-num/open-workspace/actions/runs/46281773122/artifacts/15318748559) contains both complete reports and progress from the 500-person attempt. The SHA-256 of the 100-person JSON is `1d35d56e5e647a2272b98c22b10d29f74206bfefa392d14d6bd88ac1fd24b07b`.

At 500, 228 people completed media setup before a browser page, context or browser closed while another receiver was connecting. There had been zero signaling disconnects. At the last checkpoint (198 joins), the first audience member was playing both cameras at 1280 × 720 with both audio tones. The director reported 154 MiB free and a load average of 5.4. The [27-processor receiver's samples](https://github.com/dream-num/open-workspace/actions/runs/46281773122/artifacts/15319121214) reached 9.217 GiB and 449 tasks inside the container, with 10.7 GiB still available to WSL. The 19-processor runner went offline before uploading its samples. The observed error does not distinguish a renderer exit, a broken browser control connection or a host or container resource limit.

Qualification for 500 people with two cameras remains open in [#828](https://github.com/dream-num/open-workspace/issues/828). A repeat needs receiver telemetry that survives loss of either host. Capture each container's memory-limit and task-limit events, shared-memory use, browser exit and control connection status on the director. Stage intermediate room sizes before another 500-person attempt, keeping both presenters, both worker ports, all 998 fresh tiles and the common sample. WAN qualification is separate.

### Four workers on the two available LAN hosts

With `win1` offline, [the replacement run](https://github.com/dream-num/open-workspace/actions/runs/46288116182/job/141425298740) used `leon_mac` for both presenters, four native media workers and half the audience. The other half ran on `win-univer`. Each worker retained the service limit of 500 consumers. The [director archive](https://github.com/dream-num/open-workspace/actions/runs/46288116182/artifacts/15321391423) includes the workload revision, host inventory, receiver samples and complete reports for the three measured rooms.

| People joined and left | Playing camera tiles | New decoded frames per tile | Counted consumers | Common sample |
| ---: | ---: | ---: | ---: | ---: |
| 32 | 62 / 62 | 101–102 | 103 | 5.020 s |
| 100 | 198 / 198 | 100–102 | 307 | 5.030 s |
| 150 | 298 / 298 | 101–103 | 457 | 5.050 s |

In each room, all participants decoded both audio tones, kept a verified UDP connection and left. The extra admission returned HTTP 409. Receivers used all four worker ports. At the 200-person stage the director stopped after losing contact with the Linux receiver. The runner also went offline before it could report its exit reason. The last received sample recorded 0.83 GiB of its 12 GiB container limit and zero out-of-memory events. Larger stages, including 500, did not run. The [open qualification](https://github.com/dream-num/open-workspace/issues/828) retains the full 998-tile requirement.

## In-call file presentation bandwidth (MP1; AGH-138)

Presenting a workspace file inside a Meet call (`meet.present.start` and `meet.present.view`) delivers only validated Univer `liveshare.operation` view frames over the file's collaboration WebSocket (`/universer-api/comb/connect`), rather than encoding and forwarding a full-resolution video stream of the presenter's screen. After the follower loads the document once on join, steady-state following carries only the presenter's throttled view operations (`meet.presentationThrottleMs`, default 200 ms).

Measured on macOS (Node v24.20.0, SQLite, in-process Univer collaboration runtime) against the live API and WebSocket collaboration endpoint with one presenter and one follower receiving every broadcast `liveshare.operation` JSON frame:

| Workload | Measured view operations / min | Measured bytes / follower / min | Avg bytes / op | Steady-state bitrate | Compared with 720p screen share (0.8–1.2 Mbit/s, 6.0–9.0 MB/min) | Compared with 1080p screen share (1.5–2.5 Mbit/s, 11.25–18.75 MB/min) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 40-slide deck (40 slide switches, 120 pointer updates, 4 zoom ops) | 164 | 75,298 B (73.5 KiB) | 459 B | 10.04 kbit/s | ~80× – 120× lower (98.7%–99.2% reduction) | ~149× – 249× lower (99.3%–99.6% reduction) |
| 10,000-row × 6-column workbook (120 scroll ops across rows 0–9,950, 20 `scroll-to-range`, 6 sheet switches, 4 zoom ops) | 150 | 75,233 B (73.5 KiB) | 502 B | 10.03 kbit/s | ~80× – 120× lower (98.7%–99.2% reduction) | ~150× – 249× lower (99.3%–99.6% reduction) |

The 720p (1280 × 720) and 1080p (1920 × 1080) video screen-sharing baselines are standard WebRTC screen-capture bitrates (0.8–1.2 Mbit/s and 1.5–2.5 Mbit/s at 15–30 fps) rather than live loopback captures; live multi-host screen-share video captures remain separate from this operation-stream measurement. One-time initial snapshot loading scales with document size on join and is amortized over the duration of the presentation; steady-state operation bandwidth stays independent of slide count and workbook row count (~10 kbit/s per follower).
