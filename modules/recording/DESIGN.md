# Recording design

Selecting Recording installs Calls. Call participation and permission to access the resulting recording are separate.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

The recorder is an optional service reached by URL.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

Each artifact module registers its authoritative resource placement, source and revision with `ARTIFACT_PERMISSIONS`. W5 reads current grants. Sharing checks both the artifact and its source. R5 to R7 register the scheduler’s task authorities and current region policy before their services can process a delegated job. Their checks retain the service, task, requesting person, parent call, resource revision and model in the audit.

Recording reserves automatic transcription in the transaction that accepts the recording when the organization has opted in and the meeting names a current member as organizer. If the organizer started the recording through a program, the saved task keeps the original grant. If a co-host started it, the task belongs to the organizer on the authority of the organization's policy. It receives no session or grant from either co-host. Each provider submission still checks the registered organizer, current membership, source access, residency and model policy. With Drive installed, the filing event identifies the organizer's authoritative recording revision. Without Drive, the recording keeps its original access rules. At the queue limit capture still starts, and the recording and completion event report `queue_full`. A capture without an admitted task never reports `follows`. A duplicate terminal event cannot release a later wait.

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
| Leases | `server/service.ts`, `modules/rtc/server/media.ts` | The exits of a recording belong to the recorder session `recording:<id>` at the media service and are leased as a device's media is: renewed for ten seconds after the recorder confirms its session is open. A lost workspace or recorder control connection lets the media lease expire. On reconnection the workspace checks the old exit and, if it expired, files the retained audio as partial with an interruption mark |
| Stopping | `server/service.ts` | By a host, or by itself when the call ends: the exits close, the recorder stops capture, and the recording becomes `finalizing` with its task in the recording queue in the same transaction. One stopped before anything was captured is `failed` |
| Finishing | `server/service.ts`, `server/index.ts` | A task of the queue `recording.finalize` (two at once, fifty waiting per organization, a circuit breaker after five failures), run as whoever stopped it. While the recorder muxes it waits (`RetryLater`). Each delivered file is copied into the store's `recording` area, streamed, and kept only when its SHA-256 is the one the signed manifest named. `ready` only when every track the recording followed has a joined, playable file and no lost segment; `partial` when some valid media was kept, its gaps on the timeline; `failed` with none (RTC-040, RAT-21). Whether a transcript follows is `recording.transcription`, decided then and carried by the event (RTC-048). The recorder's copy is then discarded |
| Reading and playing | `server/service.ts`, `server/index.ts` | Every read, play, range, download, export and share asks `ARTIFACT_PERMISSIONS` again, so a share taken back or a deletion stops an address given before (RTC-041, RAT-22). The player and downloads read through `GET /workspace-api/recording/recordings/:id/objects/:name`, with ranges, `private, no-store`; downloading is exporting, an editor's right. Without Drive or Office the files are delivered all the same |
| Access | `server/index.ts` | `recording.recording` is registered with `ARTIFACT_PERMISSIONS`: its owner is whoever started it, its source the call's origin. Nobody else, host, administrator or participant, reads it without a grant (RTC-027). `recording.recording.share` grants through the authorization module, and asks the right to share the origin as well. With Drive installed this holds until it is filed there (below) |
| In Drive | `server/drive.ts`, `server/service.ts`, `server/permissions.ts` | With Drive installed, as Google Meet does (below): the finishing task files a `ready` or `partial` recording in its organizer's Drive, shares it, says so with `recording.recording.filed` and tells its owner and starter. From then on every check of it is its Drive file's |
| On the Calendar event | `server/drive.ts`, `modules/calendar/server/attachments.ts` | With Calendar installed too, the finishing task asks `CALL_EVENTS`, as the organizer, to attach the Drive file to the organizer's events that hold the meeting and were on when it started (below) |
| Where it may be made | `server/residency.ts` | With the region module installed, a host's start asks the residency check for `process` and `store` at the recorder's region (`recording.recorderRegion`) and `store` at this deployment's store, refused with the reason and audited; the call's status says so before Start is pressed; the queue asks for the store again before copying, and fails the recording where the policy no longer allows it. A recorder whose region nobody declared meets no policy that limits (RAT-28) |
| Lifecycle | `server/service.ts` | The owner deletes; `recording.retentionDays` removes what ended longer ago, hourly. The row stays, marked deleted, and its bytes go once it no longer names them (RTC-042) |
| Meet | `modules/meet/client/Recording.tsx` | The pill everyone in a recorded call sees, the Recording panel where a host starts and stops it behind the two dialogs Google Meet shows, and a meeting's recordings in its details, playable by whoever may read them |

