# Meet: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

The packages are the roadmap's R1 to R10 ([requirements](../../docs/requirements-rtc-meet.md#11-work-packages-and-phases)); this plan lists Meet's part of them.

R5/R6 playback links the authorized recording and transcript in both directions in Meet and Drive. The [browser scenario](../../tests/meeting-replay.spec.ts) exercises presentation cuts, camera and microphone playback, overlapping speech and manual transcript browsing.

## R2: Meetings

- [x] Preview up to three admitted people and the remaining count for named members before joining. Keep meeting notes, device checks and agent delegation separate. [Visibility tests](server/service.test.ts) and [browser checks](../../tests/meet-after-meeting.spec.ts) cover preparation for a discussion.

Needs: R1 (the contracts and the actions of `modules/rtc`), W4, W5; with R3 for the media.

1. Instant meetings with a link; joining as a member or a guest; the waiting room
2. Scheduled meetings, tied to the calendar module when it is installed
3. Hosts and co-hosts, and their controls through `rtc.participant.*`
4. The interface that follows Google Meet, measured in [ui/meet.md](../../docs/ui/meet.md), and its phone part

The [call layout test](../../tests/meet.spec.ts) covers the two-person self-view, three-person stage, People search and keyboard menu, panel hints, desktop resizing, phone controls, the participant count, private tools, the captions and translation menu, solo exit and the host's hang-up choices (RAT-33, RTC-012).

The phone lobby reports paused or ended preview tracks. Each device is opened independently, so switching cameras leaves the microphone alone. Browser coverage exercises ending and restarting a generated capture track, rotating a phone viewport, and returning from a frozen page to the same call endpoint. Physical device and live-media behavior remain part of RAT-34.

The home and phone layout, device-free admission, raising a hand and leaving use the installed Meet and RTC services. Access loss clears the displayed roster. Reusing a meeting code starts the next session with its own endpoint. Participants can share a meeting link or choose invitees before starting a group call; adding someone to a running call remains unavailable. Real-media calling and live lobby/control measurements remain open for RAT-07, RAT-33 and RAT-34. The two-account Meet browser scenarios exercise the host stopping a member’s microphone and removing them, the member leaving while the meeting continues, and a co-host ending it for everyone. Both sides see the audio restriction in People. Hosts and co-hosts do not see moderation actions against one another. The RTC service tests separately exercise the corresponding publishing permission and grant revocation. RAT-05 exercises three calls for one recurring meeting on SQLite and PostgreSQL. A guest who follows its link waits again for each occurrence, sees that call's in-call messages and cannot read the earlier call, meeting history or the contents of a linked Drive file. With M1 Chat installed, run `node --experimental-strip-types --test tests/verification/meet/recurring-chat.mts` on the two databases. The test uses the actual Matrix adapter and its loopback test server. A conversation member can read the team history and its file, while meeting admission grants the guest access to neither. This joint qualification passed on the combined R2 and M1 source. It can run on main once M1 Chat lands.

## R3: The page's media

Needs: R3's signaling in `modules/rtc`.

1. `client/call/signaling.ts`, the client of the signaling protocol, and `client/call/session.ts`, which negotiates a device's media in the order it needs, both tested without a browser ([session.test.ts](client/call/session.test.ts), [signaling.test.ts](client/call/signaling.test.ts))
2. The room opens the session with the join's grant, says what the media is doing, and has the microphone and camera controls of the call
3. `client/call/device.ts`, the media device on mediasoup-client 3.26.0, fetched with `import()` when a call with media starts, tested on the library's own stand-in for a browser ([device.test.ts](client/call/device.test.ts))
4. `client/call/local.ts`, what the device captures and when it stops, tested without a browser ([local.test.ts](client/call/local.test.ts)): devices opened only by the person's act, a muted microphone paused, a camera closed, a host's stop, the browser's suspension, a phone's other camera
5. The controls of the call enabled where a media service answers: microphone, camera, the phone's camera switch and the screen option in Present, with the shared screen on the stage; the stage and the bar by the values of [ui/meet.md](../../docs/ui/meet.md)
6. The scenarios with real media as browser tests for two browser contexts, Chrome's stand-in devices and the real media service ([meet-media.spec.ts](../../tests/meet-media.spec.ts)): the forged unmute of RAT-07, the running call of RAT-33, the phone of RAT-34. They skip unless `WORKSPACE_TEST_EXPECT_MEDIA=ready` says the service is there

`meet.session.join` answers a one-use join grant and keeps no copy of it.

