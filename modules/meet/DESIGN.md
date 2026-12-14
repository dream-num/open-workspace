# Meet: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. Calls, signaling and media are `modules/rtc`'s ([requirements, section 2](../../docs/requirements-rtc-meet.md#2-runtime-architecture-and-package-boundaries)); Meet keeps what makes a call a meeting.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface Meeting { ref: ResourceRef; code: string; host: Id<"user">; occurrence?: ResourceRef; allow: { guests: boolean; recording: boolean } }

// Each time a meeting is held, Meet asks modules/rtc for a CallSession whose origin is the meeting.
// The media provider, RtcProvider, is rtc's (requirements, 8.1), not Meet's.
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- `meetings`, `meeting_hosts`, `meeting_invitations` (meeting, user or guest, state)
- Calls, participants and endpoints are rtc's tables; recordings are the recording module's

## How it works

- The page's media is `client/call/`, where each file knows one thing:

  | File | Knows |
  | --- | --- |
  | `signaling.ts` | The protocol of `platform/core/src/call-signaling.ts`, on one WebSocket |
  | `session.ts` | What is asked of the server and in which order: transports, producers, consumers, pausing, and setting everything up again |
  | `device.ts` | The WebRTC engine, mediasoup-client: one device per call, a sending and a receiving peer connection. It is fetched with `import()` when a call with media starts, and a browser it has no handler for gets none |
  | `local.ts` | When a microphone, a camera or a screen is open, and when it is closed |
  | `devices.ts` | The browser's devices and what goes wrong getting one |

- **A device is opened only by the person's own act** (RTC-010): pressing its control in the call, or pressing Join with it turned on in the lobby. Loading a page opens nothing, and nothing a server or another person says does. A call opened by its address, as a direct call is after ringing, starts with everything off, since the page cannot tell that from a page that was loaded again.
- **Off means closed for the camera and a shared screen**: the track is stopped, the camera's light goes out, and turning it on asks the browser again. **A muted microphone is paused and stays open**: nothing of it leaves the device and the media service forwards nothing, and unmuting loses no first word. The browser goes on showing that the page holds the microphone.
- **What a host stopped is closed, not paused** (RTC-012). The server closes the producer, the session says so, and `local.ts` stops the track at once. It stays off until the person presses the control, which publishes anew; the server clears the stop only where the call's rules let that person publish, and refuses otherwise. The control is disabled, with the reason, where the call's own rules (`rtc.call.get`) do not allow the source; what a host stopped does not disable it.
- **What the browser suspends is paused** (RTC-058): a phone's browser stops delivering a camera in the background. The source is sent as paused, the page says that it is paused, the others see the person's picture instead of a frozen frame, and it goes on by itself when the browser delivers again. A person's own mute outlasts it.
- **A track that ends on its own closes its producer** (RTC-011): a device unplugged, or a share stopped from the browser's own bar.
- **Everything captured is stopped** when the call ends, when the page leaves it, when the tab is closed, and when the media session is replaced. The device never stops a track: the tracks are the page's, so the session can publish them again after the media was set up anew.
- A phone's other camera goes out through the same producer (RTC-011): the camera in use is closed first, since a phone opens one at a time, and the new track takes its place without a new negotiation.
- The device's own connection failing (ICE or DTLS), or staying disconnected, restarts ICE in place with the server's new parameters and fresh TURN credentials (R4). Only a restart that does not bring it back makes the endpoint join again and set everything up anew.
- **Another device is chosen in the call by the person's own act** (R4, RTC-010): from the settings half beside the microphone or the camera. The one in use is closed first, the chosen one replaces it in the same producer, and a muted microphone stays muted.
- **The speakers are chosen in the lobby too** (R4, RTC-010), between the microphone and the camera as Google Meet's lobby has them, and the call plays through them from its first sound (`setSinkId`). A browser without `setSinkId` plays through the system's output: the choice is shown disabled, "System default", with the reason. Choosing speakers opens nothing.
- Joining turns the meeting's rules (invitation, guests, waiting room) into rtc's `AdmissionDecision`; signaling and media are rtc's, over its WebSocket and its media service, with TURN for networks that block UDP.
- Who may join is decided by the meeting; who may open a file shown in it is decided by the file.

- **Time and languages (G7; GLB-028, GLB-050).** A meeting keeps its own IANA zone, the organizer's resolved zone when it is made unless they name another, and its schedule as instants. `MeetingView` gives `startAt` and `endAt`, `local` (the wall clock of its own zone) and `occurrence`: for a recurring meeting the first occurrence of its rule, read on its own wall clock (a skipped start moved forward, a repeated one the earlier, as iCalendar reads them), that has not ended, which is what a join belongs to. `languages` holds the caption and the transcription language, each on its own; the interface language is each reader's, from their context. The page (`client/when.ts`) shows the reader's days and clock and names the meeting's own time and zone where it reads otherwise.

