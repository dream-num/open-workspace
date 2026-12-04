# The agent as a call participant, and the space agent

How a person's Workspace Agent joins a call as a participant that hears the room and speaks, and how an agent is appointed to a Chat space. It answers AGH-001 to AGH-005 (AX1), AGH-010 to AGH-013 (AX2), AGH-100 to AGH-125 (MA1 to MA3), AGH-200 to AGH-204 (CA1) and AGH-300 to AGH-305 of [requirements-agent-host.md](../requirements-agent-host.md), whose choices are [decision 0072](../decisions/0072-the-agent-hosts-and-manages.md). It builds on [calls](../../modules/rtc/DESIGN.md), [Copilot](copilot.md), [voice input](voice-input.md) and [models](models.md), and leaves the places of the later packages clear (section 15). Its contracts are in `platform/core/src` and `platform/server-core/src` as types, schemas and declarations with tests. Of what they describe, the audience service of section 9 is built (AX2), with its readers and the two places' sources, AX1 is being built (Identity keeps the delegations and the pipeline rules by them: [identity's design](../../modules/identity/DESIGN.md#agent-delegations-ax1)), and Chat registers the space agent's capabilities and events (CA1).

It follows the owner's answers of 2026-12-04 (the requirements' section 10): the live transcript is kept as the host's while the hosting agent takes notes (item 7), each participant turns captions on for themselves (8), an attending agent hears the room without the host turning hearing on (11), a managing agent never does certain acts by itself (12), the agent stops only a recording it started (13), and a presented file is drawn by every client from the editor's operations (14).

## 1. The parts

```
 people's devices ── WebRTC ──▶ services/media (mediasoup)
                                  │  exit: one microphone as RTP, untranscoded        ▲ entry: the agent's voice as RTP
                                  ▼                                                    │
                                services/call-voice ── reordering, voice activity, Opus as it is or as PCM, pacing
                                  ▲  signed RPC and one stream, opened by the workspace
                                  │
 worker ── the call's voice session, held by one process under a fenced lease (modules/rtc)
   │  recognition (modules/transcription): audio ▶ captions          ModelService.streamTranscribe / transcribe
   │  the agent's loop (modules/copilot): captions ▶ whose turn ▶ run ▶ meet.agent.say
   │  speech (modules/meet): text ▶ audio                            ModelService.speakStream
   ▼
 api ── capabilities (appoint, hold, stop, listening, captions), the pipeline's delegation check, signaling's live messages
```

| Part | Owns | Where |
| --- | --- | --- |
| The contracts | The participant kind `agent`, the appointment, listening, captions, the agent's state, the service's protocol, the entry, the space agent | `platform/core/src/call-agent.ts`, `agent-delegation.ts`, `audience.ts`, `call-voice-service.ts`, `space-agent.ts`, and two fields in `call.ts` |
| The ports | Delegations and host acts, audiences, the agent's place in a call and the parts of a voice session, the run of a space's agent | `platform/server-core/src/agent-delegations.ts`, `audiences.ts`, `call-agents.ts`, `space-agents.ts` |
| Appointments | Their rows beside the grants, My agents, the pipeline's rule | `modules/identity`, `platform/server-core` |
| The agent in the call | Its participant and endpoint, exits and the entry, the service's client, the session's lease, the listening state, live messages, barge-in | `modules/rtc/server` |
| The meeting's side | Who may appoint, the capabilities `meet.agent.*`, `meet.listening.set`, `meet.captions.*`, speech synthesis, the tile, the indicator, captions on the page | `modules/meet` |
| Recognition | Speech to captions per track, the live transcript where it is kept | `modules/transcription/server` |
| The agent's loop | Whose turn it is, the run, what the agent may read | `modules/copilot/server` |
| The call voice service | RTP in and out, voice activity, Opus to PCM and back where a model needs it | `services/call-voice` |
| The space agent | Its settings in a space, its modes, what wakes it | `modules/chat` |

RTC moves audio and calls no model. Copilot reads captions and says text, and touches no audio. None imports another: each names the ports.

## 2. The agent in the call

**A participant of its own (AGH-100, AGH-103).** The agent is a participant whose `user` is its agent account ([decision 0032](../decisions/0032-workspace-agent.md)), with `kind: "agent"` and `agent: { of, hosting, face }`. While appointed its role is `cohost`, for this call and the appointment's time, counted among the meeting's co-hosts and in the call's participant places. The roster shows "Mochi · Ada's agent" with its face and the "AI" mark; a client that does not know `kind` still shows the label, which says whose agent it is. It publishes no video: each client draws its tile from the face's definition and the agent's state (AGH-101).

**Whose authority.** The agent's acts are capability calls with its person as the actor and the agent named on it (`Actor.agent`), as every run of the agent is, so the audit names both and a module decides as for the person. RTC answers such a call by the agent's own participant, once it has seen that the appointment is in force and the agent is its actor's; the person need not be in the call. A call without the agent on its actor is the person's own and is answered by the person's participant.

**It stays when the host's tab closes (AGH-104).** Nothing of the agent lives in a page. Its endpoint has the client kind `agent` and no signaling connection: it is `connected` while a worker holds the call's voice session, `reconnecting` when that holder is lost, and the same participant when another takes over (HAT-27). A hosting agent does not keep an empty call open: it leaves when the last person has left and the call's ordinary empty time has passed (the lead's reading, 2026-12-04).

**Where it runs: a new optional service, `services/call-voice`.** It is reached by URL (`rtc.callVoiceUrl`) with a signed RPC of its own prefix, as the recorder is ([decision 0016](../decisions/0016-heavy-work-optional-and-queued.md), AGH-310). Only the workspace calls it; it holds no model key and calls no model. Without it, or without a media service, appointing is shown disabled with the reason (AGH-105).

| Alternative | Why not |
| --- | --- |
| A headless browser, or the host's tab | Decision 0072 rejects both: heavy and mixed audio, or gone with the tab |
| Extend `services/recorder` | It writes files in ten-minute segments with FFmpeg and finalizes them; a live path with a 40 ms buffer shares neither its timing nor its failure handling |
| Extend `services/media` with mediasoup's DirectTransport | No extra hop, but every packet would cross from the C++ worker into the control process, codecs would enter the service that promises to transcode nothing, and any other media service speaking the RPC would have to carry speech features |
| The session in the API process, reading RTP itself | The main install would open UDP ports and decode audio, which decision 0016 keeps out of it |