Step 6 runs in Chrome with a loopback media service. The [local drill](../../tests/perf/meet-media-room.md#camera-backgrounds-on-loopback) also checks camera processing in the lobby and verifies pixels from the remote participant's video. See [the UI comparison](../../docs/ui/meet.md) for the visual review. RAT-34 uses Chrome's stand-in camera, a suspension event and a frozen page. Physical camera switching and background behavior on a phone still need a real device.

## R4: Devices and recovery in the page

- [x] Add on-device camera backgrounds in the lobby and call. Exercise track replacement, device release and delivery over the local SFU in [meet-media.spec.ts](../../tests/meet-media.spec.ts) (RTC-010 to RTC-012, RAT-33).

Needs: R4's TURN credentials and `transport.restartIce` answer in `modules/rtc`.

1. `client/call/session.ts` and `device.ts` restart ICE in place, with fresh TURN credentials, when a transport's connection fails or stays disconnected, and set everything up anew only when that does not bring it back ([session.test.ts](client/call/session.test.ts))
2. `client/call/local.ts` switches the microphone or the camera to another device in the same producer ([local.test.ts](client/call/local.test.ts))
3. `Room.tsx`: the settings halves and their device menus, the speakers, and a person reconnecting on their tile
4. [Microphone processing](client/call/noise.ts) uses the browser's reported noise-suppression setting. The desktop lobby and in-call audio menu share the choice. A change that needs a fresh capture keeps the same device and producer. See the [native media browser scenario](../../tests/meet-noise.spec.ts).

[The browser scenarios](../../tests/calls-network.spec.ts) passed on SQLite and PostgreSQL. With Chromium's simulated microphones and native mediasoup, the host changes the active track on the same producer, sees an unplugged microphone stop, and sees the other person reconnect after a real signaling interruption. A successful rejoin request keeps the interruption visible until the replacement socket opens. RAT-06 and RAT-17 also have local media and session unit coverage.

## R8: Calls turned off

Needs: the calls port's `available()` (platform/server-core/src/calls.ts).

1. What holds a meeting (`meet.session.create`, `.join`, `meet.call.start`, `meet.message.post`) takes the calls port's availability, so the catalog and MCP say `not_enabled` with the reason where the organization turned calls off; making, reading and changing meetings stay ready. Done: `server/capabilities.ts`
2. The home page reads the session's services turned off, says why, and disables Join, the instant meeting, Join now and calling. Done: `client/Meet.tsx`

Proves: Meet's part of RAT-01, in `apps/api/src/rtc-platform.test.ts` on both databases and `tests/calls-platform.spec.ts`, which was written and not run.

## R5 to R7: A meeting's records

Needs: the recording, transcription and minutes modules.

1. The entry to a meeting's recordings, transcripts and minutes, each with its own state and permission
2. R5: the meeting's schedule for its recording (`CALL_SCHEDULES`: the host organizes, co-hosts and invitees are invited, the occurrence a time belongs to), and a recording saved in Drive opened from there (`client/RecordingFile.tsx`). Done; `server/service.test.ts`

3. R7: the organizer can request private cited notes in the active Recording panel. The in-call request and its private Smart Doc are exercised by the native desktop qualification on both databases.

Proves: RAT-22, RAT-26 and RAT-27 for what Meet shows.

## MA1: The agent that hosts

By [the agent as a call participant](../../docs/design/agent-host.md), sections 2, 5, 8 and 11; requirements AGH-100 to AGH-105, with AGH-302 for the stop.

- [x] The appointment's capabilities and events on the server: `meet.agent.appoint`, `.get`, `.update`, `.hold`, `.resume`, `.stop`, with who may each, the appointment that waits for a meeting's next call, the series, the ends by the call, a stop and a revocation, and the refusals with their reasons. HAT-25 and HAT-28 as far as the server goes, and HAT-01 and HAT-02 as Meet sees them, pass over HTTP and MCP on both databases in [`meet-agent.test.ts`](../../apps/api/src/meet-agent.test.ts), against a stand-in keeper of delegations and the stand-in media service.
- [x] The page: appointing from the lobby card and Host controls, the tile with the agent's face and the "AI" mark, the hosting status pill, the People roster line, and taking over, resuming and stopping in Host controls; browser scenarios HAT-25 and HAT-28 pass in Chrome in [`tests/meet-agent.spec.ts`](../../tests/meet-agent.spec.ts) against the stand-in media service and Meet's testing fixture.
- [ ] HAT-01 to HAT-04 end to end through Meet on AX1's keeper and the pipeline's rule, once AX1 is merged.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.

## BP3 meeting attendance

The organizer can turn tracking on or off for each live occurrence from Host controls. In Meetings, Attendance reports lists up to the most recent 100 occurrences. A report opens after the call ends if at least two distinct people attended while tracking was on. HTTP, MCP, CLI and flows use `meet.attendance.get`, `meet.attendance.set` and `meet.attendance.export`. The CSV includes participant ID, name, first arrival and last exit in UTC, plus time present in milliseconds. The page displays times in the reader's selected time zone.

RTC stores each connected device's observed intervals in the same transaction as joining, losing signaling, resuming or leaving. A person on two devices counts once during any overlap. A waiting-room request or a moderator's approval alone gives no attendance. The first enable starts observation at that moment. Older calls with no tracking record remain untracked. The 500-participant media qualification stays in [BP3](https://github.com/dream-num/open-workspace/issues/607).

In People, the raised-hand queue uses one entry per admitted person. An admitted host or co-host can lower one observed hand or the displayed queue. A second device keeps the same person’s place.

### Private spoken requests during a meeting

Chrome passed the desktop flow with a synthetic regular employee, a real local mediasoup audio producer, Gemini transcription and DeepSeek Flash. After the employee enabled listening, naming their agent and asking for a private calendar event created one event at the requested UTC time and duration. The private agent conversation contained the spoken request and the calendar tool actions. Stopping listening kept the call microphone live. The name matcher and listening lifecycle are covered in [wake-name.test.ts](client/call/wake-name.test.ts).

The repeatable [Chrome microphone drill](../../tests/verification/meet/wake-name.mts) uses the installed platform, Chrome, the pinned worker from `services/media` and a local model stand-in. From the workspace root, run `node --test tests/verification/meet/wake-name.mts` after installing the media service. It exercises an ordinary statement followed by an addressed calendar request, verifies the private thread and saved event, and checks that enabling and stopping recognition use the meeting's existing microphone. The desktop [control measurements](../../docs/ui/meet.md#personal-agent-on-the-meeting-microphone) record its size and placement.

## MA2: Hearing the room

Needs: MA1 (the call's voice session), V1, R6; the design is [the agent as a call participant](../../docs/design/agent-host.md), sections 7 and 11.

1. Captions a person turns on for themselves, without any agent in the call: `meet.captions.set` and `meet.captions.list`, served over HTTP alone, refused to an agent and to an app acting for the person, and nothing said before the caller's admission ([`server/captions.ts`](server/captions.ts)). Done; proven in [`rtc-captions.test.ts`](../../apps/api/src/rtc-captions.test.ts)
2. Captions on the page: the button in the call's controls and the captions over the tiles, `client/Captions.tsx`, measured against Google Meet. Done; [`tests/meet-captions.spec.ts`](../../tests/meet-captions.spec.ts)
3. Hearing for the agent: `meet.listening.set`, `hear: true` on `meet.agent.appoint`, `meet.agentHearing` and `meet.agentHearingWithGuests` policies, the listening and "Notes are taken" notice for everyone before joining and in the call on desktop and phone, and kept live transcripts feeding minutes (`source: "live"`, migration 350). Done; proven in [`meet-agent-hearing.test.ts`](../../apps/api/src/meet-agent-hearing.test.ts) on both databases and [`tests/meet-agent.spec.ts`](../../tests/meet-agent.spec.ts) in Chrome

## MA3: Hosting agent speaks

1. `meet.agent.say` (`server/speech.ts`) with model use and AI feature `meet.agentSpeech`, voice/language validation, AX2 audience re-checking on named sources, and streaming synthesis into RTC (`CALL_AGENTS.say`). Done; proven in [`meet-agent-speech.test.ts`](../../apps/api/src/meet-agent-speech.test.ts).
2. Member-name refusal on `meet.agent.update` voice selection (`server/agent.ts`), integrated with MA2's `meet.listening.set` and `hear: true`. Done; proven in [`meet-agent-speech.test.ts`](../../apps/api/src/meet-agent-speech.test.ts).

3. Optional native microphone replies via `meet.agentLive` and direct speech translation via `meet.liveInterpretation`. Test the two separate model bindings in `modules/models/server/calls.test.ts` and appointer-only lecture commands in `modules/copilot/server/call-turn.test.ts`. Test with the loopback Gemini and OpenRouter fixtures in `apps/api/src/meet-agent-speech.test.ts` (AGH-011, AGH-122, HAT-33 and HAT-34).

## MA4: Sharing and explaining a file

Requirements AGH-130 to AGH-135; acceptance scenarios HAT-38 to HAT-41.

- [x] During discussion, offer screen sharing and file presentation in one menu. Test choosing and cancelling before capture, file presentation without media and stopping either source.

- [x] Presentation contracts (`platform/core/src/call-presentation.ts`), ports (`CALL_PRESENTATIONS`, `PRESENTATION_COLLAB`), `meet.present.{start,stop,view,get}` over HTTP/MCP/CLI/flows, whitelisted Univer `OPERATION` validation, `liveshare.operation` broadcast, immediate AGH-131 temporary viewer eviction, and Meet in-call presentation stage with presenter-only deck controls and private speaker notes (`client/Presentation.tsx`). Done; proven in [`meet-present.test.ts`](../../apps/api/src/meet-present.test.ts) and [`tests/meet-present.spec.ts`](../../tests/meet-present.spec.ts).
- [x] Spoken slide/page narration (`meet.present.narrate`, `meet.presentation.narrated`, `CALL_ROLE_ACTS.host` presentation acts, `PRESENTATION_COLLAB.readPages`, `CallAgentAnswers.draftNarration`, `call-loop.ts` presentation context) explaining speaker notes first or drafted slide content through `meet.agent.say`, yielding immediately on barge-in, hold, slide switch, explicit stop or presentation stop, degrading gracefully without speech synthesis, and Meet narration indicator & host controls. Done; proven on SQLite and PostgreSQL over HTTP and MCP in [`meet-present.test.ts`](../../apps/api/src/meet-present.test.ts) and in Chrome desktop/phone in [`tests/meet-present.spec.ts`](../../tests/meet-present.spec.ts).

- [x] Voice title lookup with host confirmation, local filtering and optional continuation after an audible answer. See `client/presentation-helpers.test.ts`, `server/presentation.test.ts` and `../copilot/server/call-turn.test.ts` (HAT-39).
- [x] Continuous narration, explicit resume after interruption and recovery from the call snapshot. Tests in `server/presentation.test.ts`, `apps/api/src/meet-present.test.ts` and `tests/meet-present.spec.ts` (HAT-39).

## MA5: Hosting by the agenda

Requirements AGH-140 to AGH-147; acceptance scenarios HAT-42 to HAT-46.

- [x] Agenda contracts, schemas, pure timekeeping/queue/off-topic helpers, 7 capabilities and 5 events in [`platform/core/src/call-agenda.ts`](../../platform/core/src/call-agenda.ts) (`call-agenda.test.ts`) and host act registration in `call-agent.ts`.
- [x] Persistence in `meet_agendas` (migration 370) on SQLite and PostgreSQL, repository contract test, and workspace move coverage (`platform/database/src/tools/move.test.ts`).
- [x] Server implementation (`server/agenda.ts`) with Calendar agenda seeding (`CALL_EVENTS.agenda`), previous-call open items, injectable `TIME` clock, `meet.agenda` `CallPromptSource`, `CALL_AGENDA_NOTES` for Minutes confirmed/parked output, and host/AX1/AX2 security enforcement. Verified over HTTP and MCP on SQLite and PostgreSQL in [`meet-agenda.test.ts`](../../apps/api/src/meet-agenda.test.ts).
- [x] In-call Agenda panel and stage timer pill (`client/AgendaPanel.tsx`, `Room.tsx`, `meet.css`, EN + zh-CN messages). Verified in Chrome on desktop (`1440×900`) and phone (`390×844`) in [`tests/meet-agenda.spec.ts`](../../tests/meet-agenda.spec.ts).

## MA6: Answering questions in a meeting with sources

1. Contracts & schema (`platform/core/src/call-agent.ts`, `platform/server-core/src/call-agents.ts`, migration 375 in `platform/database/src/schema/meet.ts`, SQLite + PostgreSQL repositories and `move.test.ts`). Done.
2. Grounded meeting Q&A capabilities (`server/answers.ts`: `meet.agent.ask`, `meet.sources.list`, `meet.openquestion.add`, `CALL_OPEN_QUESTIONS` for `modules/minutes`, auto-reply on addressed `meet.message.post`, `answer` persistence on `meet.agent.say`, live `sources.updated` signaling). Done; proven on SQLite and PostgreSQL over HTTP and MCP in [`meet-agent-answers.test.ts`](../../apps/api/src/meet-agent-answers.test.ts) (HAT-47 to HAT-50, HAT-05, HAT-06).
3. Meet **Sources** side panel (`client/SourcesPanel.tsx`, `Room.tsx`, `meet.css`, EN + zh-CN messages) on desktop 1440×900 and phone 390×844. Done; proven in Chrome by [`tests/meet-sources.spec.ts`](../../tests/meet-sources.spec.ts) and recorded in [`docs/ui/meet.md`](../../docs/ui/meet.md#sources-panel-ma6).

## MA7: In-call interaction

1. Contracts (`platform/core/src/call-interaction.ts`), `CallLiveMessage` reaction messages (`call-agent.ts`), and `Calls` port hooks (`participants`, `closeCall`, `broadcastLive`). Done; proven in [`call-interaction.test.ts`](../../platform/core/src/call-interaction.test.ts).
2. Database migration `380` on SQLite and PostgreSQL (`meet_polls`, `meet_poll_voters`, `meet_poll_votes`, `meet_questions`, `meet_question_votes`, `meet_breakouts`, `meet_call_interactions`), repository contract tests, and workspace move coverage. Done; proven in [`sqlite/meet.test.ts`](../../platform/database/src/sqlite/meet.test.ts), [`postgres/postgres.test.ts`](../../platform/database/src/postgres/postgres.test.ts) and [`move.test.ts`](../../platform/database/src/tools/move.test.ts).
3. `server/interaction.ts` implementing all 19 `meet.{poll,question,reaction,breakout}.*` capabilities, 11 events, `meet.breakout` RTC origin rules, and AX1 `HOST_ACTS` registration. Done; proven in [`meet-interaction.test.ts`](../../apps/api/src/meet-interaction.test.ts) on SQLite and PostgreSQL over HTTP, MCP and signaling (HAT-51 to HAT-55).
4. Meet page UI (`client/Interaction.tsx`, `Room.tsx`, `meet.css`, EN + zh-CN messages): Activities panel (Polls, Q&A, Breakouts, Quizzes), Reactions strip/overlay, Breakout banner and Host reactions toggle on desktop (`1440×900`) and phone (`390×844`). Done; proven in [`tests/meet-interaction.spec.ts`](../../tests/meet-interaction.spec.ts), [`tests/programs.spec.ts`](../../tests/programs.spec.ts) and [`tests/languages.spec.ts`](../../tests/languages.spec.ts).

## MA11: Live translation

Needs: MA2 (live captions and room hearing), MA3 (agent speech synthesis), A5 (`modules/translation`); requirements AGH-195 to AGH-197, AGH-303 and GLB-050.

1. Contracts and ports: `platform/core/src/call-translation.ts` (`meet.translation.*`, `meet.translation.changed`), `CaptionTranslation` and `SpokenInterpretation` on `platform/core/src/call-agent.ts`, `TEXT_TRANSLATOR` in `platform/server-core/src/translation.ts`, and migration 400 (`rtc_caption_preferences`, `rtc_caption_translations`) on SQLite and PostgreSQL. Done; proven in [`call-translation.test.ts`](../../platform/core/src/call-translation.test.ts) and [`rtc-hearing.test.ts`](../../platform/database/src/testing/rtc-hearing.test.ts).
2. Server pipeline: independent Admin model choices for recognition, caption translation and spoken interpretation, per-listener translation and deduplicated caching across same-language listeners (`modules/meet/server/translation.ts`, `modules/rtc/server/signaling.ts`), private spoken interpretation (`meet.interpretation` AI feature) for human and hosting-agent speech delivered only to enabled listeners, clean disabled reasons when unconfigured, and kept transcripts preserving the original spoken language. Done; proven on SQLite and PostgreSQL over HTTP, MCP and signaling in [`meet-live-translation.test.ts`](../../apps/api/src/meet-live-translation.test.ts).
3. Client UI: Admin model selection for meeting caption translation, caption translation popover in `.mc-controls`, translated caption band with language chip, one-click "Show original", and "Machine interpretation" indicator with remote speaker ducking (`client/Captions.tsx`, `client/Room.tsx`, `client/meet.css`). Done; proven on desktop (`1440×900`) and phone (`390×844`) in Chrome in [`meet-live-translation.spec.ts`](../../tests/meet-live-translation.spec.ts).

Run `node --experimental-strip-types --test --test-name-pattern='25 participants' apps/api/src/meet-live-translation.test.ts` for the local fan-out check. The fixture sets `rtc.meetingParticipants` to 25. One speaker addresses 24 listeners on separate signaling connections. Twelve read each language and eight in each group also listen. A final caption must produce two translations and two speech requests. Local stand-ins serve media and models, so the check measures dispatch and delivery counts only.