### Camera backgrounds (RTC-010 to RTC-012)

The room holds one selection across preview and join. The camera owns capture and suspension, the processor owns a separate canvas track and worker. The preview and the sender use the same output. Changing a fill reuses both. Turning processing on or off replaces the track on the existing producer. Microphones and presentations never enter this path. There is no server action or remote control for this local camera choice.

The first active effect loads versioned same-origin assets. The worker checks both the model and WebAssembly in Cache Storage, requests only missing files, and reports preparation progress through the first composited frame. A worker segments one 256×144 frame at a time. The compositor reuses the foreground mask between inferences. The three processing budgets cap the long edge at 1280, 960 and 640 pixels, video at 30, 25 and 15 fps, and segmentation at 15, 10 and 6 fps. At most four logical cores start in the middle tier. Three consecutive late results lower the tier and thirty fast results restore one step within the device limit. These are local processing budgets, independent of SFU layer selection.

Loading and failure hide the picture. Only an explicit reset returns to the raw camera. Segmentation can miss details and is not a security boundary. A selected JPEG, PNG or WebP is decoded locally and kept only in the room. Peers receive the composite. The worker and track are released when the camera stops.

### Camera layers

Meeting cameras can send two encodings with the Chrome111 media handler, at least six reported logical processors and a capture of at least 720 pixels on its shorter side. Use the H.264 packetization mode 1 profile negotiated with the router when present, otherwise VP8. H.264 starts with a 1.5 Mbit/s estimate and VP8 with 1 Mbit/s. Congestion control remains active. A receiver without the published codec follows the existing unsupported codec path. There is no transcoder.

