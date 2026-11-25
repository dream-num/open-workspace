# Recording design

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The recorder is an optional service reached by URL.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

Each artifact module registers its authoritative resource placement, source and revision with `ARTIFACT_PERMISSIONS`. W5 reads current grants. Sharing checks both the artifact and its source. R5 to R7 register the scheduler’s task authorities and current region policy before their services can process a delegated job. Their checks retain the service, task, requesting person, parent call, resource revision and model in the audit.

## R5: recording and playback

What records a call, keeps it, and lets whoever may play it (RTC-027, RTC-035, RTC-037 to RTC-042, RTC-048, RTC-062). Contracts: [`recorder-service.ts`](../../platform/core/src/recorder-service.ts), what the workspace and a recorder say to each other, the exits of [`media-service.ts`](../../platform/core/src/media-service.ts), a recording's view in [`call-artifacts.ts`](../../platform/core/src/call-artifacts.ts), and the port [`call-exits.ts`](../../platform/server-core/src/call-exits.ts) by which rtc lends a call's tracks.

```mermaid
flowchart LR
  H["Host: recording.recording.start"] --> S["service.ts"]
  S -->|"rows, events, the queue: one transaction"| D[("recording_recordings")]
  S -->|"CALL_EXITS: tracks, exits"| R["rtc"]
  R -->|"exit.create, exit.resume, lease.renew"| M["Media service"]
  S -->|"session.open, track.add, track.start"| C["Recorder"]
  M -->|"RTP, SRTP off the host"| C
  Q["recording.finalize queue"] -->|"session.finalize, objects"| C
  Q -->|"bytes checked by SHA-256"| B[("Store: area recording")]
  P["Player, download"] -->|"every request authorized"| S
```

| Part | File | Does |
| --- | --- | --- |
| The recording's row | `server/repository.ts`, `platform/database/src/*/recording.ts` | One row per recording with its tracks, marks, delivered objects and gaps (migration 220). A call has at most one recording in progress: a partial unique index holds it on both databases, so starting twice, even from two processes, answers the first (RAT-19). Every change replaces the row at the revision it read |
| Starting | `server/service.ts` | A host's act where `recording.allowed` holds, through `ARTIFACT_PERMISSIONS.record`, audited. Refused `not_configured` without a recorder or a media service, `unsupported` where the call's media is end-to-end encrypted, which a server recorder cannot read (RTC-035, RAT-18). The calls of the workspace are encrypted in transit only, and every answer says so: `encryption: "transport"` |
| Capture | `server/service.ts` | Live media, not queued (RTC-062). Each process follows the recordings in progress every two seconds and on every change rtc reports of a call's media. For each track the mode wants (`audio`: microphones and shared-screen audio; `tracks`: cameras and screens too), the recorder is asked for an address; it is checked against `recording.exitAddresses`; rtc makes a paused exit there; the recorder is told what it receives; and only once it answers ready is the exit resumed (RTC-038). An address no deployment allows fails the track with the reason and sends nothing (RAT-19). Off the media service's host an exit is SRTP, its key made again from the recorder's secret and the exit's operation, so that it is kept nowhere |
| The timeline | `server/service.ts` | One start in UTC, the workspace's clock when the recorder opened its session, and every time after it in milliseconds from there, as the recorder counts. Joins, leaves, mutes, a new media epoch, a segment the recorder says was cut and the stop are marks; each track keeps its source, its device's account and its epoch; a track published again under a new epoch is a track of its own (RTC-039, RAT-20). A track's source says which device sent it, never who spoke |
| Leases | `server/service.ts`, `modules/rtc/server/media.ts` | The exits of a recording belong to the recorder session `recording:<id>` at the media service and are leased as a device's media is: renewed with every follow, for ten seconds, so that a workspace that stops following stops the recording's media within that time |
| Stopping | `server/service.ts` | By a host, or by itself when the call ends: the exits close, the recorder stops capture, and the recording becomes `finalizing` with its task in the recording queue in the same transaction. One stopped before anything was captured is `failed` |
| Finishing | `server/service.ts`, `server/index.ts` | A task of the queue `recording.finalize` (two at once, fifty waiting per organization, a circuit breaker after five failures), run as whoever stopped it. While the recorder muxes it waits (`RetryLater`). Each delivered file is copied into the store's `recording` area, streamed, and kept only when its SHA-256 is the one the signed manifest named. `ready` only when every track the recording followed has a joined, playable file and no lost segment; `partial` when some valid media was kept, its gaps on the timeline; `failed` with none (RTC-040, RAT-21). Whether a transcript follows is `recording.transcription`, decided then and carried by the event (RTC-048). The recorder's copy is then discarded |
| Reading and playing | `server/service.ts`, `server/index.ts` | Every read, play, range, download, export and share asks `ARTIFACT_PERMISSIONS` again, so a share taken back or a deletion stops an address given before (RTC-041, RAT-22). The player and downloads read through `GET /workspace-api/recording/recordings/:id/objects/:name`, with ranges, `private, no-store`; downloading is exporting, an editor's right. Nothing is in Drive or Office: the files are delivered without them |
| Access | `server/index.ts` | `recording.recording` is registered with `ARTIFACT_PERMISSIONS`: its owner is whoever started it, its source the call's origin. Nobody else, host, administrator or participant, reads it without a grant (RTC-027). `recording.recording.share` grants through the authorization module, and asks the right to share the origin as well |
| Lifecycle | `server/service.ts` | The owner deletes; `recording.retentionDays` removes what ended longer ago, hourly. The row stays, marked deleted, and its bytes go once it no longer names them (RTC-042) |
| Meet | `modules/meet/client/Recording.tsx` | The pill everyone in a recorded call sees, the Recording panel where a host starts and stops it behind the two dialogs Google Meet shows, and a meeting's recordings in its details, playable by whoever may read them |