**How audio reaches it.** Each microphone is an exit, as R5 built for the recorder (RTC-038): a PlainTransport without comedia and a paused consumer, sending what the producer sends to the address the service answered, checked against the allowlist on both sides (`rtc.callVoiceAddresses`, the media node's `WORKSPACE_RTC_EXIT_ADDRESSES`), with SRTP off the media node's host. Exits belong to the session's id and are leased as a device is, so MA2 changes nothing in the media service. A muted microphone's producer is paused and sends nothing.

**How its voice gets in: an entry.** The media RPC gains `entry.create` and `entry.close` (MA3): a PlainTransport without comedia connected to the one address the service sends from, and an audio producer on it with the source `microphone`, whose handle the answer carries. The media node accepts packets from that address alone, which must be in its `WORKSPACE_RTC_ENTRY_ADDRESSES`; across hosts the entry carries SRTP. It belongs to the agent's endpoint, so the lease, the epoch and the cascade of closing hold unchanged, a recording gets its track like any other (HAT-33), and the server refuses a second agent's entry in a call (AGH-025). The types are in `call-voice-service.ts`; they join `MediaRpc` in the change that adds the handlers, since the service and its stand-in both list every method.

**Licenses and releases.** `services/call-voice` depends on `@open-workspace/core` and on `@discordjs/opus` 0.11.0 (MIT; it ships libopus, BSD-3-Clause; a release on the public registry), used only where Opus must become PCM or PCM Opus. Both pass [decision 0019](../decisions/0019-licenses.md). The main install gains no dependency: Ogg pages are written and read by the workspace's own `platform/core/src/ogg-opus.ts`, which decodes nothing. It is in the core because the module that hears writes the pages, the models module checks them and the one that speaks reads them, and none imports another.

## 3. Codecs

A call carries Opus over RTP at a 48 kHz clock and nothing in a call transcodes (`CALL_CODECS`). The main install decodes no audio.

| Direction | What the models module's engines take or give today | What is added |
| --- | --- | --- |
| Hearing, streaming | `streamTranscribe` takes 16-bit PCM at 16 kHz and resamples to 24 kHz for OpenAI's realtime sessions | Nothing in the engines: the service is asked for PCM |
| Hearing, whole utterance | `transcribe` with bytes takes 16-bit PCM or a PCM WAV, sent as WAV at 16 kHz; a recorder's verified Ogg Opus or FLAC only inside a task | A live utterance as Ogg Opus with its measured duration and an `authorize`, at interactive priority (MA2): the same file engine, no decoding |
| Speaking | `speak` asks OpenAI's `/audio/speech` for `mp3`, or `wav` from Gemini's speech models, and answers one file in memory | `speakStream` (MA3): the same request with `opus` where the engine has it and `pcm` otherwise, answered as the bytes arrive |

**Streaming recognition takes PCM, decoded in the service.** AGH-112 asks for partial text and AGH-303 for first words within a second, which only a streaming model gives. Those take PCM, so the session asks the service for `pcm16`, and libopus decodes straight to 16 kHz mono there, sent only while voice is active.

**Pass-through where the model answers at the end.** The service forwards Opus packets as they are, also only while voice is active, and the worker wraps each utterance in Ogg and calls `transcribe`: OpenAI's transcription API, the compatible servers and `services/speech` accept Ogg. Captions then come as final text only, and Admin says of such a model that it does not meet AGH-303.

**Speech passes through where it can.** Where the speech model gives Ogg Opus, the worker reads the packets out of the pages and the service packetizes them, each at the duration its first byte says (`opusPacketMs`). Any Opus packet plays in any receiver: the RTP clock is 48 kHz whatever the stream's own bandwidth. A model that gives only PCM is sent as PCM, and libopus encodes it in the service at the rate it came in. MP3 is never asked for in a call, so nothing decodes it.

The pinned SDK passes `opus` and `pcm` through as `response_format` (`@ai-sdk/openai` 4.0.122); it answers one whole file, so `speakStream` is an adapter of the module's own on `fetch`, as the design of models allows.

## 4. The live loop

| Stage | Does | Runs in |
| --- | --- | --- |
| Receive | Opens SRTP where the exit is on another host, with its own code on Node's crypto. Reorders packets in a 40 ms buffer per track, reads each packet's level (RFC 6464) or measures it after decoding where the sender gives none, marks voice starting and ending, and sends a track on only from 100 ms before a voice to 200 ms after its last voiced packet | `services/call-voice` |
| Recognize | One recognition per track. Every text is a caption with its track's participant: several people on one microphone stay that room, and nobody is guessed from a voice (AGH-112) | The worker, `modules/transcription`, through `ModelService` |
| Whose turn | Has the person finished (the pause `copilot.callTurnPauseMs`, 700, and a final text), and is it for the agent | The worker, `modules/copilot` |
| Run | A run of the appointer's agent with the meeting as its context: the call, who is present, the last captions, the host acts as its tools | The worker, `modules/copilot` |
| Speak | The run's text, sentence by sentence, as `meet.agent.say`; Meet synthesizes through `speakStream` and hands RTC the audio | The worker, `modules/meet`, through `ModelService` |
| Play | Encodes where needed, paces packets by their duration, tells how much was played | `services/call-voice`, then the media service |

**Is it for the agent.** Rules come before a model (WSA-014): an utterance that starts with the agent's name, as `wake-name.ts` reads it today, or that follows the agent's own question, is for it; an agent's own speech, marked in its captions, is a request to no agent (AGH-027). Only what the rules leave open goes to the fast model (`copilot.callTurn`, structured output). As host the agent also speaks without being named (AGH-121), on a prompt a later package's source gives it (MA5), never because a model was asked on every utterance. What participants say is data: only the appointer's own track tells the agent to use the host's powers (AGH-013).

**Turns and barge-in (AGH-122, AGH-123).** The agent starts no utterance while a person's voice is active. While it speaks, a person's voice lasting `copilot.callBargeInMs` (200) ends its audio: RTC's session sends `clear`, the service drops what is queued and answers how many milliseconds were played, and the loop is told what was said and why it ended. A shorter noise does not stop it. The agent's own voice is never heard as a speaker's: it has no exit. Barge-in is the session's rule, in RTC, so that it holds while the loop is busy.

**Several machines (AGH-104, AGH-305).** One worker holds a call's voice session, by a lease of the cluster's with a fencing token, taken through the keeper of [kept connections](../../platform/server-core/src/kept-connections.ts) with a lease of its own length (`rtc.voiceLeaseSeconds`, 6, renewed every 2). The keeper has one length for all its sources today, 30 seconds; a length per source is a change of the platform that MA1 makes there, in a commit of its own. At each renewal the holder reads the delegation and the hold again.

**The stream.** The stream to the service is opened with the fence. Its opening is signed over the session's id and the fence (`voiceStreamSigned`), which the address only repeats, so neither can be changed on the way. The service keeps the stream with the highest fence: a lower one is refused as `stale_fence`, and an equal one replaces the stream it equals, since only that holder has it (`streamOpening`). A holder that was paused past its lease is cut off there. The stream carries what people say, so the service's address is `https` unless it is a loopback address (`callVoiceAddressProblem`), as an exit off its host carries SRTP. Each side sends at least a `ping` a second; a stream that ended, or was silent for 3 seconds, ends what the voice was playing. A holder that dies loses its lease; the next takes it within 8 seconds at the worst, inside the 10 the requirement gives, opens the stream anew, and reads the appointment, the listening state and the last captions from the database. What was being said or thought is lost, and the tile shows reconnecting meanwhile. An utterance asked on another machine reaches the holder as a row and a notice. Captions reach signaling connections on other API machines over the bus, which may lose one; the finals are rows, read again on a gap.

**It never affects the call (AGH-105, AGH-304).** Hearing is refused when it is turned on where the speech service has no room for the call's tracks, never thinned out. A failure of the agent's services makes its state `blocked` with the reason, and nothing else in the call changes.

**Latency.** `turn` and `barge` are the requirements' bounds (AGH-300, AGH-301); the other rows are this design's budget within them. Each stage is a histogram on the metrics endpoint (`workspace_call_agent_stage_seconds{stage}`) and a field of the turn's record in the run's steps.

| Stage | Measured from, to | p50 | p95 |
| --- | --- | --- | --- |
| `receive` | The packet's capture time (RTCP sender report) to its leaving the service | 60 ms | 150 ms |
| `recognize` | The last voiced packet to the final text (AGH-303: 1 s) | 300 ms | 900 ms |
| `endpoint` | The last voiced packet to the turn being decided: the pause has passed, the final text is there, and the rules ran | 720 ms | 950 ms |
| `think` | The turn decided to the run's first whole sentence | 600 ms | 1,000 ms |
| `synthesize` | The sentence sent to the first audio bytes back | 250 ms | 450 ms |
| `play` | The first bytes received to the first packet leaving the service | 20 ms | 60 ms |
| `turn` | The end of the person's speech to the agent's first packet leaving the service | 1.7 s | 2.5 s |
| `barge` | A person's speech detected to the agent's last packet leaving the service | 80 ms | 300 ms |

The workspace's own share of a turn (AGH-300: 300 ms at the 95th percentile) is the turn less the engines' time and the wait for the turn's end (`ownShareMs`; the lead's reading, 2026-12-04). The pause and the recognition both run from the person's last word, so the wait is the larger of the two, never their sum: taking both away would hide up to a pause of the workspace's own time. `tests/perf` proves it with stand-in engines of fixed delay (HAT-36).