The high layer targets up to 30 fps, capped at 1.5 Mbit/s for H.264 and 2.5 Mbit/s for VP8. The SFU coalesces repeated keyframe requests for layered cameras over 250 ms. H.264 gallery thumbnails use one eighth of each dimension at up to 5 fps and 60 kbit/s. VP8 keeps one quarter at up to 15 fps and 150 kbit/s. These are experimental encoding budgets measured in the [local profiles](../../tests/perf/meet-cluster.md#three-local-profiles). The first simulcast video on each receiving transport gets priority over the remaining thumbnails. When it closes the next camera can move up. Screen sharing and direct calls keep their single encoding.

Chrome meeting microphones, screen audio and screen video request high scheduling priority. A layered camera samples cumulative packet departures and queue time on each negotiated RID once per second with a randomized initial offset. Two consecutive intervals averaging at least 100 ms on either layer hold only the main encoding. Chrome changes the active flag of the negotiated high RID in place to avoid repeated SDP offers. The thumbnail keeps sending. After a queue hold the sender waits for two to four clear thumbnail intervals, even if the browser omits the inactive RID. A clear interval requires advancing capture, departing packets, queue delay below 40 ms and, when available, candidate-pair RTT below 100 ms. A ten-second deadline releases a hold even if statistics disappear.

If Chrome already stopped encoding HD for bandwidth reasons, five clear intervals allow a short probe. One more clear interval releases that hold. A second probe requires twenty further dormant intervals and an estimated uplink at least 50% above the first probe's estimate. Five intervals with both actual high-layer frame encoding and prompt packet departures rearm the cycle. These are experimental R9 thresholds. The controller never imposes a bitrate floor, starts capture, resumes a paused producer or changes a microphone or shared screen. A release permits the browser to send HD. Only new frames prove that it did.

The meeting camera adjusts the high RID's cap in place. Fresh RTCP round-trip measurements come from consecutive reports for the same remote RTP statistics ID. Missing or unchanged counters provide no new delay evidence. Recovery from a queue hold considers the larger of the available ICE and RTCP measurements.

Two consecutive polls with CPU pressure, RTCP RTT of at least 100 ms or an estimate below 1.5 Mbit/s limit the camera to 22 fps and 780 kbit/s without resizing. At that level, a dip to 350–549 kbit/s needs four consecutive pressure samples before resizing. CPU pressure or an estimate below 350 kbit/s needs two. Economy mode halves both dimensions and caps the camera at 15 fps and 350 kbit/s. Two clear samples with 900 kbit/s allow the intermediate step again. Two with 1.9 Mbit/s allow the original parameters. These are ceilings. Congestion control may send less, and an inactive encoding stays inactive. Existing queue holds take precedence.

An economy cap can keep the measured estimate below the normal release threshold. At 450–899 kbit/s the sender may try the intermediate step after 12 to 23 consecutive healthy observations. Both layers must send, capture and encoding must advance, RTT and both queues must be below 40 ms, and the encoder must report no limitation. Trials back off for 30, 60 and then 120 polls. Five healthy observations outside economy at or above 900 kbit/s reset that delay. Pressure checks apply to every trial.

The Chrome meeting receive transport samples its first camera once per poll while it has multiple cameras. Two pressure samples suspend local playback of the latter half of the cameras. Two further pressure samples leave the first camera. Two clear samples restore the first group. A third uninterrupted clear sample restores the remaining cameras. Any new pressure resets the streak. The device tells the session which held tracks should show the existing avatar. A held camera keeps its place in the grid. Only holds owned by the policy can be lifted. Promotion after the first camera leaves immediately releases the new primary. Local track suppression avoids a new SDP exchange. RTP forwarding continues and decoder work can continue. Speech and shared content are excluded. A screen receiver with no existing jitter buffer target requests 120 ms of playout margin where supported.

After eight consecutive clean intervals a previously HD camera sending only its thumbnail can release other tiles. This requires at least 4 fps, no measured new losses or freezes and at most 25 ms of decode time per frame. The camera still fails HD qualification.

Pressure includes an observed freeze, incoming packets without decode progress, over 3% loss, mean decode time above 35 ms, or a previously healthy HD source below 15 fps or 360 lines. A clear interval needs at least 20 fps, up to 1% measured loss and up to 25 ms measured decode time. For a 360 to 719 line economy feed, the playback policy uses 12 fps as its pressure and release boundary. The HD acceptance target stays the same. Five inconclusive intervals release a step so missing counters cannot leave an indefinite hold. See the [local resilience drill](../../tests/perf/meet-cluster.md#adaptive-playback-and-30-minute-resilience) for the R9 test budgets.

A remote camera that reports a muted track or waiting playback for two seconds shows the existing avatar in place of the stale frame. Its consumer remains attached and the tile can return to the same track when playback recovers. The microphone and shared screen remain independent. A protected interval does not establish continuous HD.

### Roster refresh in a live call

During a meeting the main grid requests the stage projection of `rtc.call.get`. People, activities and host panels request the complete roster. The grid favors the local seat and playing cameras, then agents and raised hands. A publisher missing from the snapshot triggers a refresh. A late stage response cannot replace the full panel roster.

The page keeps one roster read in flight per projection. Changes during the read trigger one follow-up. A poll that finds a busy read does nothing. With signaling live and the last successful roster larger than the default room size, the page relies on call revisions and live events instead of fetching everyone every three seconds. It reads again when signaling changes state or the page returns to the foreground. Polling continues when the read failed, the room is small or signaling is unavailable. The [capacity drill](../../tests/perf/meet-media-room.md#large-room-drills) measures the cost of one full refresh across the room.

In a large room with healthy signaling, an admission burst is covered by the next call revision. The page still refreshes on removals. A newly discovered paused source stays in the roster without a consumer until it resumes. An existing consumer survives a pause. When a subscribed video leaves, the next active source waiting for a slot of the same kind can take its place. Cameras and screens have independent limits.

## Interface

The recording reader maps each delivered object's local clock onto verified meeting intervals. A joined recording counts only the media that filled it. A retained original segment starts at its own meeting offset. Unknown and excluded intervals have no transcript cursor. Video can cover multiple simultaneous microphones. Each microphone follows its own source track and capture epoch. A minutes timestamp resolves its exact revision and microphone independently of the currently selected video.


Follows Google Meet: the lobby before joining, the grid of people, the bar of controls at the bottom, the side panel for people and chat.

A caller can opt in to a lobby summary on `meet.meeting.get` with `lobby: true`. Only a named host, co-host or invitee with a current non-guest workspace role acting as a person receives it. Meet filters the internal RTC view on the server, excluding the viewer, agents, inactive endpoints and people without admission. The response contains a count and at most three public person summaries. A meeting link, waiting, removal or denial gives no such access. The regular read, meeting lists and RTC roster access remain unchanged. This summary is advisory. Joining still rechecks admission.

The visible lobby refreshes the summary on returning to the tab and every 15 seconds while visible. Errors drop the last names without stopping the local preview. The notes request uses the revision-checked meeting update and writes only `autoCapture.notes`. The organization can independently enable automatic notes.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## MA1: the agent that hosts

A meeting's host appoints their own Workspace Agent to host it ([the agent as a call participant](../../docs/design/agent-host.md)). Meet is the place's module: it checks who appoints whom, has the delegations keep the appointment (`AGENT_DELEGATIONS`), asks RTC for the agent's place in the call (`CALL_AGENTS`), and says what happened. It imports neither.

| Part | File | Does |
| --- | --- | --- |
| Who appoints | `server/agent.ts` | The meeting's host, and only their own agent (AGH-002); a co-host, an invitee and a guest are refused. Appointing, changing, holding, resuming and stopping are a person's own acts in person (`personInPerson`): no agent (`namesAgent`, AGH-013) and no app acting for the person may do any of them. `meet.agent.get` answers `appoint`: whether the caller could appoint now and, when not, why, as a code the page has a message for: `not_host`, `not_meeting`, `organization`, `no_media`, `not_installed`, `no_agent`, `agent_paused`, `another_agent`, `agent`, `not_in_person` |
| The appointment | `server/agent.ts` | For a running call: a delegation of the place `rtc.call` and the role `host`, with the lists the role's offer starts with unless the host chose others within what each act may be (`delegationListProblems`), ending after `meet.agentHostingMinutes` at the latest; then the agent joins as "Mochi · Ada's agent". An agent that cannot join leaves no appointment behind. Appointing again answers the one in force |
| Before the meeting, and a series | `server/agent.ts`, `server/repository.ts` | One row per meeting (`meet_agent_appointments`, migration 331): `waiting` for the meeting's next call, or `appointed` for one. When a meeting's call is made (`rtc.call.created`), a waiting appointment becomes that call's, in the host's name with the source `policy`, whoever opened the call. A series' row goes back to waiting when its call ends, so every occurrence gets an appointment of its own (AGH-003) |
| Hold, resume, change | `server/agent.ts` | Any host or co-host holds; the appointer resumes and changes, at the revision read, which is the delegation's. What the host chose beside the lists, notes, voice, language, quiet, is kept on the meeting's row for hearing and the voice to follow |
| Stop and the other ends | `server/agent.ts`, `server/index.ts` | The appointer, a host or co-host of the call or an administrator stops: the delegation ends, and in the same request the agent leaves the call, which closes its endpoint at the media service (AGH-302). The same follows every end Meet hears of: the call ended (`place_ended`), its appointer is no longer the host (`appointer_left`), or the delegations say it ended for a reason of theirs (`onEnd`). Each end is told once, `meet.agent.stopped` with its reason |
| What programs get | `platform/core/src/call-agent.ts` | `meet.agent.get` on all four channels; the five mutating capabilities (`meet.agent.appoint`, `.update`, `.hold`, `.resume`, `.stop`) on HTTP, MCP and flows, leaving out the command line (`leftOut.cli`) because the command line signs in as an app and those are a person's own acts in person; and the events `meet.agent.appointed`, `.updated`, `.held`, `.stopped`. Hearing's (`meet.listening.set`, `meet.listening.changed`) and the captions' are MA2's, speaking is MA3's |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `meet.agentHosting` | The organization's | on | AGH-105: where it is off, appointing is disabled with the reason |
| `meet.agentHostingMinutes` | The organization's | 1440 | Google Meet's longest meeting, 24 hours (AGH-003) |

## Open

- **The organization's rule on hosting agents is one switch.** HAT-04 asks for a rule that may hold for a group, with its level, which `copilot.policy.explain` answers too. That rule is the agent permissions' ([decision 0042](../../docs/decisions/0042-agent-permissions.md)) and comes with AX1 and AX6; until then `meet.agentHosting` is the organization's whole answer.
- **A stop in one occurrence ends a series' appointment.** The host who stops the agent in a call is not given it again at the next occurrence; an appointment that merely ended with its call is. Whether a stop should end this call's alone is not said by the requirements.
- **Hearing asked for at appointing is refused.** `hear: true` needs the call voice service (MA2); it is refused with that reason, not taken and dropped.
- **A meeting's host cannot change today**, so the end `appointer_left` is written and never reached; it follows `meet.meeting.changed` once a host can be changed.
- **Before a call, nothing tells the host that another agent will be there.** One agent hosts a call, and a meeting has one host, so the question arises only with attending agents (MA10).

- Further open points are in [decision 0015](../../docs/decisions/0015-calls-meetings-and-minutes.md#open)
- **Whether a muted microphone stays open.** Built: it is paused and kept open, as Google Meet does, so that unmuting is immediate. The alternative closes it like the camera, so that the browser shows no microphone in use while muted, at the price of asking the browser again and losing the first moment of speech on every unmute. The documents do not settle it.
- **A call opened by its address starts with devices off.** A direct call's page is entered without a lobby, so there is no act of joining with a device turned on. Whether answering a ringing call should open the microphone, as a phone does, is not settled.
- **A meeting's schedule is kept as instants.** G7 keeps `start` and `end` as instants with the zone, and works the wall clock out from them; a change of the zone rules after a meeting is made keeps its instant, not its local intent (GLB-034 would keep the local time). Storing the local start beside the instant is the change that would settle it.
- **Choosing the transcription provider by its declared languages** (GLB-050) is the transcription module's (R6): Meet keeps the language asked for and does not check it against an engine.
- **Not compared on a screen.** The meeting's own time under the reader's on Meet's home follows the list's existing measures (12px, #444746); Google Meet's home was not measured for it.
- **The lobby's speaker choice was not compared on a screen.** It takes the lobby's existing device pills, which are ours (40px, `#747775`), not the measured 179×32 of Google Meet's; the pills were not measured again.

### Asking a personal agent during a meeting

An admitted employee can choose **Let my agent listen to my microphone** after publishing audio. The workspace's configured speech recognizer receives that device's local microphone while listening is on. Other participants' incoming tracks, the screen share and room chat never feed it. Muting the microphone, losing the endpoint, changing the input device or leaving the room ends listening. Stopping the assistant leaves the meeting microphone available.

Only a completed utterance starting with the employee's agent name introduces a task. The name on its own arms the next utterance for ten seconds. A partial, interrupted or duration-limited result cannot submit a task. Each capture receives its own utterance ID, and late callbacks from a retired capture are ignored. The employee's private conversation generation travels with the command. The server rechecks the live audio endpoint and applies the employee's normal agent permissions and approval rules. Replies appear in the employee's private agent chat. After a spoken request the employee may also open its private text reply in Meet. Only the expanded view reads the run. A pending action links to the normal confirmation page, and a new spoken request starts with its reply hidden.

### MA3: Hosting agent speech and listening

`server/speech.ts` implements `meet.agent.say` on HTTP and CLI (left out of MCP and automation, per AGH-045 / VOI-042) backed by model use `meet.agentSpeech` (AI feature `meet.agentSpeech`). Every call verifies that the appointment is in force, the caller is the appointed agent or its appointer, the agent is not held, and every named source is readable by the current call audience (`readableNow`) both before synthesis and inside `models.speakStream`'s `authorize` hook. The first hosting turn identifies the agent, its owner and its AI role once at the speech boundary (AGH-121). An exact built-in introduction counts toward the same disclosure and subsequent turns omit it. Voice and language follow appointment settings and meeting languages; `meet.agent.update` refuses member names as voices (AGH-124, HAT-37). `meet.listening.set` turns the appointed agent's room hearing on or off for hosts, refuses agents, emits `meet.listening.changed`, and `meet.agent.appoint` honors `hear: true` when hearing is available.

A public, tool-free listener question can stream phrases. Answers involving sources or actions wait for completion and audience checks. Each phrase goes through the speech capability, including authorization before provider dispatch. One phrase may synthesize ahead, then waits for its predecessor and a fresh authorization before playback. Only the first phrase needs the introduction. A server-only context marker carries the spoken prefix to the final phrase so a completed answer is recorded once. OpenRouter streams PCM per utterance. On the voice session holder, interrupting playback cancels pending synthesis reads. If playback is refused before the first read, cancellation also releases the model queue slot. Failure during playback clears the current utterance so the next speaker can take the floor. Another process still buffers the whole utterance for handoff. The [speech tests](../../apps/api/src/meet-agent-speech.test.ts) exercise a blocked read, a failed stream and recovery on both databases (AGH-301, AGH-302).

#### Optional live answers

In Admin › Apps › AI models, keep live transcription, call hosting and the meeting host voice enabled. These can use OpenRouter for recognition, text and speech. Add and test a Google Gemini or Alibaba Qwen connection, enable a compatible audio model in Models and bind it explicitly to **Meeting voice Q&A** in Features. Start a call with an appointed, listening host agent. After the spoken AI introduction, another participant can address the agent by name. An ordinary public question can use native audio when there is no presentation, agenda context, pending follow-up or custom host instruction. The appointer's commands and questions about a presented file continue through the usual host workflow.

Hearing still needs the existing permission and an active PCM-capable voice service. The recognizer waits for a final address before the host can release a single corresponding microphone turn. The meeting never sends room history or tools to Live. A hold, lost listening lease or human interruption cancels work. Before the first audio chunk, a provider outage can fall back to the configured host workflow. An interrupted answer is never automatically replayed. Test with `node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern='sqlite: .* live captions' apps/api/src/meet-agent-speech.test.ts` using loopback fixtures.

**Direct speech translation** is optional. Bind a compatible speech translator separately and keep caption translation and spoken interpretation configured. While an appointed host is listening, the voice API can offer one final microphone turn locally for up to five seconds. Only the live interpretation hook can use it, for a language with a subscribing listener. A different API, a missing or segmented turn, or an unavailable native model uses the caption and ordinary voice route. Audio never enters a caption or the event bus.

### MA4: Presenting a file and spoken narration

In **Present a workspace file**, a host can opt into starting a lecture on file selection. The choice discloses that everyone can hear the notes and that the host's agent joins if necessary. Hearing has a separate opt-in. With hearing enabled, the appointer can address the agent by name and say "start the lecture", "pause lecture", "resume lecture" or "stop lecture" in English or Chinese. Only the current presentation can be controlled. A voice command cannot open a file or turn on hearing. Stopping narration leaves the listening choice unchanged.

Addressing the agent with "present Q4 Brief" on the host's private listener or their own final live caption pre-fills the picker. With meeting listening on, signaling sends a picker hint only to the requesting speaker, even when their captions are off. The spoken request is still audible to the meeting and may appear in others' captions. Only the host sees the search results. Matching keeps duplicates and ranks exact names first. Selecting a row confirms sharing. The title request never authorizes a model tool call.

The picker offers automatic continuation with listening. Other callers opt in with `resumeAfterQuestions` on `meet.present.narrate` when starting a lecture. After a voice interruption, a successful answer to a clear question must play and the room must remain quiet for the configured turn pause. Follow-up questions, withheld or unknown answers, another speaker and revoked listening leave the lecture paused. The callback belongs to the interrupted cursor and delegation. A stop, host pause, slide change or new lecture invalidates it. The server resumes at the unfinished sentence with fresh authorization. The cursor lives in memory and survives browser reconnection only while the same presentation service remains active.

`server/presentation.ts` implements `meet.present.start`, `meet.present.stop`, `meet.present.view`, `meet.present.get` and `meet.present.narrate` (all over HTTP, MCP, CLI and automation) with events `meet.presentation.started`, `meet.presentation.stopped` and `meet.presentation.narrated` (metadata only, never speech text). Every presentation host act is declared in `CALL_ROLE_ACTS.host` and registered in `HOST_ACTS` (`meet.present.start` guarded by AX2 audience readability; `.view`, `.stop` and `.narrate` on `free`).

- **Cross-API reads (AGH-130):** When an admitted viewer asks for the current presentation on another API, a shared bus carries a bounded snapshot request to the API with the active presentation. Simultaneous reads for the same workspace and call share the pending request. A missing reply expires in 500 ms. No peer response is installed as an active presentation or used for an Office grant. Presenter writes, narration and temporary file access still depend on the owning API.
- **View sync and temporary access (AGH-130 to AGH-132, AGH-134):** Validated whitelisted Univer `OPERATION` commands update the latest view snapshot and broadcast `liveshare.operation` over `PRESENTATION_COLLAB`. `CALL_PRESENTATIONS.mayViewPresented` grants view-only collaboration access strictly while the participant is admitted to a call presenting the file — never granting Drive access, edits, comments or history — and evicts temporary sessions immediately on stop, leave or call end.
- **Continuous lecture (AGH-133, HAT-39).** Only the admitted appointer acting in person starts or resumes a lecture. The server captures page IDs from the selected page onward. It reads each page under the appointer's access, uses speaker notes first and falls back to a draft. Each sentence goes through `meet.agent.say` with fresh appointment checks. A human interruption, hold or uncertain audio delivery pauses at the unfinished sentence. Resume reads the page again and restarts that page if the content changed. A browser reconnect reads the current state with `meet.present.get`. The checkpoint is in memory on the presenting API. Stopping, a manual page switch, revocation or loss of the owning process discards it. Snapshots and events exclude notes and generated speech.
- **Spoken narration (AGH-133, HAT-39):** `meet.present.narrate` enforces AX1 appointment checks (for agents) or `personInPerson` (for the host who appointed the agent), checks speech availability (degrading cleanly without breaking visual presentation), reads ordered slides/pages and speaker notes under the host's Drive read access via `PRESENTATION_COLLAB.readPages`, optionally navigates to a requested or next slide/page, selects host script > speaker notes > concise explanation drafted via `CALL_AGENT_ANSWERS.draftNarration` (with deterministic fallback), and speaks through `meet.agent.say` inside the capability pipeline. Narration yields immediately on MA3 human barge-in (`barge_in`), host hold (`held`), slide switch (`slide_changed`), explicit stop (`stopped`), or stopping the presentation (`presentation_stopped`).

### MA5: Hosting by the agenda

`server/agenda.ts` stores one structured agenda per meeting (`call_id = ""`) and per call (`meet_agendas`, migration 370). When a call's agenda is first read or advanced, it seeds from the meeting's planned agenda or the linked Calendar event (`CALL_EVENTS.agenda`) and carries open action items from the previous call of the same meeting.

Capabilities: `meet.agenda.get`, `meet.agenda.update`, `meet.agenda.advance`, `meet.agenda.park`, `meet.agenda.decide`, `meet.hand.next` (all over HTTP, MCP, CLI and automation; registered as `free` host acts in `CALL_ROLE_ACTS.host` so an appointed, unheld hosting agent may operate them under AX1 `appointmentMark`), and `meet.agent.instruct` (person-in-person only, `never` for agents, left out of CLI). Non-hosts, held or unappointed agents, and OAuth apps without host authority are refused. `meet.agenda.decide` with `announce: true` speaks the decision, action owner and date aloud via `meet.agent.say` (preserving AX2 audience safety) for confirmation while keeping unspecified owners or due dates explicit (`"unspecified"`).

Settings: `meet.agendaWarningPercent` (default `80`), `meet.agendaClosingMinutes` (default `5`), and `meet.agendaOffTopicSeconds` (default `120`), all evaluated against the injected `TIME` clock for deterministic tests. `server/agenda.ts` registers a `CallPromptSource` (`meet.agenda`) on `CALL_VOICE_SESSIONS` that generates structured hosting prompts for opening, 80%/100% timekeeping warnings, closing summary, 2-minute off-topic parking, raised-hand queue calling (strictly in `handRaisedAt` order, also triggered by `rtc.participant.hand`), and host instructions, and provides `CALL_AGENDA_NOTES` so `modules/minutes` marks confirmed items and appends `## Parked items` with who raised each point.

In the page, `client/AgendaPanel.tsx` adds the stage timer pill (`AgendaPill`) and the `Agenda` side panel (`AgendaPanel`) for all admitted participants, with host-only controls to open/advance/close, extend by 5 minutes, call the next raised hand, record decisions/actions, park items and send an instruction to the hosting agent.

### MA6: Grounded meeting Q&A and Sources panel

`server/answers.ts` implements `meet.agent.ask`, `meet.sources.list`, and `meet.openquestion.add` on HTTP, MCP, CLI, and automation, plus `CALL_OPEN_QUESTIONS` for `modules/minutes` and automatic in-call message answering when a participant addresses the appointed hosting agent by name (`addressedInMessage`). Meetings carry attached Drive file IDs (`meet_meetings.files`, migration 375), agent-posted messages carry `by_agent`, and answers/open questions live in `meet_call_answers` and `meet_open_questions` (both registered in `workspaceTables`).

- **Audience & pair safety (AGH-010 to AGH-013, AGH-152, AGH-154):** Public questions call `CALL_AGENT_ANSWERS.answer` in `"public"` mode, re-checking every source against the current call audience (`readableNow`) right before posting or speaking and withholding cleanly without leaking names or excerpts if someone without access is present or joins mid-answer. Private questions (`private: true`) run in `"private"` mode against what BOTH requester and host may read, store `recipient = context.actor.id`, never speak aloud, never post to chat, emit no public event, and are filtered strictly by `recipient` in `meet.sources.list`.
- **Per-reader citation redaction & live updates:** `meet.sources.list` re-checks each citation's `sourceResource` against the caller's own current Drive access so revoked sources redact their title, excerpt, and link for that reader. Public answers broadcast `{ type: "sources.updated" }` on call signaling and emit `meet.answer.posted`; open questions emit `meet.openquestion.noted` and appear in `MeetingSummary.openQuestions`.
- **Client (`client/SourcesPanel.tsx`):** Sits in the call's 360px side panel slot (full-screen sheet on phone) with Public / Private (only you) mode, clickable citations, "Note for minutes" action on unanswered questions, and an **Only you** private section.

### MA7: In-call interaction (polls, Q&A, reactions, breakout rooms, quick quizzes)

`server/interaction.ts` implements all five Meet interaction features for people and programs first with no model, sharing contracts in `platform/core/src/call-interaction.ts` and storage in migration `380` (`meet_polls`, `meet_poll_voters`, `meet_poll_votes`, `meet_questions`, `meet_question_votes`, `meet_breakouts`, `meet_call_interactions` on SQLite and PostgreSQL):

- **Polls & quick quizzes (`meet.poll.*`)**: 2–10 options, single or multiple choice, named or anonymous. Single-vote enforcement uses `meet_poll_voters (workspace_id, poll_id, user_id)` while `meet_poll_votes` omits `voter_id` and `voter_name` on anonymous polls/quizzes so ballots are structurally unlinkable even in storage. Quick quizzes (`kind: "quiz"`) hide `correctOptions` and `explanation` from non-hosts while open, and reveal aggregate accuracy (`correctCount`, `totalResponses`, `accuracy`) on close, omitting individual `scores` on anonymous quizzes.
- **Q&A queue (`meet.question.*`)**: admitted participants submit named or anonymous questions and upvote/unvote them; hosts, co-hosts and an appointed hosting agent sort by upvotes or recency, mark answered (with optional answer text and assignee) and hide or restore items.
- **Emoji reactions (`meet.reaction.*`)**: nine fixed Google Meet emojis, per-participant rate-limited, held only in an in-memory ring buffer per call and broadcast live via `CALLS.broadcastLive` over signaling (`{ type: "reaction" }` and `{ type: "reactions.state" }`). Reactions are never written to the database and never emitted on `EVENTS` (AGH-046). `meet.reaction.summary` omits `recent` (sender names) whenever the caller names an agent.
- **Breakout rooms (`meet.breakout.*`)**: up to 100 rooms per call with manual assignment or shuffle, opened as real RTC calls (`origin: { type: "meet.breakout", id: roomId }`) with `BreakoutRoomRecord.hostIds` stored for admission without re-entering `CALLS`, optional timer and 30-second closing countdown, participant help alerts, host broadcasts and full cleanup (`CALLS.closeCall` with `"ended"`) on close or when the main call ends.
- **AX1 `HOST_ACTS` & authorization**: every capability verifies admitted participant or host/co-host/appointed hosting agent standing (refusing non-participants, cross-call/cross-workspace callers, and held or stopped agents). `registerHostActs` registers the host interaction acts with `HOST_ACTS` (with `meet.poll.create` guarded so polls run `"free"` and quizzes `"ask"`), and `MeetAgentOptions.hostActs` supplies the full `HOST_ACTS.of("host")` set to newly appointed agents.

### MA11: Live translation

First run and the Admin shortcut propose live captions, caption translation and spoken interpretation together when configured. Translation needs live captions. Spoken interpretation needs both. Missing call voice or media configuration blocks the dependent suggestions. An administrator must confirm each choice. Enabling these features starts no microphone, recording or transcription job.

In Admin › Apps › AI models › Features, an organization enables each stage and either follows the model for its role or selects a model for that feature. Each stage uses the Models queue, data policy, fallback rules and usage accounting. The client receives results over the existing call connection and holds no provider credentials.

| Feature | Input to the selected model | When unavailable |
| --- | --- | --- |
| Live captions in calls (`transcription.live`) | Microphone audio from the optional call voice service | No new recognized captions. The media call continues. |
| Meeting caption translation (`meet.captionTranslation`) | Caption text for each requested language | Readers get the original captions. No automatic interpretation runs for untranslated captions. |
| Meeting spoken interpretation (`meet.interpretation`) | Translated text | Readers can still use translated captions. |

**Upgrade.** Administrators who used Chat's translator for Meet must enable Meeting caption translation explicitly. The feature needs the Translation module. No Chat credential, model assignment or opt-in is copied. Meeting text retains the private-data restrictions for messages and recordings through both text stages. The spoken stage also retains the existing restriction for typed input. A saved language or a cache hit cannot turn a disabled feature back on.

`server/translation.ts` implements per-listener live caption translation and optional private spoken interpretation (`meet.translation.get`, `meet.translation.set`, `meet.translation.captions`, `meet.translation.interpret`, event `meet.translation.changed`) over HTTP, MCP, CLI and flows. Each participant's choice is stored in `rtc_caption_preferences` (migration 400) and never alters another participant's captions or audio. Translations use the meeting-specific model selection through the `TEXT_TRANSLATOR` port (`platform/server-core/src/translation.ts`, provided by `modules/translation`) and are deduplicated in-flight and cached per `(call, caption, target language)` in `rtc_caption_translations` (deleted when the call ends). Private spoken interpretation uses model use `meet.interpretation` (AI feature `meet.interpretation`), caches audio in memory per `(call, caption, language)` until the call ends, delivers `{ type: "interpretation" }` over signaling solely to listeners who enabled it (never mixed into the room audio track), and ducks remote speaker audio in `Room.tsx` while marking playback as "Machine interpretation". The kept transcript in `modules/transcription` is always written from the original recognized speech and is never modified by live translation (AGH-197).