### Capabilities and events

| Capability | Kind | Answers |
| --- | --- | --- |
| `recording.call.get` | query | Whether a call one is in is recorded, whether one may start or stop it and why not, and `encryption` |
| `recording.recording.start`, `.stop` | command | The same, after starting or stopping. Start is `not_configured` without a recorder |
| `recording.recording.get`, `.list` | query | A recording one may read, with tracks, marks, gaps, files and one's rights; the recordings of a call or of an origin's calls |
| `recording.recording.export` | query, audited | The files with their digests and the address each is downloaded from |
| `recording.recording.share`, `.delete` | command | A grant; deleting, by its owner |
| `recording.permission.check` | query | R1's check of one action |

Events: `recording.call.changed` (on the call, to everyone in it), `recording.recording.ready`, `.partial`, `.failed`, `.shared`, `.deleted`.

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `recording.recorderUrl` (`WORKSPACE_RECORDING_URL`), `recording.recorderSecret` (`WORKSPACE_RECORDING_SECRET`) | The deployment's | None: recording is not configured | Section 9.2 |
| `recording.recorderTimeoutSeconds` | The deployment's | 10 | Ours, as `rtc.mediaTimeoutSeconds`; a request to the recorder starts a process at most |
| `recording.exitAddresses` | The deployment's | `127.0.0.1`, `::1` | RTC-038: an allowlist; the host itself is where a light deployment runs its recorder |
| `recording.transcription` | The organization's | `off` | Section 9.1: whether transcription starts by itself is set explicitly by an administrator |

### Left for the packages that follow

- R6: transcription starts from `recording.recording.ready` or `.partial` where the event says `transcription: "follows"`, reads the audio with `ARTIFACT_PERMISSIONS.job` as the `recorder`'s successor `speech`, and registers `transcription.transcript` with the recording as its source.
- R9: capacity of the recorder and of exits measured; composed layouts.

## Open

- **Where a finished recording appears.** Google Meet saves a recording to the organizer's Drive and shares it with the meeting's guests in the organization. Here it stays in the recording module's own store, owned by whoever started it and shared by its owner, as RTC-027 and RTC-041 ask, and Drive lists nothing of it. Whether, with Drive installed, a recording should appear there as a linked file, and whether a meeting's guests should get a grant by default, is not settled by the documents.
- **A recording outlives the one who started it.** The finishing task runs as whoever stopped it, or as whoever started it when the call ended by itself; if they left the organization in between, the task is refused and the recording stays `finalizing`. Who owns a recording then is not settled.
- **Exits are leased for ten seconds**, renewed every two: ours, not a published default, so that a missed follow or two do not cut a recording. To be measured with R9 and made a setting.
- **The recorder's readiness** is FFmpeg running for a quarter of a second, not a socket known to be bound (services/recorder).
- **Playback reads are audited.** Every range a player asks is a check of `ARTIFACT_PERMISSIONS`, which records each in the audit log. Whether reads should be recorded once a session is not settled.
- **Video playback in Meet.** The meeting's details play the first file of a recording as audio; a `tracks` recording's video tracks are delivered and exported, not yet played there.