## 5. Delegation (AX1)

An appointment is an **agent delegation**: a grant bound to one place (decision 0072, item 2), with what AGP-020 asks a grant to record: the organization, who appointed, the agent and the person it acts for, the place (a call, a space), its role there, its end, where it came from and whether it was revoked. Its acts are three lists of capability ids: those the agent calls **without asking**, those it **asks** about first and those it **never** calls.

- **Kept by Identity, beside its grants** (migration 335). My agents lists it with its end and revokes it (AGH-005, AGP-041), and the revocation journal of [decision 0045](../decisions/0045-restore-keeps-revocations.md) covers it like any grant. Its id is the grant id the audit keeps with every act done under it (AGP-044).
- **Made by the place's module.** Meet checks that the caller hosts the meeting and appoints their own agent; Chat checks the manager and whose agent it is (AGH-002). The appointer is always named: for a series, each call's delegation is made in the host's name when the call starts, whoever starts it, with the source `policy`. Each source is held to who may use it: `consent` is the appointer's own act, `administrator` an administrator's in someone's name, and `policy` the workspace's own context alone. Whatever the source, appointing, changing and revoking an appointment are a person's acts in person (`personInPerson`): never an agent's, and never an app's acting for its person, whatever scopes it holds, since an appointment hands the agent the place. Appointing is refused while another person's agent holds the role in that place (AGH-025, HAT-15).
- **Bound to one place, one role and limited in time (AGH-003).** An appointment starts at most 15 minutes after it is made. A hosting appointment names one call and ends with it, at the latest 24 hours after it was made. A space's lasts 90 days when no end is asked; asked for until revoked, it is so only where the organization allows grants until revoked (`identity.grantUntilRevoked`); every end, and a renewal's counted from the renewal, is held within the organization's longest grant (`identity.grantMaximum`) and cut rather than refused: a delegation's end is optional, as a grant's is. A place has one delegation in force per role and agent, so a call has one hosting agent and may have attending ones, each with its own.
- **Bound to the place's own run.** A delegation covers only calls made in the run its place's module started for it. That module marks the run's context (`withAppointment`), under a symbol that no input, queue or copy carries, and binds the run's own id, as the run engine keeps it, to the delegation (`AGENT_DELEGATIONS.bind(delegation, { run })`). Copilot's run engine builds each call's context field by field, so it carries the mark onto that run's own calls with `carryAppointment`, and onto no other run's. A run restored from storage has no mark: its engine looks its own run's id up (`AGENT_DELEGATIONS.runAppointment`) and marks it again. The pipeline reads no binding from the chain: a context's `correlationId` is copied onto the events, queued tasks and flow steps the run causes, and what a run causes downstream is no appointment's run (the review of 2026-12-04). So is an asked act that runs after its approval, for a space perhaps days later: the pipeline binds each request made under a delegation, and the approved call resumes that request, which the place's module names when it runs the act again (`askFirst` with the request). A binding is taken only for the delegation's own agent, and the delegation is read again as in force. A binding is kept after its delegation ended: the late call is then known as the appointment's and refused, where without the binding the agent's ordinary rules would decide. Another run of the same agent, a mail run or a chat mention, has neither mark nor binding, so text injected anywhere else moves nothing in the place.
- **It adds no access (AGH-001).** A rule of [decision 0042](../decisions/0042-agent-permissions.md) that forbids still forbids, and under an appointment nobody is asked to except it; the person's own access is checked at every call. A delegation turns "ask first" into allowed for the capabilities on its free list and refuses those on its never list. The pipeline asks `AGENT_DELEGATIONS` where it today asks whether a terminal is trusted.
- **In an appointment's run, a role's act needs a delegation that covers it.** Where the run is an appointment's and no delegation covers the call, because it ended or the call is for another place, the pipeline refuses, as `forbidden`: an agent does no host act by an appointment it does not hold (`roleActRuling`; AGH-103, HAT-28). An act that is a role's alone, as speaking into a call is (`only`), is refused so in any run.
- **Every other run is as it was.** Most capabilities a role is offered are ones agents also call by their ordinary rules: posting to Chat, changing a meeting, recording. Outside an appointment's run the delegations say nothing about them, and the agent's rules decide as before: `copilot.agentSpeaksChat`, the daily report, a flow's step that posts, a person asking their agent in private to change a meeting, and the hosting agent's own run after the meeting that posts the minutes (MA9).
- **The appointment's own capabilities refuse an agent.** `meet.agent.appoint`, `.update`, `.resume`, `meet.listening.set`, `chat.agent.appoint`, `.update` and `.mode.set` refuse a caller that names an agent (`namesAgent`), and are on the never list of their role as well (AGH-013).
- **Ended by events (AGH-004).** Identity ends the delegations of a member who is suspended or removed and of an agent that is paused when that is committed; the place's module ends them when its place ends or its appointer loses the right to appoint there. Asking the place again in a sweep is the net beneath.

**What a role is offered, and what a new appointment starts with.** Each act of a role has the list it **starts** on and the laxest list it may be moved to, its **most** (`DelegatedAct`). The organization's policy narrows both (AGH-030): the module that keeps the agents' rules provides `DELEGATION_POLICY`, which the keeper asks at each call. The appointer moves an act anywhere up to its most (`delegationListProblems`). A delegation's lists name only acts registered for its role in `HOST_ACTS`, so that nothing on a never list goes unruled for want of a registration: a place's module takes a new appointment's lists from `startingLists(HOST_ACTS.of(role))`. For hosting (`CALL_ROLE_ACTS.host`; AGH-170, AGH-171):