A separate maintenance pass checks finalizing recordings in bounded pages at startup and hourly. Media exits continue to renew while it runs. Older versions could leave one linked to a completed finalizer that saw capture still in progress. The pass matches the receipt to the original workspace, kind and recording ID before continuing work under the same principal and grant. It rechecks the receipt when committing the replacement task and recording revision together. The worker requires current write access before touching media, storage or Drive. A missing receipt leaves the recording untouched. The usual finalizer reports a lost recorder session as failed and verifies any audio or video it can still retrieve.

### Capabilities and events

| Capability | Kind | Answers |
| --- | --- | --- |
| `recording.call.get` | query | Whether a call one is in is recorded, whether one may start or stop it and why not, and `encryption` |
| `recording.recording.start`, `.stop` | command | The same, after starting or stopping. Start is `not_configured` without a recorder |
| `recording.recording.get`, `.list` | query | A recording one may read, with tracks, marks, gaps, files and one's rights; the recordings of a call or of an origin's calls |
| `recording.recording.export` | query, audited | The files with their digests and the address each is downloaded from |
| `recording.recording.share`, `.delete` | command | A grant; deleting, by its owner |
| `recording.permission.check` | query | R1's check of one action |

Events: `recording.call.changed` (on the call, to everyone in it), `recording.recording.ready`, `.partial`, `.failed`, `.filed`, `.shared`, `.deleted`.

### Where a finished recording goes (R5, the owner's answer of 2026-11-25: follow Google Meet)

