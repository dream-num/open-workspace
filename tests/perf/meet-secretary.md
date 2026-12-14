# Meeting secretary soak

This local test exercises MA2 and MA3 (AGH-114, AGH-175, AGH-300 and AGH-301). Use the repository's Node version with dependencies installed and all modules enabled. The test starts an isolated API, SQLite, an embedded worker, local media and call voice stand-ins, and scripted recognition, model and synthesis endpoints. It requires no provider keys.

```sh
WORKSPACE_FEATURES=all pnpm modules
node --test tests/perf/meet-secretary.mts
MEET_SECRETARY_CONTINUOUS=1 node --test tests/perf/meet-secretary.mts
MEET_SECRETARY_SECONDS=60 node --test tests/perf/meet-secretary.mts
MEET_SECRETARY_FAILOVER=1 MEET_SECRETARY_SECONDS=120 node --test tests/perf/meet-secretary.mts
MEET_SECRETARY_SECONDS=7200 node --test tests/perf/meet-secretary.mts
```

The first two commands after registration each take 30 minutes plus setup and teardown. The 60-second smoke test runs two short sections. The fault run injects a server error, a request exceeding its one-second timeout, a recovered primary returning an empty draft and a ten-minute rate limit. It checks that the last request includes both sections since the last nonempty draft. It also checks primary usage outcomes, successful fallback, and refusal of model configuration by a member. The two-hour run expects 3,408 passages, 720 answers, 240 interruptions and 24 drafts. The optional duration accepts multiples of ten seconds from 30 through 7,200. Test account sessions last three hours. For predictable timings run these commands one at a time.

## Workload and checks

Twenty-five people join a real Meet call through workspace capabilities and signaling. A host agent listens with notes on and answers direct questions. Every ten seconds three people speak concurrently, followed by a question from a rotating speaker. Every thirtieth round, starting with the first, the burst uses all 25 microphones. Once per minute the human host takes control during the burst and resumes before the question. Every third round a participant interrupts a separate long announcement.

In the default run, the host turns off notes every five minutes and requests a cumulative draft from the completed revision. During the break, recognition remains active and an extra remark must stay outside the transcript. Re-enabling notes must preserve the time origin. The continuous variant keeps notes on until the end. Each draft contains a repeated point and two actions with the same label and different citations. Assertions check draft identity on retry, distinct revisions, retained evidence, private reads, playback order, and the exact multiset of speakers and words.

A full run expects 852 retained passages, 180 complete answers, 60 cleared announcements, and six drafts or one continuous draft. The script fails on a missed ten-second slot, an interruption p95 above the project's 300 ms bound, or a turn or first-frame p95 at or above the two-second local target.

## Reading the output

- `SECRETARY_SAMPLE` shows the last six rounds, cumulative process CPU, heap and RSS in bytes and event-loop p99. This process includes test doubles and their request logs.
- `SECRETARY_MINUTES` measures submission through observed readiness, including polling. It includes the number of passages actually sent to the model. Each five-minute section should send exactly 142 new passages. The regular scripted model uses a 120 ms delay.
- `SECRETARY_REPORT` reports the real timed interval, latency distributions and totals. The turn stage comes from the voice session. First frame starts just before setting the question in the speech fixture and ends when the local voice sink reports audio, polled every 25 ms. Burst persistence includes a transcript read polled every 100 ms. Ordinary synthesis uses an 80 ms delay and 240 ms of audio.

The speech fixture injects synthetic microphone frames in bursts. The benchmark checks orchestration and delivery with known inputs. Real ASR accuracy, summary quality, physical playout, provider delays, WAN reliability and video capacity need separate qualification.