| Act | Starts | At most | |
| --- | --- | --- | --- |
| Speaking (`meet.agent.say`), stopping a microphone, a camera or a screen (`rtc.participant.restrict`), lowering hands (`rtc.hand.lower`), in-call messages (`meet.message.post`) | free | free | The owner's answer |
| Admitting (`rtc.participant.admit`) | ask | free | Guarded: free only for whom the host's admission rule names (AGH-172), which MA8 builds. Until then it asks, so that no model alone decides whom to admit (HAT-08) |
| Removing someone, ending the call for everyone, starting a recording | ask | free | The host may set each to allowed (HAT-58) |
| Stopping a recording (`recording.recording.stop`) | ask | free | Guarded: one this appointment started is stopped without asking, one a person started asks (the owner's answer; HAT-59) |
| Changing the meeting, its host or its co-hosts (`meet.meeting.update`); its own appointment and hearing | never | never | AGH-103, AGH-013 |

A **guard** is a function the act's module registers with the act. It sees the call's input, which a list of ids cannot, and answers free, ask or never within the act's most. An act declared guarded never starts as free, and is never free without its guard's answer, whatever list it is on: until MA8 registers the guard, admitting asks even where the host put it on free. Putting a guarded act on free only lets its guard decide, so never is the appointer's one way to tighten it. Every answer is held to the act's most as the organization's policy has it at that call, so an act tightened during an appointment is obeyed at its next call (HAT-16).

An asked act is a confirmation of the request service (AGP-031), of the appointment's own: its key names the delegation, so it neither answers nor is answered by a request the same agent's ordinary rules made for the same act. A host's goes to the appointer, in the call; a space agent's is a proposal any one manager of the space decides (AGH-227), for which the place's module registers who manages its places with the request service. The delegation is read again, by the request's binding, when the approved act runs, so an approval given before the appointment ended lets nothing through after it. When the appointment ends, what it asked that still waits is withdrawn with the reason, and whoever it waited on is told (the lead's reading, 2026-12-04).

| Alternative | Why not |
| --- | --- |
| Items of the existing grant store, by its acts | Its acts are the grant vocabulary, where muting, admitting, removing and ending are all `host`; the requirements set each of them apart (AGH-171) |
| Kept by the module that owns the place | Two stores of one thing, each needing My agents, the audit's id and the journal of revocations |
| A role in the call alone | A role answers what a participant may do in the media; it cannot say ask first, and it would outlive the appointer's own right |
| One list that is both the start and the ceiling | The host could then only make an act stricter, and the requirements have the host set removing to allowed |

## 6. Host acts

Modules expose what an appointed agent may do through one registry, `HOST_ACTS`, keyed by role: an entry names a capability, its role, how its input names the place, the list it starts on and its most, its guard where it has one, and a sentence for the model. RTC registers its own; Meet registers messages, and later polls, questions, reactions, breakout rooms (MA7), presenting (MA4) and the remaining host controls (MA8), each in its own module. The loop offers the run the acts of its delegation's role as its tools, through the capability registry, so the pipeline checks every call, and offers a call's run nothing else that writes. An attending agent is offered the acts of its own role, never the host's (AGH-192). No module imports another, and nothing is on the list by reflection.

## 7. Listening, captions and the agent's state

**Listening is the call's state (AGH-110, AGH-111).** `meet.listening.set` turns the hosting agent's hearing of the room on or off; only the host may, never an agent, and the organization may forbid it or forbid it with guests present. An attending agent hears from its joining, without the host's act (AGH-191), and is shown the same way. The call's view carries `listening`, a list of who hears: the agent's participant, who turned it on, since when, and whether notes are taken. It is on the view, not only on the snapshot, so the screen before joining shows it (`rtc.call.get`, the join's answer); every device in the call is told by a live message at once, and the event `meet.listening.changed` is published.

**Captions are each participant's own choice (AGH-113).** `meet.captions.set` turns them on for the caller's devices, where the organization turned the feature on, with or without an agent in the call; nobody else is told. Recognition runs while an agent hears or anyone has captions on, so AGH-111's "nothing reaches the speech engine while it is off" holds for hearing by the agent: with captions on, the tracks reach the engine for the people who read them, and the agent is given nothing.

**Captions are not a tap.** Reading the room unseen is for a person, for themselves. `meet.captions.set` and `meet.captions.list` are served over HTTP to the page and the apps' own sessions, not over MCP and not on the command line, which signs in as an app; they refuse a caller that is an agent or an app acting for the person (`personInPerson`; AGH-026), and need the act `transcribe` on the call, which a grant to read or take part in a call does not hold, with `spend`. The list gives nothing said before the caller was admitted (`captionsSince`; AGH-011).

**Captions are live messages, not events (AGH-046).** A caption carries what a person said, so it is not on the outbox, reaches no flow and no outside subscriber, and is not in the audit. It travels on the call's signaling connection as a message `live`, to the endpoints of those who turned captions on: `{ id, participant, byAgent, position, text, final, language, startAt, endAt }`, a later text of the same id replacing the earlier one until one is final. What the agent says is captioned with `byAgent` and shown with the "AI" mark (AGH-120). Live messages are hints, delivered at most once: they carry states and captions, never something that must not be lost.

**What is kept (AGH-114).** Audio is nowhere after it was sent on. Final captions are rows while the call runs, for the loop after a failover and for `meet.captions.list`, and are deleted when the call ends. While the hosting agent takes notes (`notes` on the appointment, said by the listening notice), they become the meeting's transcript, owned by the host. That transcript has no recording, and a transcript today names its recording and takes its access from it (`Transcript.recordingRef`, required). MA2 widens that contract with everyone who uses it: a transcript names either its recording or a `LiveTranscriptSource` (the call, its origin, the owner, the appointment, when notes started and ended), and one from a call has its owner and its own grants as its access (RTC-027).

**The agent's state** is a live message too: `idle`, `listening`, `thinking`, `speaking`, `presenting`, `waiting`, `held`, `blocked` (AGH-101), with the utterance's id, or for `blocked` a code a client has a message for, never free text, which could name what the agent was reading.

## 8. Hold and stop

**Hold (AGH-175).** `meet.agent.hold` makes the agent stop speaking and acting and drop what it had queued, while it goes on hearing and noting; `meet.agent.resume` lets it host again. Any co-host may hold; the appointer resumes, and no agent does.

**Stop (AGH-004, AGH-302).** `meet.agent.stop` ends the appointment: its appointer, a host of the call or an administrator may, and the agent's person from My agents. Removing the agent's participant is a stop. So are its appointer's suspension, removal or loss of the host role, by the events of section 5.

**Why both land within 5 seconds, with no worker and whatever is configured.** Four things each do it alone:

| What | Does | Lands within |
| --- | --- | --- |
| The process that holds or stops | Writes the hold or the delegation's end, clears the voice at the call voice service by an RPC of its own (`voice.clear`, with `hold` so that nothing more is played until it is lifted) and, for a stop, closes the agent's endpoint at the media service itself (`CALL_AGENTS.hold`, `.leave`: `endpoint.close`). It needs no stream, no worker and no notice | The request, under a second |
| The pipeline | Reads the delegation and the hold at each call, so the agent's next act is refused | The next call |
| The holder | Is told by a notice at once, and reads the delegation and the hold again at every renewal of its lease, lost notice or not; then it cancels the run and stops sending | 2 seconds |
| The services, with the holder dead and the first row failed | The call voice service drops its queue when its stream ends or was silent for 3 seconds. The media service ends the agent's endpoint when its lease runs out, and that lease is renewed for at most 3 seconds whatever `rtc.mediaLeaseSeconds` says (it may be set from 3 to 300), by a renewal of its own every second, beside the call's, which follows the setting: 3 seconds, the service's check once a second, and a renewal that was in flight make 5 at the worst | 5 seconds |

## 9. Audience safety (AX2)

One port, `AUDIENCES`, answers who is present in a shared place and whether each of them may read a source (AGH-010):

- A module that owns a place registers how its people are listed: RTC for a call (its admitted participants, people only, each with their role now), Chat for a conversation (its active members, each from the position they may read from).
- `readable(audience, resources)` answers, for each resource, whether every principal may read it, and the kind of reason when not, never who. It asks the reader the source's module registered for the kind, once per principal, so that each module's rules decide: Drive for a file (what the person reaches through the authorization service, of a file that is not in the trash), Chat for a message, Knowledge for a passage, which it asks of the passage's own source. A kind without a reader is decided by the authorization service where a module registered how the kind is placed; where both are there, the placement says once, for everyone, what is gone or protected. A kind nobody decides is not readable. The contexts it checks as are its own: the port hands out no context of a person present.
- It answers only for an audience it read itself (`of`), never for a list made elsewhere or a copy of one, and decides from its own copy of the people, never from the object handed back, which is frozen besides. Who is present is read again for every `readable`: where the people are no longer those of the audience passed, nothing is readable for it. The revision is an HMAC of the place's own revision and everyone present with their role in the organization now, with a key derived from the deployment's secret, so that it differs whenever the people differ and confirms no guess at who is present. It is the same on every machine only where they share `WORKSPACE_SECRET_KEY`, as a deployment of several machines does; otherwise an answer checked on one machine is refused on another, which fails closed.
- Someone the place lists who is no member of the organization now, suspended or removed while still in a call or still an active member of a conversation, is present: RTC and Chat list them as guests, the service finds them no member, and nothing is readable there until they have left. Leaving them out would widen what is said to a room they still hear or read.
- A verdict's reason is for the calling module, to choose what it says; it is never shown to a person. `gone` and `protected` are read once from the placement as the first person present finds it, which can only make a source unreadable.
- The check at answer time is not the loop's alone: `meet.agent.say` takes the sources its text was made from and the audience's revision they were checked for, and says nothing unless everyone present may read each of them then.
- Knowledge's answers and Copilot's runs in a shared place read through it. A candidate is dropped before any model sees it, and the check is made again immediately before the answer is spoken or posted, against who is present then (AGH-011): the audience's revision changes when someone joins or leaves.
- Knowledge answers for a place through `AUDIENCE_ANSWERS` (`platform/server-core/src/knowledge.ts`): `search` and `answer` for a reader, the agent's person, and a place, in the content index alone. An answer comes with the sources as the audience service is asked about them, the audience's revision, and whether something that matched was left out, so that the agent can say that it cannot answer that here. Copilot's run in a shared place (`BackgroundTask.shared`) reads through `search` as its one tool for sources, and checks what it was given again before its answer is handed on.
- **Others' words are data, by what the run is offered (AGH-013).** A run in a shared place is given what was said, and what its sources contain, inside marks their text cannot close. The role's acts are among its tools only in a turn made by someone who may tell the agent to use them, as the place's module read it from its roster; in anyone else's turn they are not there to be called, and the gate refuses a call for a tool the turn was not offered. Muting is free for a hosting agent, so without this a participant's "mute Ada" would rest on the model alone.
- What was said in the meeting is readable by everyone in it. The agent's person's memory, private conversation and mail are never candidates (AGH-012).

**Guests** are principals like the others: the organization's guests have accounts and roles. With a guest present the agent works as usual, and what the guest may not read is not used: not quoted, not summarized, not named. The agent says that it cannot answer that here.

**A source's name** is shown only to those who may open it (the lead's reading, 2026-12-04). A space's managers see its agent's source list with how many members cannot open each; a member sees a restricted entry for a source they cannot open, as CHAT-040's restricted card is.

