# The agent as a call participant, and the space agent

How a person's Workspace Agent joins a call as a participant that hears the room and speaks (packages MA1, MA2 and MA3), the two contracts those packages share with Chat, delegation (AX1) and audience safety (AX2), and the space agent's contract in Chat (CA1). It is the detail of [architecture section 27](../architecture.md#27-models) for live speech and builds on [calls](../../modules/rtc/DESIGN.md), [Copilot](copilot.md), [voice input](voice-input.md) and [models](models.md). The requirements are being written as `requirements-agent-host.md`; until they are merged this design names the packages, and each section gains its requirement ids then. Nothing of it is built: the contracts are in `platform/core/src` and `platform/server-core/src` as types, schemas and declarations, and no module registers them yet.

## Settled

The owner's answers of 2026-12-04:

- **Whose agent.** The agent that hosts is the host's own Workspace Agent.
- **Listening.** The host turns on listening to the whole room, and everyone sees that the agent listens.
- **Once appointed, the agent is the host.** It may speak unprompted, mute, admit, share and post in-call messages without asking.
- **Chat.** The space agent answers by itself only where managed mode is on for the space; otherwise only when it is mentioned.
- **Guests and shared places.** The agent works as usual with outside guests present. In a shared place it uses only what everyone present may read.

## 1. The parts

```
 people's devices ── WebRTC ──▶ services/media (mediasoup)
                                  │  exit: one microphone as RTP, untranscoded        ▲ entry: the agent's voice as RTP
                                  ▼                                                    │
                                services/agent-voice ── jitter, voice activity, Opus as it is or as PCM, pacing
                                  ▲  signed RPC and one stream, opened by the workspace
                                  │
 worker ── the call's agent session, held by one process under a fenced lease (modules/rtc)
   │  the live loop (modules/copilot): hear ▶ captions ▶ whose turn ▶ run ▶ speak
   │  ModelService.transcribe / streamTranscribe / generate / speak ── the models module, by use
   ▼
 api ── capabilities (appoint, stop, listen, say), the pipeline's delegation check, signaling's live messages
```

| Part | Owns | Where |
| --- | --- | --- |
| The contracts | The participant kind `agent`, the appointment, listening, captions, speech state, the service's protocol, the entry | `platform/core/src/call-agent.ts`, `agent-delegation.ts`, `audience.ts`, `agent-voice-service.ts`, `space-agent.ts` |
| The ports | Delegations and host acts, audiences, a call's audio for the loop | `platform/server-core/src/agent-delegations.ts`, `audiences.ts`, `call-agents.ts` |
| The agent in the call | Its participant and endpoint, the appointment's rows, exits and the entry, the service's client, the lease, listening, captions as they travel and while the call runs | `modules/rtc/server` |
| The live loop | Recognition, whose turn it is, the run, synthesis, barge-in, what the agent may read | `modules/copilot/server` |
| The call voice service | RTP in and out, voice activity, Opus to PCM and back where a model needs it | `services/agent-voice` |
| The room | The agent's tile and mark, the listening indicator, captions, the host's controls | `modules/meet/client` |
| The space agent | Its appointment in a space, its modes, managed runs and their limits | `modules/chat` |

RTC moves audio and calls no model. Copilot calls models and touches no media. Meet draws. None imports another: each names the ports.

## 2. The agent in the call

**A participant of its own.** The agent is a participant whose `user` is its agent account ([decision 0032](../decisions/0032-workspace-agent.md)), with `kind: "agent"` and `agent: { of, hosting }` naming its person. It has one endpoint of the client kind `agent`, which no signaling connection backs: the endpoint is `connected` while a worker holds the call's agent session, `reconnecting` when that holder is lost, and leaves after `rtc.reconnectGraceSeconds` like any device. The roster shows "Mochi · Ada's agent" with its face ([decision 0061](../decisions/0061-the-agents-face-is-an-open-bot-avatar.md)) and the mark "AI"; the page never shows it as a person, and a client that does not know `kind` still shows the label, which says whose agent it is.

**Its authority is its person's.** The agent's acts are capability calls with its person as the actor and the agent on it (`Actor.agent`), as every run of the agent is. `RTC_PERMISSIONS` therefore answers by the person's role in the call, the audit names both, and taking the appointment away takes the authority away without touching a role. The agent's own participant has the role `participant`; its endpoint publishes by its appointer's right to publish, asked again at every renewal of the media lease.

**It stays when the host's tab closes.** Nothing of the agent lives in a page. Its appointment holds while the call runs and its appointer is still an active member whom the call's origin makes a host; the appointer need not be in the call. An agent's endpoint does not keep a call open: a call with no person's endpoint is empty and ends after its grace, and the agent is not counted in `rtc.meetingParticipants`. Its exits and its producer are counted in the media node's consumers.

**Where it runs: a new optional service, `services/agent-voice`.** It is reached by URL (`rtc.agentVoiceUrl`) with a signed RPC of its own prefix, as the recorder is ([decision 0016](../decisions/0016-heavy-work-optional-and-queued.md)); only the workspace calls it; it holds no model key and calls no model.

| Alternative | Why not |
| --- | --- |
| A headless browser that joins as a page | A browser per call is the heaviest way to move one audio stream, needs a display stack, and puts the workspace's session in a browser the server drives |
| Extend `services/recorder` | It writes files in ten-minute segments with FFmpeg and finalizes them; a live path with a 40 ms buffer shares neither its timing nor its failure handling |
| Extend `services/media` with mediasoup's DirectTransport | No extra hop, but every packet would cross from the C++ worker into the control process, codecs would enter the service that promises to transcode nothing, and any other media service speaking the RPC would have to carry speech features |
| The loop in the API process, reading RTP itself | The main install would open UDP ports and decode audio, which decision 0016 keeps out of it |

**How audio reaches it.** Each microphone is an exit, as R5 built for the recorder: a PlainTransport without comedia and a paused consumer, sending what the producer sends to the address the service answered, checked against the allowlist on both sides (`rtc.agentVoiceAddresses`, the media node's `WORKSPACE_RTC_EXIT_ADDRESSES`), with SRTP off the media node's host. Exits belong to the agent session's id and are leased as a device is, so MA2 needs no change of the media service.

**How its voice gets in: an entry.** The media RPC gains `entry.create` and `entry.close` (MA3): a PlainTransport without comedia connected to the one address the service sends from, and a producer on it with the source `microphone`. The media node accepts packets from that address alone, which must be in its `WORKSPACE_RTC_ENTRY_ADDRESSES`; across hosts the entry carries SRTP. The entry belongs to the agent's endpoint, so the lease, the epoch and the cascade of closing hold for it unchanged. The types are in `agent-voice-service.ts`; they join `MediaRpc` in the change that adds the handlers, since both the service and the stand-in list every method.

**Licenses and releases.** `services/agent-voice` depends on `@open-workspace/core` and on `@discordjs/opus` 0.11.0 (MIT; it ships libopus, BSD-3-Clause; a release on the public registry), which is used only where Opus must become PCM or PCM Opus. Both licenses pass [decision 0019](../decisions/0019-licenses.md). The main install gains no dependency: Ogg pages are written and read by a few dozen lines of the workspace's own, which decode nothing.

## 3. Codecs

A call carries Opus over RTP at a 48 kHz clock and nothing in a call transcodes (`CALL_CODECS`). The main install decodes no audio.

| Direction | What the models module's engines take or give today | What is added |
| --- | --- | --- |
| Hearing, whole utterance | `transcribe` with bytes takes 16-bit PCM or a PCM WAV, which it sends as WAV at 16 kHz; a recorder's verified Ogg Opus or FLAC only inside a task | A live utterance as Ogg Opus with its measured duration and an `authorize` (MA2), at interactive priority: the same file engine, no decoding |
| Hearing, streaming | `streamTranscribe` takes 16-bit PCM at 16 kHz and resamples to 24 kHz for OpenAI's realtime sessions; an engine that only answers at the end buffers and sends one WAV | Nothing in the engines: where the model streams, the service is asked for PCM |
| Speaking | `speak` asks OpenAI's `/audio/speech` for `mp3`, or `wav` from Gemini's speech models, and answers one file in memory | `speakStream` (MA3): the same request with `opus` where the engine has it and `pcm` otherwise, answered as the bytes arrive |

**Pass-through first.** Where the organization's recognition model takes a file, the service forwards Opus packets as they are, and the worker wraps each utterance in Ogg and calls `transcribe`: OpenAI's transcription API, the compatible servers and `services/speech` accept Ogg. Where its speech model gives Ogg Opus, the worker reads the packets out of the pages and the service packetizes them, each at the duration its first byte says. Any Opus packet plays in any receiver: the RTP clock is 48 kHz whatever the stream's own bandwidth.

**PCM where a model needs it, in the service.** A streaming recognition model takes PCM: the session asks the service for `pcm16`, and libopus decodes straight to 16 kHz mono there. A speech model that gives only PCM or WAV is sent as PCM, and libopus encodes it there at the rate it came in. MP3 is never asked for in a call, so nothing decodes it.

The pinned SDK passes `opus` and `pcm` through as `response_format` (`@ai-sdk/openai` 4.0.122); it answers one whole file, so `speakStream` is an adapter of the module's own on `fetch`, as the design of models allows.

## 4. The live loop

| Stage | Does | Runs in |
| --- | --- | --- |
| Receive | Reorders packets in a 40 ms buffer per microphone, reads each packet's level (RFC 6464) or measures it after decoding where the sender gives none, marks voice starting and ending | `services/agent-voice` |
| Recognize | One recognition per speaker: a stream of PCM where the model streams, an Ogg file per utterance otherwise. Every text is a caption with its participant | The worker, through `ModelService` |
| Whose turn | Three questions per utterance: who spoke (the microphone's participant, never a guess from the voice), has the person finished (silence after voice, and a final text), is it for the agent | The worker |
| Run | A run of the appointer's agent with the meeting as its context: the call, who is present, the last captions, the host acts as tools | The worker, `modules/copilot` |
| Speak | The run's text, sentence by sentence, through `speakStream`, as `rtc.agent.say` | The worker, through `ModelService` |
| Play | Encodes where needed, paces packets by their duration, tells how much was played | `services/agent-voice`, then the media service |

**Is it for the agent.** Rules come before a model, as in [decision 0033](../decisions/0033-flows-and-the-agent.md): an utterance that starts with the agent's name, as `wake-name.ts` reads it today, or that follows the agent's own question within `copilot.callFollowSeconds`, is for it; an utterance while two people talk to each other is not. Only what the rules leave open goes to the fast model (`copilot.callTurn`, structured output). As host the agent also speaks unprompted: on a timer or an event of the call that a later package gives it (MA5), never because a model was asked on every utterance.

**Barge-in.** While the agent speaks, a person's voice lasting `copilot.callBargeInMs` (300) makes the worker send `clear`: the service drops what is queued and answers how many milliseconds were played. The run is told what was said and that it was interrupted, and goes on or ends. The agent's own voice is never heard as a speaker's: it has no exit. A host's "stop speaking" (`rtc.agent.silence`) is the same `clear`.

**Several machines.** One worker holds a call's agent session, by a lease of the cluster's with a fencing token, taken through the keeper of [kept connections](../../platform/server-core/src/kept-connections.ts) with a lease of its own length (`rtc.agentLeaseSeconds`, 6, renewed every 2). The stream to the service is opened with the fence, and the service keeps the stream with the highest fence and closes the others, so a holder that was paused past its lease is cut off there. A holder that dies loses its lease; the next takes it, opens the stream anew, and reads the appointment, the listening state and the last captions from the database. What was being said or thought is lost, and the roster shows the agent reconnecting meanwhile. Captions reach signaling connections on other API machines over the bus, which may lose one; the finals are rows, read again on a gap.

**Latency.** Targets, ours until MA3 measures them on the reference deployment; each is a histogram on the metrics endpoint (`workspace_call_agent_stage_seconds{stage}`) and a field of the turn's record in the run's steps.

| Stage | Measured from, to | p50 | p95 |
| --- | --- | --- | --- |
| `receive` | The packet's capture time (RTCP sender report) to its leaving the service | 80 ms | 200 ms |
| `endpoint` | The last voiced packet to the turn being decided: the silence `copilot.callTurnSilenceMs` (500, the value of OpenAI's voice activity guide) and the rules | 550 ms | 900 ms |
| `recognize` | The last voiced packet to the final text; overlaps `endpoint` where the model streams | 300 ms | 1,200 ms |
| `think` | The turn decided to the run's first whole sentence | 700 ms | 1,800 ms |
| `synthesize` | The sentence sent to the first audio bytes back | 300 ms | 800 ms |
| `play` | The first bytes received to the first packet leaving the service | 30 ms | 80 ms |
| `turn` | The end of the person's speech to the agent's first packet leaving the service | 1.8 s | 3.5 s |
| `barge` | A person's voice starting to the agent's last packet leaving the service | 350 ms | 500 ms |

The stand-ins answer at fixed delays, so the unit and API tests assert the stages are recorded and add up, never their absolute values.

## 5. Delegation (AX1)

An **agent delegation** is what lets an agent act in one place for a time: who appointed it, the agent, the place (a call, a space), its role there, when it ends, and two lists of capability ids, those it may call **without asking** and those it **asks** about. It is kept by the server, by the module that owns the place, and is revocable at once.

- **Bound to one place.** A hosting appointment names one call. A new call of the same meeting needs a new one.
- **Limited in time.** It ends with the call, and at the latest after `rtc.agentHostingMinutes` (480; no published default, ours) from its start.
- **Narrowing only.** A rule of [decision 0042](../decisions/0042-agent-permissions.md) that forbids still forbids. A delegation turns "ask first" into allowed for the capabilities on its free list, called on its place, by its agent, while it is in force; nothing else. The pipeline asks the port `AGENT_DELEGATIONS` where it today asks whether a terminal is trusted, and the audit keeps the delegation's id on the call.
- **The agent's person is still checked.** Every act passes the person's own access, as now.

For hosting, the free list starts as the owner said: speaking and falling silent (`rtc.agent.say`, `rtc.agent.silence`), stopping a microphone, a camera or a screen (`rtc.participant.restrict`), admitting (`rtc.participant.admit`), lowering hands (`rtc.hand.lower`), in-call messages (`meet.message.post`), and sharing once MA4 builds it. The ask list is what cannot be put right by a person turning something on again: removing someone, ending the call for everyone, changing the call's rules, starting a recording. The appointer may move an act from free to ask, never the other way beyond the defaults the organization allows (`rtc.agentHostingActs`). An asked act is a confirmation of the request service, routed to the appointer and lapsing with the call.

| Alternative | Why not |
| --- | --- |
| An item in Identity's grant store | That store keys grants by an app's delegation; the inside agent has none, and a row that must die with its call would live in another module |
| A new role `agent-host` in the call | Roles answer what a participant may do in the media; the agent's acts are its person's, and a role would let it act after its person lost theirs |
| One switch "the agent may host" without lists | The owner named which acts need no asking; the rest must be able to ask |

## 6. Host acts

Meet's features expose what a hosting agent may do through one registry, `HOST_ACTS`: an entry names a capability, the input property that holds the call, whether it is free or asked by default, and a sentence for the model. RTC registers its own; Meet registers messages, and later polls, questions, reactions, breakouts (MA7), presenting (MA4) and the remaining host controls (MA8), each in its own module. The loop offers the run the registered acts of the call as its tools, through the capability registry, so the pipeline checks every call. No module imports another, and nothing is on the list by reflection.

## 7. Listening, captions and speech

**Listening is the room's state.** `rtc.listening.set` turns it on or off; only a host may, and only for an agent appointed in that call. The call's snapshot carries `listening: { agent, by, since }`, every device in the call is told by a live message at once, and the business event `rtc.call.listening` is published. A device that joins later sees it in its first snapshot. Turning it off closes the exits within the media lease.

**Captions are live messages, not events.** A caption carries what a person said, so it is not put on the outbox, never reaches a flow or an outside subscriber, and is not in the audit. It travels on the call's signaling connection as a message `live`, to admitted endpoints only: `{ id, participant, position, text, final, language, startAt, endAt }`, a later text of the same id replacing the earlier one until one is final. Final captions are also rows of `rtc_captions` while the call runs, for a device that joined late, for the loop's context after a failover, and for `rtc.caption.list`, by which a program in the call reads them. They are deleted when the call ends (`rtc.captionKeepMinutes`, 0).

**The agent's speech state** is a live message too: `idle`, `hearing`, `thinking`, `speaking`, with the utterance's id, which moves the face. Each utterance that ends is the event `rtc.agent.spoke` with its id, its length and whether it was interrupted, never its text.

## 8. The stop

`rtc.agent.stop` ends the appointment: any host or co-host of the call may, and so may the agent's person from My agents. Within one second the worker is told by a notice, cancels the run, clears the service's queue and closes the session. Whether or not that worker is alive, the next renewal of the media lease no longer names the agent's endpoint or its session, so its producer and its exits end within `rtc.mediaLeaseSeconds` (5): the bound holds with the worker dead and the notice lost. The pipeline refuses the agent's next act at once, since the delegation is read at each call. Removing the agent's participant (`rtc.participant.remove`) is a stop.

## 9. Audience safety (AX2)

One port, `AUDIENCES`, answers who is present in a shared place and whether each of them may read a source:

- A module that owns a place registers how to list its principals: RTC for a call (its admitted participants, people only, each with their role now), Chat for a conversation (its active members).
- `readable(place, resources)` answers, for each resource, whether every principal may read it, and the first reason when not. It asks the authorization service for the types it resolves and, for passages, the source's own `readableRevisions`, once per principal, so that each module's rules decide.
- Knowledge's answers and Copilot's runs in a shared place read through it: a candidate is dropped before any model sees it, and the check is made again before the answer is spoken or posted.

**Guests** are principals like the others: the organization's guests have accounts and roles, and what a guest may not read nobody in the room is told. The agent says that it left sources out, not which.

**Cost.** One check is principals × candidates. The audience is read once per run and kept for `rtc.audienceSeconds` (5; ours) keyed by the place's revision; candidates are cut to the top 40 before the full check, in the source's cheaper candidate mode first. A call of 16 with 40 candidates is 640 candidate checks and at most 16 × the passages kept. Someone admitted mid-answer changes the revision, and the final check sees them. A place of more than 500 people is not checked person by person: its agent uses no source there until a cheaper answer exists (see Open).

| Alternative | Why not |
| --- | --- |
| The intersection kept as a list per place | Sharing changes every minute; a stored list would be wrong between its refreshes |
| Checking only the agent's person | It is the leak this contract exists to stop: the person's private files spoken to a room |
| Chat's `appAudience` as it is | It answers for Drive files and Chat messages in Chat alone; a call needs the same answer, and Knowledge must not import Chat |

## 10. The space agent in Chat (CA1)

A space has at most one space agent: an organization's agent, a service account with an agent profile ([decision 0042](../decisions/0042-agent-permissions.md), item 6), appointed by a manager of the space among those the organization's administrators offer to spaces. Its appointment is a delegation of the place `chat.conversation`, kept by Chat.

| | Mentioned (the default) | Managed |
| --- | --- | --- |
| Answers | When a member mentions it, in that thread | Also by itself, where its duties apply |
| Turned on by | Appointing | A manager, per space; an organization may forbid it (`chat.managedAgents`) |
| Sources | What every member may read (AX2): files shared in the space and, where the space allows, its messages | The same |

**Duties** are a list on the appointment, each off until a manager turns it on: `answer` (questions nobody answered), and later ones a package adds by name. **Sources** are never widened by a mode.

**A managed run without flooding.** A posted message wakes at most one pending task per space. Rules first: no run for a message of an agent or an app, an edit, a notice, an encrypted space or a thread a person answered within `quietSeconds` (20). Then limits: one run at a time per space, at most `answersPerHour` (6) and the space's share of the organization's daily budget of model calls; beyond them the task ends with the reason and nothing is posted. Then the fast model decides whether a duty applies; only then the answer is made and posted in the thread, marked as the agent's. The numbers are ours and are settings (`chat.managedQuietSeconds`, `chat.managedAnswersPerHour`, `chat.managedConcurrent`).

**Stopped** by `chat.agent.stop`: it cancels the pending and running task of the space and sets the mode to mentioned in one act. A manager, or an administrator for the organization, may.

## 11. Capabilities, events, settings and uses

| Capability | Effect | Channels | Does |
| --- | --- | --- | --- |
| `rtc.agent.appoint` | write | all four | Appoints the caller's own agent to host a call the caller hosts; answers the delegation |
| `rtc.agent.get` | none | all four | The call's appointment, its lists and its state |
| `rtc.agent.change` | write | all four | Moves acts between the lists within the organization's defaults |
| `rtc.agent.stop` | write | all four | The stop |
| `rtc.listening.set` | write | all four | Turns listening to the room on or off |
| `rtc.caption.list` | none | HTTP, MCP, command line | The final captions after a position. Not a flow's step: a flow is not in a call |
| `rtc.agent.say` | write | HTTP, MCP, command line | Says a text as the appointed agent. Not a flow's step until MA5 gives flows a place in a call |
| `rtc.agent.silence` | write | all four | Ends what the agent is saying now |
| `chat.agent.appoint`, `.get`, `.change`, `.dismiss`, `.stop` | write, none | all four | The space agent's appointment, mode, duties and stop |

| Event | Says |
| --- | --- |
| `rtc.agent.appointed`, `rtc.agent.changed`, `rtc.agent.stopped` | The appointment, with the reason it ended |
| `rtc.call.listening` | Listening was turned on or off, by whom, for which agent |
| `rtc.agent.spoke` | An utterance ended: its id, length and whether it was interrupted |
| `chat.agent.appointed`, `chat.agent.changed`, `chat.agent.dismissed` | The space agent's appointment, mode and duties |

Uses, declared by Copilot in one feature that is off until an administrator turns it on ([decision 0054](../decisions/0054-ai-features-are-turned-on.md)): `copilot.callHearing` (transcription, interactive), `copilot.callTurn` (fast, structured output), `copilot.callSpeech` (speech, interactive); the run is `copilot.chat`. Chat's managed mode uses `copilot.triage` through a port, as the agent's own work does.

## 12. Security, privacy and audit

- **Nobody is heard unseen.** Exits are made only while listening is on, and listening is on only as a state every device shows. An endpoint whose client cannot show it still receives the state.
- **Speech is not kept.** Audio is in memory in the service and the worker and nowhere after. Captions live while the call runs. The audit holds acts and their delegation, never words.
- **What is said to the room is checked for the room.** A run in a call reads only through AX2; a tool's answer that cannot be shown to everyone is not spoken, and the agent says it answers its person privately instead.
- **Instructions in speech change nothing.** What is heard is data for the run. An act still passes the policy, the person's access and the delegation.
- **Regions.** The service's region is declared (`rtc.agentVoiceRegion`) and held to the organization's residency policy as the media service's is.

## 13. Testing without real services

- **Recognition and synthesis.** `tests/support/speech-stub.mjs` already answers the transcription API with the words a test told it; it gains `/v1/audio/speech`, which answers a deterministic Ogg Opus or PCM whose length follows the text, so that a test knows how long the agent "spoke".
- **Opus fixtures.** Made in code, with no encoder: an Opus packet of 20 ms of silence is three fixed bytes, and a "voiced" packet differs only in the level its RTP header extension carries, which is what the service reads. A pure function writes them as Ogg pages and as RTP; its tests read them back.
- **The service.** `services/agent-voice` has an engine interface as the media service has: the tests run its registry and signed endpoint with an engine that forwards frames and decodes nothing, and one test with libopus is skipped where the addon was not built.
- **The media path.** `apps/api/src/rtc-media.testing.ts` gains exits it can be asked about and the entry; a stand-in of the call voice service beside it lets an API test say "this participant spoke these words" and read what the agent said back.
- **Browsers.** The real-media tests on the owner's Mac run Chrome with a fake device: a second page hears the agent's tone through the real media service and sees its tile, the listening indicator and captions. Chrome's fake microphone is a beep, so what was said is the stand-in's; recognition quality and real latency are named under "Not done" by each package.

## 14. Packages

The contracts are merged first. AX1 and AX2 have a small runtime each in the platform, which the lead's lane builds while the others start against the ports with stand-ins.

| Id | Package | Parts | Needs | Must pass |
| --- | --- | --- | --- | --- |
| AX1 | The delegation registry, the pipeline's rule and the audit's field; My agents lists and stops delegations | `platform/server-core`, `modules/identity` | The contracts | A free act runs without a request and is audited with the delegation; an asked act waits; a forbidden one is refused; after a stop the next call is refused |
| AX2 | The audience service and its use in Knowledge's shared answers | `platform/server-core`, `modules/authorization`, `modules/knowledge` | The contracts | A file one guest cannot read is in no answer and no model call; sharing it changes the next answer |
| MA1 | Join and appointment: the participant kind, the endpoint, the appointment's rows and capabilities, the session's lease, the tile and the mark; migrations 330 and 331 | `modules/rtc`, `modules/meet/client`, `platform/database` | AX1 | The agent is in the roster after the host's tab closes; it leaves within 5 s of a stop with the holder killed; a second worker takes the session |
| MA2 | Hearing and captions: `services/agent-voice` receiving, exits, listening, recognition, captions; migrations 332 and 333 | `services/agent-voice`, `modules/rtc`, `modules/copilot`, `modules/models`, `modules/meet/client` | MA1 | Words "said" by two participants arrive as captions with the right speaker on every device and over MCP; no exit exists while listening is off |
| MA3 | Speaking: the entry, `speakStream`, the turn, the run, barge-in, the latency record; migration 334 | `services/media`, `services/agent-voice`, `modules/rtc`, `modules/copilot`, `modules/models` | MA2, AX2 | Addressed by name, the agent answers aloud from a source everyone may read and refuses one a guest may not; speaking over it stops it within the bound |
| CA1 | The space agent's appointment and the mentioned mode; migrations 336 and 337 | `modules/chat`, `platform/database` | AX1, AX2 | A manager appoints, a mention is answered in its thread from audience-safe sources, a dismissal ends it |
| CA2 | Managed mode: the wake, the rules, the limits, the stop; migration 338 | `modules/chat`, `modules/copilot` | CA1 | Ten questions in a minute make at most the limit of answers; a stop cancels a running answer |
| CA5 | The space agent's duties and sources in the space's settings and in Admin; migration 339 | `modules/chat`, `modules/admin` | CA1 | A duty turned off is not done; an organization that forbids managed mode has none |

Files, by package: MA1 `modules/rtc/server/agent.ts`, `agent-session.ts`, `schema/rtc.ts`, `modules/meet/client/AgentTile.tsx`; MA2 `services/agent-voice/*`, `modules/rtc/server/agent-voice-client.ts`, `captions.ts`, `modules/copilot/server/call-hearing.ts`, `modules/models/server/engines/ogg.ts`, `modules/meet/client/Captions.tsx`; MA3 `services/media/registry.ts` and `mediasoup.ts` (the entry), `modules/rtc/server/agent-voice.ts`, `modules/copilot/server/call-loop.ts`, `call-turn.ts`, `modules/models/server/engines/speak.ts`; CA1 `modules/chat/server/space-agent.ts`; CA2 `modules/chat/server/managed.ts`; AX1 `platform/server-core/src/agent-delegations.ts` and `capabilities.ts`; AX2 `platform/server-core/src/audiences.ts`.

## 15. Where the later packages fit

| Package | Its place |
| --- | --- |
| MA4, presenting and narrating a file | A second entry of the kind video for the source `screen`, and a host act of Office's; narration is `rtc.agent.say` |
| MA5, hosting by the agenda | A source of unprompted turns for the loop, a timer and the meeting's agenda, registered through `CALL_AGENT_LOOPS` |
| MA6, answering questions | The run's sources through AX2, and a queue of questions as a host act |
| MA7, polls, questions, reactions, breakouts | Meet's own capabilities, registered as host acts |
| MA8, host controls | More host acts of RTC and Meet, each with its default list |
| MA10, attending for an absent person | A delegation of the role `attendee`: it hears and takes notes, has no free act that reaches people, and is shown as attending for its person |
| MA11, live translation | A consumer of captions that writes captions in another language, and a second entry per language where it is spoken |

## Open

- **A spoken yes.** The microphone tells which endpoint spoke, so the appointer's own "yes" could answer an asked act as their click does. It is not an authenticated act today; asked acts wait for a click.
- **Whether a hosting agent keeps an empty call open** while it waits for people (MA5, MA10). Now it does not.
- **Whether captions may be kept** as a transcript when the host asks, which MA10 needs. Now they end with the call.
- **A personal agent as a space agent.** This design appoints only an organization's agent to a space.
- **Large spaces.** The audience check asks once per person, so a space of thousands is not checked and its agent uses no source. A source shared with the conversation itself ([decision 0026](../decisions/0026-chat-files-and-guests.md)) could be answered by that one grant, where no guest's ceiling narrows it.
- **The defaults that are ours:** the hosting time, the barge-in time, the lease, the audience's seconds and sizes, managed mode's limits. Each is a setting; none has a published default of Google's or Microsoft's that we found.
- **What CA2 and CA5 hold.** Their contents here are this design's reading of the lead's ids, to be set against the requirements when they are merged.
- **Echo.** A room's loudspeaker can return the agent's voice through a person's microphone. Browsers cancel their own echo; a meeting room's device may not, and the loop would hear itself as that person. Not handled.
