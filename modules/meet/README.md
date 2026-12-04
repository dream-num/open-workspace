# Meet

Meetings with audio, video and screen sharing. Built here, on the calls `modules/rtc` shares with Chat: the media is forwarded by mediasoup in a media service of its own, an optional service reached by URL ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R2, R3 (the page's media), R4 (devices and recovery in the page), R8 (calls turned off), G7, MA1 (the agent that hosts), MA2 (captions and hearing), in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | COM-01, COM-04, COM-08, GLB-028, GLB-050; RTC-001, RTC-002, RTC-009, RTC-010, RTC-011, RTC-012, RTC-022, RTC-026, RTC-030, RTC-031, RTC-057, RTC-058 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)) |
| Read first | [The requirements on calls](../../docs/requirements-rtc-meet.md), [decision 0015](../../docs/decisions/0015-calls-meetings-and-minutes.md), [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [Google Meet, measured](../../docs/ui/meet.md) |
| Depends on | `modules/rtc`, `modules/organization`, `modules/authorization`; `modules/calendar` for scheduled meetings, when it is installed; `modules/chat` only for the card that starts a meeting from a conversation |
| Today | Meet stores meeting links, hosts, access rules and call messages on both databases. During a call its organizer can enable attendance tracking in Host controls and later download that occurrence’s report from Meetings. The desktop and phone pages create and join meetings, handle ringing and use RTC for admission, host controls and leaving. With a media service configured, the page carries the call's audio and video: its media device is mediasoup-client, fetched when a call with media starts. People turn their microphone and camera on by their own act, before joining or in the call, see and hear each other, share a screen beside the people, and on a phone turn to the other camera; what a host stopped stays off until the person turns it on again. Without a media service the controls are disabled with the reason. The call's stage and bar take the measured values; the side panels, and backgrounds are not built. R4: the microphone and the camera have their settings half, whose menu switches devices in the call and, beside the microphone, the speakers; the lobby offers the speakers between the microphone and the camera, disabled with the reason where the browser cannot choose them; a device whose connection fails restarts ICE in place with fresh TURN credentials; a person whose connection dropped is shown reconnecting on their tile until their current signaling session opens again. Browser tests with real media are written ([`tests/meet-media.spec.ts`](../../tests/meet-media.spec.ts)) and run only where the media service runs beside the workspace. Where the organization turned calls off (R8), starting and joining a meeting's call, calling people and a call's chat are `not_enabled` with the reason, meetings are still made and shared, and the home page says why and disables what would hold one. G7: a meeting keeps its own zone, the organizer's when it is made, and refuses one the server does not know; programs and the page get its schedule as instants, on its own wall clock, and the occurrence it is held at now or next, worked out from its rule in its own zone, which a join belongs to; its caption and transcription languages are its own fields (migration 215), never anyone's interface language. The home page shows meetings on the reader's days and clock, with the meeting's own time and zone named where it reads otherwise.  Employees in a live meeting can enable their own microphone to address their personal agent by name. They can search their files, mail, chat and indexed knowledge in the same request. Tasks and replies stay in their private agent chat. A person in a call turns live captions on for themselves where the organization turned the feature on and the deployment has a call voice service (`meet.captions.set`, `meet.captions.list`, over HTTP only); nobody else is told ([plan](PLAN.md#ma2-hearing-the-room)). MA1, the server's side: a meeting's host appoints their own Workspace Agent to host it, before the meeting or in the call (`meet.agent.appoint`), and reads, changes, holds, resumes and stops it (`meet.agent.get`, `.update`, `.hold`, `.resume`, `.stop`), with `meet.agent.get` over HTTP, MCP, the command line and flows and the five mutating capabilities over HTTP, MCP and flows (person-in-person only, leaving out the command line), with the events `meet.agent.appointed`, `.updated`, `.held` and `.stopped`. An appointment made for a meeting waits, and the meeting's next call gets one in the host's name whoever opens it; for a series every occurrence does. It ends with its call, by a stop of its appointer, a host or co-host or an administrator, and when it is revoked elsewhere; the agent has then left before the request is answered. Appointing is refused with its reason for anyone but the host, where the organization turned `meet.agentHosting` off, without a media service, and for a host who has no agent. The page shows none of it yet ([design](DESIGN.md#ma1-the-agent-that-hosts)). |

The organizer can request private cited notes from an active recording in the Recording panel. The [desktop test](../../tests/meeting-organizer-transcript.spec.ts) follows those notes after the organizer leaves.

Meet details and the Drive recording reader can follow the current transcript while a person plays or seeks. Select a passage to stay on its video, or choose **Listen to original microphone**. [Playback and transcript](client/RecordingPlayback.tsx)

## Owns

- Meetings: instant and scheduled, links, hosts and co-hosts, the waiting room, guests
- Host controls, through the actions `modules/rtc` enforces
- The Meet client, which follows Google Meet
- The entry to a meeting's recordings, transcripts and minutes, each owned by its own module

## Offers to others

- `meet.session.create` requires `host` on a meeting session, and `meet.session.join` requires `join`. Meeting chat posts reach the session participants (AGP-024, AGP-025).

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| BP3 | Attendance controls, organizer reports and CSV export | Available for meetings that tracked at least two people. [HTTP and MCP](../../apps/api/src/meet-attendance.test.ts), [signaling and durations](../../apps/api/src/meet-attendance-network.test.ts), [organizer and participant in Chrome](../../tests/meet-attendance.spec.ts). |
| R2 | Meetings with a link, joining as a member or a guest, the waiting room, host controls, the interface that follows Google Meet, the phone part of the page | in progress |
| R3 | The page's signaling client, media session, media device on mediasoup-client and what the device captures (`client/call/`); the in-call microphone, camera, camera-switch and screen controls, and what the page says of the media's state | in progress: built, and its browser tests with real media wait for CI to run the media service |
| R4 | Devices chosen in the call, speakers in the lobby and local microphone noise cancellation, ICE restarted in place, people shown reconnecting (`client/call/`, `Room.tsx`) | [Network and device browser tests](../../tests/calls-network.spec.ts) passed on both databases with Chromium's simulated devices and native mediasoup. [Microphone settings](../../tests/meet-noise.spec.ts) cover the lobby and the desktop call |
| R8 | Meet follows calls turned off for the organization: the availability of what holds a meeting, and the home page's entries with the reason (RAT-01) | done: [`rtc-platform.test.ts`](../../apps/api/src/rtc-platform.test.ts) on both databases; [`calls-platform.spec.ts`](../../tests/calls-platform.spec.ts) written, not run |
| R5 to R7 | The entry to a meeting's recordings, transcripts and minutes | in progress: R5's part built: the recording pill, the Recording panel and its dialogs, and a meeting's recordings in its details (`client/Recording.tsx`); [`tests/recording.spec.ts`](../../tests/recording.spec.ts) written, not run. A meeting's organizer, invitees and scheduled occurrence for its recording, through `CALL_SCHEDULES` (`server/service.ts`), and a recording saved in Drive opened as a file of kind `recording` (`client/RecordingFile.tsx`); [`tests/recording-drive.spec.ts`](../../tests/recording-drive.spec.ts) written, not run. Transcripts and minutes are R6's and R7's |
| G7 | A meeting keeps its own time zone, the organizer's when it is made; each participant sees it in their own; the client gets the resolved context; recording, caption, transcription and interface languages kept apart (GAT-12, GAT-27) | in progress: built and tested on both databases (`server/service.test.ts`, `apps/api/src/communication-time.test.ts`; migration 215); `tests/meet.spec.ts` written, not run. The recording time is the recording module's (R5) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Who may join a meeting and who may open a file are decided separately
- A meeting is a business object; each time it is held is a call session of its own (RTC-009)
- The media engine sits behind `RtcProvider` and can be replaced
- The time zone is the workspace's one resolved setting. A meeting keeps its own, and a participant's time zone only changes how it is shown to them