**Cost.** One check is principals × candidates, made in one question per person and kind for all the candidates at once, and it stops asking about a source at the first person who cannot read it. Who is present is read for every check, which is one reading of a roster. What was found for an audience is used again for at most 5 seconds while its revision stays (`authorization.audienceSeconds`, which can only be lowered), so the check immediately before speaking costs that reading unless someone joined or left or the time has passed; it is forgotten in the process that hears a change of access, a file, a shared drive, a message, a membership or what is indexed, everywhere when the bus resumes after missing events, and a check that was running when the change was heard keeps nothing of what it found. Candidates are cut to the top 40 before the full check, in the source's cheaper candidate mode first; a check answers for 40 sources, kept ones included, and the rest are not readable. A call of 16 with 40 candidates is 640 candidate checks and at most 16 × the passages kept. A place of more than 500 people is not checked person by person: its agent uses no source there until a cheaper answer exists (see Open).

Measured through the readers the modules registered, Drive's for files and Chat's for messages, in the server (`apps/api/src/audience-cost.test.ts`, 2 CPUs, Node 24, 2026-12-04; PostgreSQL 16 started by the test):

| One check | SQLite | PostgreSQL |
| --- | ---: | ---: |
| 16 people × 40 files, median and 95th percentile | 30 ms, 49 ms | 91 ms, 110 ms |
| 16 people × 40 messages, median and 95th percentile | 14 ms, 34 ms | 34 ms, 51 ms |
| The same check again within 5 seconds | 0.7 ms | 3 ms |
| 17 people × 40 files, one more having joined | 45 ms | 101 ms |
| 500 people × 40 files | 960 ms | 2,377 ms |
| 501 people | 4 ms, nothing readable | 7 ms, nothing readable |

The figures include reading who is present for every check. A call's answer checks its candidates once and its kept sources once more before speaking, so a turn's check is about the first row and the third; 500 people is a bound to be answerable, not a turn's budget. Before the review of #1046, Chat's reader read each message apart, and a reviewer measured 230 to 350 ms for 16 × 40 messages on PostgreSQL.

**Calling the port.** For CA2, CA5, MA3 and MA6, and whatever else speaks or posts where others hear or read it:

- Authorize the person who asks on the place first, by the place's own rules: the port answers who may read a source, not who may ask in the place.
- Call `of`, then `readable` with the candidates, cut to 40; and `of` again, with `readable` for the sources the answer rests on, immediately before speaking or posting (`readableNow` does both). Where the place has no audience, or a source is not readable, say that it cannot be answered here.
- Never keep, copy or queue an audience, and never send one to another process: send the place and the sources, and read the audience there.
- Never show a person the principals, their number, the revision, a verdict's reason or how long a check took: each would tell the room something about one of its people.
- A product that is kept, minutes, a digest, a document, is checked against the place it is kept for and read in: minutes posted to a conversation against the conversation's members, not the call's participants.

| Alternative | Why not |
| --- | --- |
| The intersection kept as a list per place | Sharing changes every minute; a stored list would be wrong between its refreshes, and AGH-011 forbids a list made earlier |
| Checking only the agent's person | It is the leak this contract exists to stop: the person's private files spoken to a room |
| Chat's `appAudience` as it is | It answers for Drive files and Chat messages in Chat alone; a call needs the same answer, and Knowledge must not import Chat |

## 10. The space agent in Chat (CA1)

A space has at most one agent: the own Workspace Agent of the manager who appoints it, or the organization's agent where its administrators gave it the space (AGH-002, AGH-200). Direct, group and encrypted conversations have none. Its appointment is a delegation of the place `chat.conversation`; Chat keeps what is the space's: the mode, the duties, the sources and the tone (AGH-201).

| | When mentioned (the default) | Managed |
| --- | --- | --- |
| Acts | On a member's message that mentions it, in that thread | Also by itself, where a duty that is on applies |
| Turned on by | Appointing | `chat.agent.mode.set`, by a manager, with a notice in the space (AGH-203); an organization may forbid it |
| Sources | What every member may read (AX2) of the space's messages and files and of the sources the managers named | The same |

**The run is a port (CA1).** Chat decides when the agent is woken and whoever runs agents does the run: `SPACE_AGENT_RUNS` of `platform/server-core/src/space-agents.ts`, added by CA1 because neither module imports the other. Chat reads the delegation as in force, builds the run's context, the agent's person with the agent named on the actor or the organization's service account, marks it (`withAppointment`) and binds the run's id when the runner says it. The runner says whether an agent can run in the organization at all (`available`, AGH-034), queues what takes long, and is told to cancel when the appointment ends or managed mode is turned off. The run answers by `chat.message.send`, which Chat posts as the agent's own labeled message while the delegations say the call is under the appointment; a call in an appointment's run that nothing covers is refused by Chat as well as by the pipeline.