Google Meet: "Recordings are saved to a "Meet Recordings" folder in the Drive of the meeting owner", and when "the recording is started at the scheduled meeting time, the recording is automatically attached to the Calendar event and shared with all invited guests in the same domain" ([Record a Hangouts Meet meeting and save it to Google Drive](https://workspaceupdates.googleblog.com/2017/10/record-hangouts-meet-meeting-and-save.html), Google Workspace Updates, 31 October 2017). Its help today: "Individual meeting participants in the same organization as the meeting organizer automatically get access to the recording", "An email with the recording link is sent to the meeting organizer and the person who started the recording", and for a meeting not made in Calendar "The meeting organizer is the person who launches the meeting or generates the code" ([Record a video meeting](https://support.google.com/meet/answer/9308681), read 2026-11-25). Built so, in `server/drive.ts`:

| Question | Built |
| --- | --- |
| Where | A file of kind `recording` in the organizer's My Drive, in a folder "Meet Recordings" made once for them and used while it is theirs to add to (one trashed is replaced by a new one), named `<meeting title> (<date> <time> <offset>)` on the meeting's clock. The Drive file holds no bytes and has the recording's id; the bytes stay in the store's `recording` area, read through the recording's route. Without Drive, nothing is filed and the rows above hold |
| Who owns it | The organizer the meeting's module names now, through `CALL_SCHEDULES` (platform/server-core/src/calls.ts), which this module provides and Meet registers with: a meeting's host. An organizer who is no longer a member, or an origin nobody registered (a chat's call, a direct call), leaves it with whoever started it |
| Who gets it | Started within the meeting's scheduled occurrence: the meeting's invitees and co-hosts who are members of the organization, as viewers. Guests of the organization (outside it, in Google's words), people who joined without an invitation, and everyone when it was recorded outside the scheduled time or the meeting has none: nobody. The starter, when not the organizer, as an editor |
| Afterwards | Its access is the Drive file's (`ArtifactPlacement.file`): reading and playing are the file's `read`, downloading and exporting its `download` (the file's settings decide whether viewers may), sharing its `share`, deleting its owner's; `recording.recording.share` grants on the file. Drive's own Share dialog and lists work on it as on any file |
| Requesting access | A signed-in colleague opens the file link and asks for a role through `drive.access.request`. Until someone authorized to share the file approves the request, the colleague cannot read or play the recording. Revoking the grant stops subsequent playback requests, including ranges on the same address |
| Who is told | The owner and the starter, by a notification (`recording.notify.filed`) that opens the file: mail is not sent for this |
| The meeting | Its details list the recordings the reader may open (`recording.recording.list` by origin) |
| The Calendar event | With Calendar installed, started at the scheduled time it "is automatically attached to the Calendar event": each event of the organizer's own calendars that holds the meeting and whose occurrence was on when it started gets the Drive file among its attachments, once, with `calendar.event.updated`; the filing keeps which (`DriveFiling.events`). The event's guests see it there and open it only as the file lets them: being invited opens nothing (COM-07). Without Calendar nothing is attached and nothing else changes; a calendar that fails leaves the recording filed without it |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `recording.recorderUrl` (`WORKSPACE_RECORDING_URL`), `recording.recorderSecret` (`WORKSPACE_RECORDING_SECRET`) | The deployment's | None: recording is not configured | Section 9.2 |
| `recording.recorderRegion` (`WORKSPACE_RECORDING_REGION`) | The deployment's | None: undeclared, which no policy that limits processing or storing accepts | RTC-050, RTC-061, as `rtc.mediaRegion` |
| `recording.recorderTimeoutSeconds` | The deployment's | 10 | Ours, as `rtc.mediaTimeoutSeconds`; a request to the recorder starts a process at most |
| `recording.exitAddresses` | The deployment's | `127.0.0.1`, `::1` | RTC-038: an allowlist; the host itself is where a light deployment runs its recorder |
| `recording.transcription` | The organization's | `off` | Section 9.1: whether transcription starts by itself is set explicitly by an administrator |

### Left for the packages that follow

- R6: transcription starts from `recording.recording.ready` or `.partial` where the event says `transcription: "follows"`, reads the audio with `ARTIFACT_PERMISSIONS.job` as the `recorder`'s successor `speech`, and registers `transcription.transcript` with the recording as its source.
- R9: capacity of the recorder and of exits measured; composed layouts.

Hosts can include cameras and presentations when confirming a recording. Meet and Drive play and download the selected participant source or available segment. Native receivers acknowledge their RTP input only after its sockets open. Across hosts, the trusted media service returns its sender key to the recorder through signed RPC.

If the actor leaves or its grant narrows, the worker can refuse finalization. The failure event and restart reconciliation match the original task to its recording, discard the refused capture and mark it failed. A recorder restart with its private directory intact can finalize its verified segments under the original authority. If a joined object's digest fails, independently verified segments still play on their original timeline.

## Open

- **How an event holds its meeting.** Google Calendar holds a meeting as the event's conferencing; this workspace's Calendar has none yet, and Meet's schedule is its own. Built: an event holds a meeting when it links it among its attachments (`{ type: "meet.meeting", id }`), as a program gives it to `calendar.event.create`; no page makes that link yet, and Calendar's details show such an attachment by its id. When Calendar adds conferencing, `CALL_EVENTS` is where it reads it instead.
- **The folder's name.** Since July 2026 Google's help says recordings go to a "Google Meet" folder, with one sub-folder per meeting, and that the old "Meet Recordings" folder is renamed "Legacy Meet Recordings". The owner's answer named "Meet Recordings", which is built (`RECORDINGS_FOLDER` in `server/drive.ts`); whether to follow the new layout is not settled.
- **The starter's role.** Google's help says the person who started it is mailed the link and that recordings are shared with hosts and co-hosts, not with which role; the starter who is not the organizer is made an editor.
- **An organizer who left.** Google's help does not say. Built: the meeting's current organizer while a member, otherwise whoever started it.
- **A deleted recording in Drive.** Deleting a filed recording, or its retention, removes its bytes and leaves its Drive file, which then opens to "not available": DOCUMENTS has no way to trash a file. Trashing the Drive file hides the recording from everyone but takes nothing from the store until the recording is deleted.
- **A recording filed in Drive is read with Drive's checks only.** A transcript (R6) made from it must ask its source through `ARTIFACT_PERMISSIONS`, which follows the file, not the authorization module's `recording.recording` grants, which a filed recording no longer gets.
- **Exits are leased for ten seconds**, renewed every two: ours, not a published default, so that a missed follow or two do not cut a recording. To be measured with R9 and made a setting.
- **Playback reads are audited.** Every range a player asks is a check of `ARTIFACT_PERMISSIONS`, which records each in the audit log. Whether reads should be recorded once a session is not settled.

## Settled by the owner

- **The event's guests the meeting did not invite get nothing by themselves.** Google shares the recording with the invited guests in the organizer's domain, who in Google are the meeting's invitees. Here an event can hold a meeting whose invitees differ, and the owner chose: the meeting's invitees get the recording (above); the event's other guests see the attachment, are refused by Drive, and ask for access as for any Drive file.
- **A narrower policy holds recordings already kept, as it holds new ones.** A recording the residency policy no longer lets be kept here is not played, downloaded, exported or shared, with the reason (`usable` in `server/service.ts`), until an administrator moves or deletes it; what it is stays readable. The organization's own region is always allowed, so this happens after the organization moves to another region than this deployment's.

RTC-045 permits a second speech input for a multi-part microphone when the recorder delivered a separate, verified joined object. Its measured duration must equal the complete continuous source span. The source checks each part, uninterrupted track and recording timeline, epoch and mute marks, and the ordinary byte and time bounds. The same time, size, continuity and interruption checks apply when an old manifest names only the whole object for some intervals. A missing named object prevents joining. A partial recording can still use its verified individual objects. A single original can retain its measured codec padding. The worker checks its live delegation even when it requests the joined bytes. An exact previously committed part keeps that track on individual inputs.

RTC-045 also accepts private FLAC windows declared in a signed recorder manifest for a continuous original over the provider request limit. The capture timeline must agree across source segments, including media placements, interruptions and mutes. Each stored window binds to the original microphone SHA-256 and its ordered sample-derived interval. The complete set has to cover the verified original before a task can read any prepared input. Only a worker acting for the exact recording revision and delegated transcription job can open these bytes. The owner’s ordinary playback and download routes expose the original recording.

Historical microphone preparation (RTC-045, #981) runs under the existing delegated transcript task. Eligibility requires a single stored Opus source, a known endpoint, a complete ordered timeline, a matching duration and an uninterrupted track. Explicit gaps, missing segment bindings, mid-track joins or mutes prevent joining across that interval. The worker verifies the original before transfer, asks the recorder under current residency policy and validates the signed window plan against the source clock. A single terminal Opus packet can contain up to 120 ms of padding.

Migration 320 adds a private window manifest with an empty default for existing recording rows on both databases. Ordinary recording updates preserve this column. Publication checks the live grant and source, then compares the existing private manifest and public source revision. Another task's committed windows can be reused. Attempt-specific storage keys keep losing writes separate. The worker opens retained windows only through the recording's delegated speech source. Record deletion clears their manifest and bytes. The daily retention sweep inspects only the `recording-speech` area for private writes stranded beyond one day. The deployment CLI includes both `recording` and `recording-speech` in S3 backups and restores them with the database manifest.