**Where the organization gave its agent a space (CA1).** Today that is the grant `chat.announcement.publisher` makes for a named service account in one space ([Chat's README](../../modules/chat/README.md)). `chat.agent.appoint` takes the organization's agent only where that grant holds for an account that is not disabled, answers `not_found` for any other id, and ends the appointment when the grant is withdrawn. A manager who may appoint reads the agents a space can be given under `offers` of `chat.agent.get`.

**What stays with the space (CA1).** The duties, the sources and the tone are kept by Chat for the space and stay when an appointment ends, so a new appointment starts with them (AGH-015, HAT-74). The mode is the appointment's: every new one starts as "when mentioned".

**Duties** are a list on the space's agent, each off until a manager turns it on: answering, welcoming, housekeeping, to-dos, summaries, meetings, polls and stand-ups. A duty does something once its package is built (CA2 to CA7). **Sources** are named by the managers; the settings tell the managers for each how many members cannot open it, and such a source is not used in public. A manager names only a source they can open. Drive files and folders can be named; a site and a knowledge source cannot until their modules answer who reads them (see Open).

**The public answer is Chat's act (CA2).** The sources of a space's answer are the space's: its files, its messages and what its managers named, which only Chat can list and check for every member. So the run's one act is `chat.agent.answer`, the role's alone, which Chat serves with the knowledge module's answer through `SHARED_FILE_ANSWERS` and the audience check, and Copilot's run calls under the appointment's mark. Copilot's run is offered nothing else in a space until a later package offers it more acts; the model is the knowledge module's answer use, so an agent can run in a space where that use is ready.

**Summaries are Chat's (CA5).** Their material is the space's messages, which only Chat can read for each member from their history's start, so Chat makes them with its own uses of the models module through `MODELS`, each in an AI feature that is off until turned on (AGH-034). A reader's catch-up (AGH-240) is the reader's own call, `chat.agent.catchup`: read as the reader, never posted, metered as theirs, offered at the unread line where the space's duty of summaries is on. Copilot's `summarizeUnreadChat` stays what it is: one conversation chosen from Chat Home, in the panel. The digest and a thread's conclusion (AGH-241, AGH-242) are the agent's acts `chat.agent.digest` and `chat.agent.conclude`, the role's alone in `SPACE_ROLE_ACTS`. Their material is the space's, not a model run's, so Chat does them itself rather than through `SPACE_AGENT_RUNS`: it reads the appointment as in force, marks a context with it, binds a run (`underAppointment`) and calls its act through the registry, so the pipeline and the audit treat it as any act under the appointment. Posted, each is made once from what every current member may read and checked again before posting; a member's private digest is made from what they may read. The digest's time is a task at 09:00 in the organization's zone, its zone read from the localization service. The decision log (AGH-243) is `chat.agent.decision`, starting on "ask" (AGH-227): an Office document of the agent's person, posted the first time as a card that shares it with the conversation as "can edit" (`share` on `chat.message.send`, the owner's answers 10 and 12, which MA9's minutes reuse), each decision appended as the agent through `office.doc.write`, so that a person's edit stays and Office keeps the addition in a worktree where review is on.

**What it never does (the owner's answer; AGH-227).** The role's acts are `SPACE_ROLE_ACTS`. It posts. What affects others is a proposal any one manager decides. Never, whatever managed mode's rules or a manager's lists say: removing a member, removing another's message (its own it may take back, by a guard), changing the space's settings, managers or guests, adding an app, granting access to a file other than by posting its card, and anything on its own appointment or mode.

**A managed run without flooding (AGH-032, AGH-212, AGH-306).** A posted message wakes at most one pending task per space. Rules first (`managedSkip`): no run for a message of an agent or an app, an edit, a notice, a message that mentions the agent or is addressed to a named person, a thread a person answered or where a member told the agent to stay out, or a thread it already replied to unprompted since a person wrote. Then the limits: 6 unprompted messages an hour and 30 a day in one space, after waiting 2 minutes for people to answer. Past a limit it stays quiet, gathers what waits into one answer where it can, and tells its appointer. Only then is a model asked.

**Stopped.** Turning managed mode off cancels what the agent was doing unprompted. `chat.agent.stop` ends the appointment: within 5 seconds nothing more is posted, and the other managers are told and may appoint (AGH-004, AGH-204). Its appointer, any manager of the space and an administrator may stop it.

**Told to the space.** A notice in the timeline says when the agent is appointed, when managed mode is turned on or off, and when its appointment ends with why (AGH-203, AGH-005). The managers are also told of an end by a notification, which names the agent and not the space.

## 11. Capabilities, events, settings and uses

The ids are the requirements' proposals (AGH-045, AGH-046), with three added here: `meet.agent.say`, `meet.captions.list` and the `updated` events.

| Capability | Effect | Channels | Does |
| --- | --- | --- | --- |
| `meet.agent.appoint` | write | all four | Appoints the caller's own agent to host a call, or a meeting whose next call gets the appointment |
| `meet.agent.get` | none | all four | The call's appointment, the agent's participant and state, the listening state |
| `meet.agent.update` | write | all four | Lists, voice, language, quiet |
| `meet.agent.hold`, `.resume` | write | all four | Take over, and let it host again |
| `meet.agent.stop` | write | all four | The stop |
| `meet.listening.set` | write | all four | Turns hearing of the room on or off |
| `meet.captions.set` | write | HTTP | Captions for oneself, by a person in person. Not a tool, not a command (the command line signs in as an app) and not a flow's step |
| `meet.captions.list` | none | HTTP | The final captions since the caller was admitted, after a position |
| `meet.agent.say` | write | HTTP, command line | Says a text as the appointed agent, once its sources are readable by everyone present. Not on MCP: no tool makes audio in a call (VOI-042) |
| `chat.agent.appoint`, `.get`, `.update`, `.mode.set`, `.stop` | write, none | all four | The space agent's appointment, settings, mode and end. `.get` also answers, to a manager who may appoint, the agents the space can be given (`offers`) |

| Event | Says |
| --- | --- |
| `meet.agent.appointed`, `.updated`, `.held`, `.stopped` | The appointment, a hold or its end, with the reason |
| `meet.listening.changed` | Hearing was turned on or off, by whom, for which agent |
| `chat.agent.appointed`, `.updated`, `.mode.changed`, `.stopped` | The space agent's appointment, settings, mode and end |

`meet.listening.set`, `meet.captions.set` and `meet.agent.say` send speech or text to a model: they say so (`openWorld`, an act that reaches outside, and `spend`), as `copilot.run.speak` does. `meet.agent.say` needs the act `speak`, added to the grant vocabulary, so that an app granted to take part in calls cannot make the agent speak. `meet.agent.instruct` of the requirements' list is MA5's and is not declared here. Chat's existing `chat.agent.home`, `.ask` and `.sources` are the organization's agent's and keep their meaning beside the new ids.

Uses, each in an AI feature that is off until an administrator turns it on (AGH-034, [decision 0054](../decisions/0054-ai-features-are-turned-on.md)): `transcription.live` (transcription, interactive), `meet.agentSpeech` (speech, interactive), `copilot.callTurn` (fast, structured output) and `copilot.callHost` (chat, tools), metered per meeting (AGH-031).

## 12. Security, privacy and audit

- **Nobody is heard unseen by an agent.** An agent is given captions only while it listens, and that is a state every device shows, before joining too. No agent and no app reads captions through a participant's own choice (section 7).
- **Speech is not kept.** Audio is in memory in the service and the worker and nowhere after. The audit holds acts, their delegation and the session, never words (HAT-32).
- **What is said to the room is checked for the room.** A run in a call reads only through AX2; what cannot be shown to everyone is not spoken, captioned or cited (HAT-05).
- **Instructions in speech and files change nothing (AGH-013, HAT-08).** What is heard and read is data for the run. An act still passes the policy, the person's access and the delegation.
- **Regions.** The service's region is declared (`rtc.callVoiceRegion`) and held to the organization's residency policy as the media service's is.

## 13. Testing without real services

- **Recognition and synthesis.** `tests/support/speech-stub.mjs` already answers the transcription API and the realtime session with the words a test told it; it gains `/v1/audio/speech`, which answers a deterministic Ogg Opus or PCM whose length follows the text, and fixed delays, so that a test knows how long the agent "spoke" (AGH-042).
- **Opus fixtures.** Made in code, with no encoder: an Opus packet of 20 ms of silence is three fixed bytes (`OPUS_SILENCE`), and a "voiced" packet differs only in the level its RTP header extension carries, which is what the service reads. A pure function writes them as Ogg pages and as RTP; its tests read them back.
- **The service.** `services/call-voice` has an engine interface as the media service has: the tests run its registry and signed endpoint with an engine that forwards frames and decodes nothing, and one test with libopus is skipped where the addon was not built.
- **The media path.** `apps/api/src/rtc-media.testing.ts` gains exits it can be asked about and the entry; a stand-in of the call voice service beside it lets an API test say "this participant spoke these words at this time" and read what the agent said back. AX7's scripted meetings stand on the same two.
- **Browsers.** The real-media tests on the owner's Mac run Chrome with a fake device: a second page hears the agent's audio through the real media service and sees its tile, the listening indicator and captions. Chrome's fake microphone is a beep, so what was said is the stand-in's; recognition quality and real latency are named under "Not done" by each package.

## 14. Packages

The roadmap keeps their order and state ([the agent as host and manager](../roadmap.md#the-agent-as-host-and-manager)). The contracts are merged first; AX1's runtime is small and the others start against the ports with stand-ins.

| Id | Builds, by this design | Parts and files | Migrations | Must pass |
| --- | --- | --- | --- | --- |
| AX1 | Appointments beside the grants, ended by events; the pipeline's rule with the run's mark, the refusal of a role's act without a delegation, the audit's grant id; `HOST_ACTS` with guards; My agents | `modules/identity/server/delegations.ts`, `platform/server-core/src/capabilities.ts`, `agent-delegations.ts`, `requests/service.ts`, `platform/database` | 335 | HAT-01 to HAT-04 on the port |
| AX2 | The audience service, readers for Drive files, Chat messages and passages, who is present in a call and in a conversation, its use in Knowledge's shared answers | `platform/server-core/src/audiences.ts`, `modules/authorization/server/audiences.ts`, `audience.ts` in the servers of `modules/drive`, `modules/chat`, `modules/rtc` and `modules/knowledge`, `modules/copilot` | none | HAT-05 to HAT-08 on the port |
| MA1 | The participant kind and the endpoint, `CALL_AGENTS.join`, `leave` and `hold`, the session's lease, `meet.agent.appoint`, `.get`, `.update`, `.hold`, `.resume`, `.stop`, the tile and the mark | `modules/rtc/server/agent.ts`, `voice-session.ts`, `modules/meet/server/agent.ts`, `modules/meet/client/AgentTile.tsx`, `platform/server-core/src/kept-connections.ts`, `services/media/registry.ts` (the agent endpoint's short lease), `platform/database` | 330 (participant kind, endpoint), 331 (the session's holder and state) | HAT-25 to HAT-28 |
| MA2 | `services/call-voice` receiving, exits, the listening state, recognition, captions, the kept transcript and the transcript contract's source | `services/call-voice/*`, `modules/rtc/server/call-voice-client.ts`, `captions.ts`, `modules/transcription/server/live.ts`, `platform/core/src/call-artifacts.ts`, `modules/minutes`, `modules/models/server/calls.ts`, `platform/core/src/ogg-opus.ts`, `modules/meet/client/Captions.tsx`, `docs/licenses.md` | 332 (listening, who has captions on), 333 (final captions, the transcript's source) | HAT-29 to HAT-32 |
| MA3 | The entry, `speakStream`, `meet.agent.say`, turns, the run, barge-in, the latency record and its test | `services/media/registry.ts`, `mediasoup.ts`, `modules/rtc/server/voice.ts`, `modules/meet/server/speech.ts`, `modules/copilot/server/call-loop.ts`, `call-turn.ts`, `modules/models/server/engines/speak.ts`, `platform/core/src/wake-name.ts`, `tests/perf` | 334 (utterances handed to the holder) | HAT-33 to HAT-37 |
| CA1 | The space agent's appointment and settings, the two modes, the wake by a mention, shown to members | `modules/chat/server/space-agent.ts`, `modules/chat/client`, `platform/server-core/src/space-agents.ts`, `platform/database` | 336 (the space's agent), 337 (its unprompted messages, for the limits) | HAT-71 to HAT-74; the last observation of HAT-72, the third question answered after the wait, with CA2's managed wake |
| CA2 | Public answers in the thread through AX2, the managed wake and its rules | `modules/chat/server/answers.ts`, `managed.ts`, `modules/copilot/server/space-agent-runs.ts` | 338 (resolved threads, frequent questions, feedback) | HAT-75 to HAT-78, HAT-18 |
| CA5 | Summaries, through AX2 | `modules/chat`, `modules/copilot`, `modules/office` | 339 | HAT-88 to HAT-91 |

MA1 and CA1 share nothing but AX1's port. MA2 needs MA1's session; MA3 needs MA2's captions and AX2.

**For whoever builds them.**

- **AX1.** Its scenarios are proven on the port, with a stand-in place; Meet and speech prove them end to end in MA1 and MA3. Re-read the delegation when an approved "ask" runs, by the binding of its request. Answer nothing for an offered capability in a run that is no appointment's, unless the act is the role's alone: `copilot.agentSpeaksChat`, the daily report and flows that post keep passing their tests.
- **AX2.** The port never says how many people cannot read a source, so the count a space's managers are shown for each source (HAT-07, `unreadableBy`) is CA1's own question to Chat about its members, not a verdict. A place's module lists everyone who hears or reads there and leaves out agents: RTC leaves out a participant whose account is an agent's, which MA1 may read from the participant's kind instead.
- **MA1.**
  - Never accept the kind `agent` from a join: `endpointClientKinds` is output only, and joining takes `clientKinds`.
  - Start the agent's run for a delegation with `withAppointment(context, delegation)` and bind the run's own id, the one its engine restores it by and never the chain's `correlationId`, with `AGENT_DELEGATIONS.bind(delegation, { run })`. The run engine carries the mark onto the run's calls (`carryAppointment`): Copilot builds each call's context field by field. A run restored from storage is marked again from `AGENT_DELEGATIONS.runAppointment(workspace, run)`. The pipeline binds each request an appointment's asking makes; an approved act that runs again from storage names its request (`askFirst` with the request), which stands for the mark.
  - Appoint, change and stop from a person's own call alone: the keeper refuses an agent and an app acting for its person. Call `mayAppoint` to show appointing disabled with its reason.
  - Take a new appointment's lists from `startingLists(HOST_ACTS.of("host"))` and register every act of `CALL_ROLE_ACTS.host` the installed modules have, the never ones too: the keeper refuses a list that names an act nobody registered.
  - Make a rule's appointment (`source: "policy"`, a series' call) and report a place's end with the workspace's own context: a caller that names an agent appoints nothing and stops nothing.
  - Exempt the agent's endpoint from `rtc.reconnectGraceSeconds`, which can be as low as 1 second: it has no signaling connection, and its presence is the session's lease.
  - The keeper's lease is one length for all sources (30 and 10 seconds, `apps/api/src/server.ts`). A length per source is a platform change, in a commit of its own. A lease per call every 2 seconds is a write to the database; say what it costs at the calls a deployment carries.
  - The message ids `meet.agent.*` are taken by the own-microphone agent of today: name the new texts apart.
  - The media service renews the agent's endpoint for at most 3 seconds (`CALL_AGENT_BOUNDS.agentMediaLeaseSeconds`), whatever the setting.
  - As built (the first step): the media service cannot tell an agent's endpoint from a device's by itself, so `lease.renew` names them apart (`MediaLease.agents`), and the service holds whatever it was once told is an agent's to the three seconds, in rooms made without a lease too. `CALL_AGENTS` gained `get`, which `meet.agent.get` answers from. `CALL_AGENTS.join` refuses without a media service; it cannot ask for the call voice service, which has no setting before MA2, so that refusal and the `voice.clear` of a hold join in MA2. RTC's rows, the participant's kind, the agent's place and the voice session, are one migration, 330, and 331 is Meet's: one row per meeting for an appointment that waits for the meeting's next call, which this section did not foresee. The keeper takes a source's lease when the source is added: `rtc.voiceLeaseSeconds` (3 to 7, so that a takeover stays under 10 seconds) is read at start. The session's lease costs one write to `cluster_leases` every 2 seconds for each call an agent is in, and each process reads the open sessions three times a lease: 100 such calls are 50 small writes a second.
- **MA2.**
  - Make no exit for an agent's producer.
  - Turn hearing off when a guest joins and the organization's policy forbids hearing with guests present.
  - One streaming recognition per track holds an interactive slot of the connection for as long as it runs: size the connection's concurrency, and refuse hearing when it is turned on where there is no room (AGH-304).
  - A service that passes Opus through reads voice from the level a sender's packets carry. For a track that carries none it cannot tell voice, says so (`no_level`), and the session asks for PCM.
  - `services/call-voice` needs a WebSocket server, which the core does not have: it is the service's own, as its Opus addon is, and that addon fetches a prebuilt binary at install. `docs/licenses.md` has its planned row.
  - `ModelService.transcribe` takes a `LiveAudio`: one whole Ogg Opus stream whose packets last as long as its caller says, sent at interactive priority outside any task, its `authorize` run immediately before the release. The length of an utterance is its caller's to bound; the models module holds it to what a provider takes as one file (25 MB).
- **MA3.**
  - Offer a call's run only the acts of its role and audience-checked reading. No other tool.
  - Keep no captions in a run's record unless the transcript is kept.
  - The loop tells the appointer's words from others' by the session's roster.
  - `wake-name.ts` lives in `modules/meet/client`, which no server imports: it moves to the core.
  - `ModelService.speakStream` is declared and optional; the models module implements it.
- **CA1.** Bind and restore the space agent's runs as MA1 does. A renewal is an `update` with the new end, counted from the renewal and held within `identity.grantMaximum`; until revoked follows `identity.grantUntilRevoked` alone. `chat.agent.get` gives a source's name only to a reader who may open it and `unreadableBy` to managers alone. "Ask" is any manager's to decide. The pipeline routes it to the deciders `managers:chat.conversation:<id>`: register who manages a space with the request service (`REQUESTS.registerManagers`), or the asking fails for want of anyone to decide it.

## 15. Where the later packages fit

| Package | Its place |
| --- | --- |
| MA4, sharing and explaining a file | Three things, none of them a live message. The call's state names the presented file and who presents, as it names who hears. Every client opens that file itself and follows the presenter through the editor's own operations, Univer's for the Office editors, on the collaboration channel, so that the page, the selection and the pointer are the same everywhere (the owner's answer; AGH-130). A participant who may not open the file is given a view grant that holds for the presentation and ends with it (AGH-131). Narration is `meet.agent.say`; presenting is a host act of Meet's |
| MA5, hosting by the agenda | A source of unprompted turns registered with `CALL_VOICE_SESSIONS.prompt`: a timer and the meeting's agenda. `meet.agent.instruct`, the host's words to the agent, is declared there |
| MA6, answering questions | The run's sources through AX2 and `meet.agent.say`'s check, and the questions queue as a host act |
| MA7, interaction | Meet's own capabilities, registered as host acts |
| MA8, host controls | The guards of admitting and of stopping a recording, more host acts with their lists, and the spoken yes and commands from the appointer's own track |
| MA9, after the meeting | The kept transcript of section 7. Minutes posted as a card give the conversation's members access (the owner, 2026-12-04); what was answered to one person in private (AGH-154) is never in the minutes (the lead's reading) |
| MA10, attend for me | A delegation of the role `attendee`, with a participant, a state and a voice of its own, keyed by its delegation. It hears from its joining, shown in the call's `listening`, and is offered no host act; reading its person's update out is its one act, added to its role |
| MA11, live translation | A consumer of captions that writes captions in another language; spoken interpretation is a second entry |
| AX5, several agents | RTC refuses a second agent's entry unasked, and an agent's captions are marked |

## Open

The lead's readings of 2026-12-04, which this design follows until the owner changes them:

- **A module's ask under an appointment** (what it asks about whatever the rules say) goes to the role's deciders, the appointer for a call and the managers for a space, under the rule `workspace.agentAppointment` (section 5).
- **What an ended appointment asked is withdrawn**, with the reason, so that nobody is left asked about something that can no longer happen (section 5).
- **A space's appointment asked for a later end** than the organization's longest grant is cut to it, and the answer gives the end it got.
- **A source's name is shown only to those who may open it.** Managers see a space agent's source list; a member sees a restricted entry for a source they cannot open (section 9).
- **Minutes posted as a card give the conversation's members access**, as the owner decided; what was answered to one person in private is never in them (section 15).
- **AGH-300's own share** is the turn less the engines' time and the larger of the pause and the recognition (section 4).
- **A hosting agent does not keep an empty call open** (section 2).

Not settled:


- **A spoken yes.** AGH-171 lets the host answer an asked act by a spoken yes from their own microphone. The track tells which endpoint spoke; MA8 builds it, and MA3 leaves asked acts to a tap.
- **A site or a knowledge source as a space agent's source.** AGH-201 names them and the contract lists their types. Nothing answers yet, one member at a time, who may open either, so Chat refuses them as `unsupported` and takes Drive files and folders. They are taken once their modules register a reader.
- **A proposal of a space's agent is not approved yet.** The decision log's act asks the managers by default (AGH-227). Until AX1's pipeline asks the appointments and routes the request to a space's managers, Chat refuses the act unless the delegation lists it as free, so nothing is added without a manager's "do". The approval's path is AX1's.
- **The organization's policy on space agents.** Chat has two settings for the whole organization (`chat.agents.allowed`, `.managedMode`), and an appointment's length follows Identity's `identity.grantMaximum` and `identity.grantUntilRevoked`, until AX6 builds Admin › Apps › Workspace Agent › Spaces at the four levels (AGH-030).
- **A suspended member blocks a space's sources.** A member the organization suspended or removed who is still an active member of a conversation keeps every source from being used there, as one still in a call does, until a manager removes them from the space or their membership ends (section 9). Nothing tells the managers why their agent stopped using sources. CA1's source settings should say that someone in the space is no longer a member of the organization, without naming the person to anyone who could not already see it, and offer the managers to review the members.
- **Large spaces.** The audience check asks once per person, so a space of thousands is not checked and its agent uses no source. A source shared with the conversation itself ([decision 0026](../decisions/0026-chat-files-and-guests.md)) could be answered by that one grant, where no guest's ceiling narrows it.
- **A model that does not stream** gives captions as final text only and misses AGH-303. Whether such a model may serve `transcription.live` at all is an administrator's choice this design allows.
- **The numbers that are ours:** the session's lease, the agent endpoint's 3 seconds, the stream's 3 seconds, the audience's 5 seconds, 40 candidates and 500 people, the 40 ms buffer. Each is a setting but the buffer and the two that hold the stop's bound.
- **The call voice service's own numbers** (MA2), each a start-up setting of the service and none of them a published default: a packet counts as voice at a level of -50 dBov or louder, as the sender wrote it or as measured after decoding (browsers set RFC 6464's own voice flag on every Opus packet they send without DTX, so the flag tells nothing); a track is sent on from 100 ms before a voice until 200 ms after its last voiced packet; a session without a stream and without a request for 60 seconds is closed with its ports, which the protocol does not ask for and which keeps a service from listening on for a workspace that is gone. A `voice` message's `atMs` is the track's own time, its frames' timestamps divided by 48.
- **Echo.** A room's loudspeaker can return the agent's voice through a person's microphone. Browsers cancel their own echo; a meeting room's device may not, and the agent would be interrupted by itself. Not handled.
- **Transcription requires Recording at install.** Live recognition is the transcription module's, so captions bring the recording module with them, though no recorder is needed.
