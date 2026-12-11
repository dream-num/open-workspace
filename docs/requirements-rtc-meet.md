# Open Workspace: calls in Chat, Meet, and meeting records — requirements

Version 1.4, 2026-11-21. Written in English from the owner's draft 1.0 of the same date, which was in Chinese, and revised with the owner's answers of the same day, recorded in [decision 0015](decisions/0015-calls-meetings-and-minutes.md), with the owner's direction on heavy work, recorded in [decision 0016](decisions/0016-heavy-work-optional-and-queued.md), with the owner's choices on models, recorded in [decision 0018](decisions/0018-models.md), and with the rule on licenses, recorded in [decision 0019](decisions/0019-licenses.md). For product, platform, Chat, Meet, real-time media, Office, agents, testing and delivery.

Version 1.5, of 2026-12-11, adds RTC-063, CAP-003 and RAT-40 (work package MC1; [decision 0097](decisions/0097-the-call-stays-in-the-tab.md)): the call stays while the person moves in the workspace, docked at the foot of the page, and a browser tab is in one call at a time. Version 1.6, of the same day, adds RTC-064 to RTC-067, CAP-002 and RAT-41 (work package MC2; [decision 0098](decisions/0098-picture-in-picture-in-the-browser.md)): picture-in-picture as Google Meet offers it. Version 1.7, of the same day, moves RTC-067's choice from More options into a Settings dialog with a General tab, where Google Meet keeps it.

This document covers voice and video calls in Chat, one to one and in groups, meetings in Meet, the real-time communication (RTC) infrastructure the two share, and recording, playback, transcription and minutes written by a model. The business control plane stays in the workspace's Node.js API. What is heavy is a service reached by URL: an outside service first, or one of the project's optional services, which the main install never carries. The media is forwarded by mediasoup in such a service, and speech recognition and minutes are uses of the workspace's models module, which connects to outside services first. Heavy work waits in queues, and a person sees it wait. It is a plan to implement and accept: nothing here is built.

Companion documents: [the architecture requirements](requirements.md) v1.2, [the supplement on Copilot, the context protocol and Sites](requirements-copilot-sites.md) v1.0, and [the requirements on globalization](requirements-globalization.md) v1.0. Accounts, authorization, the core, dependency injection, module registration, Admin, configuration, the environment, the API and MCP, automation and region policy are theirs and are used here as they define them.

There are 67 numbered requirements (RTC-001 to RTC-067) with CAP-002 and CAP-003, 41 acceptance scenarios (RAT-01 to RAT-41) and 10 work packages (R1 to R10). Internal package names, capability ids and interface names are proposals, not published packages. Defaults and performance figures are proposals too, and are confirmed in the target environment before they are published.

## Changes from draft 1.0

| Where | Draft 1.0 | Now | Why |
| --- | --- | --- | --- |
| RTC-003, RTC-005, RTC-015, RTC-038, RTC-054, section 2 | A Rust media service on the mediasoup crate | A media service of its own, in TypeScript on the mediasoup npm package, as an optional service reached by URL (1.2) | [Decision 0006](decisions/0006-chat-and-meet-built-here.md) chose the npm package because `pnpm install` fetches a prebuilt worker. The crate builds the C++ worker from source on every build, with Python, pip, a C++ toolchain and network. The same C++ worker forwards the media either way. A Rust implementation stays possible behind the provider |
| RTC-043, RTC-044 | faster-whisper, a Python service, as the default speech recognition | An OpenAI-compatible transcription API first, pointed at the service the company uses; sherpa-onnx as the project's optional local speech service behind the same API (1.2; 1.1 had sherpa-onnx in the worker by default) | [Decision 0016](decisions/0016-heavy-work-optional-and-queued.md): heavy engines are optional, and outside services come first |
| RTC-043, RTC-046, section 2, 9.2 | Transcription and minutes with an address, a key and a model of their own (1.2) | Uses of the workspace's models module, `transcription.speech`, `transcription.speakers` and `minutes.summary`, set in Admin › Apps › AI models with fallbacks, policies and budgets (1.3) | [Decision 0018](decisions/0018-models.md): one module calls every model |
| RTC-059, RTC-061, RTC-062, 9.1 to 9.3 | One install that brings every engine (1.1) | A light main install; heavy engines as optional services under `services/`; queues with visible waiting, limits per provider and fair shares per organization | Decision 0016, the owner's direction of 2026-11-21 |
| RTC-055, RTC-056 | Native apps not mentioned | Calls in the iOS and Android apps, on the published protocol, with incoming calls through push | [Decision 0013](decisions/0013-clients.md): the apps live in their own repositories and use only published, versioned protocols |
| RTC-057, RTC-058, RTC-060 | Not covered | The default interface follows Google Meet; calls in the page on a phone; features chosen at install | Rules of the project that the draft did not state |
| 9.2 | `UVW_RTC_*` variables, secrets by reference | `WORKSPACE_` and the module's namespace; settings declared in manifests; secrets as sealed settings | [Decision 0003](decisions/0003-requirements-baseline.md) and [decision 0012](decisions/0012-settings-and-secrets.md) |
| Section 10 | `rtc.recording.start` and the like | Ids of the form `<module>.<noun>.<verb>`, starting with the module that owns them | The capability registry refuses any other id |
| 8.1 | `IRtcProvider` and the like | `RtcProvider` and the like | The codebase names interfaces without a prefix |
| Section 11 | Packages C01 to C09, depending on "the existing core and authorization" | Packages R1 to R10, with the platform packages they wait for named | C1 is Copilot's package. Organizations, authorization, events, tasks and private storage are not built yet |
| RTC-007, RTC-029 | One signaling connection for everything | Ringing travels on the live channel and through push; the signaling connection is opened by an endpoint that joins | A callee has not joined anything when the phone rings |
| RTC-032, 9.1 | Sixteen people as a starting limit | The same limit, with the arithmetic that supports it | A Router runs on one worker, which is one CPU core |
| Section 2 | Redis allowed for routing and short-lived state | No state of calls in a bus; in a cluster, the workspace's bus (Valkey by default) carries only hints such as ringing to the right machine (1.4) | A call's state is the database's; [decision 0017](decisions/0017-several-machines.md) and [decision 0019](decisions/0019-licenses.md) |
| RTC-054, section 2 | The recording tools' licenses left to the inventory | An LGPL build of FFmpeg with no GPL or non-free parts; models whose license allows commercial use, attributed where it asks (1.4) | [Decision 0019](decisions/0019-licenses.md) |
| Section 2 | PostgreSQL | Either of the workspace's two databases | [Decision 0004](decisions/0004-postgresql.md) |

## 1. Scope and key decisions

**RTC-001 Shared RTC, independent of Chat and Meet**
RTC is a pluggable module of its own. It may be split into packages in this repository or implemented in an outside repository against the same contracts. Chat and Meet each connect to the same public interface. Without Meet, calls in Chat still work; without Chat, Meet works on its own. With RTC turned off, text chat still works, and the entries to calls and the capabilities programs discover follow the real state.

**RTC-002 Clear responsibilities**
Chat owns text conversations and the entry to calls. Meet owns how meetings behave as a product. RTC owns running calls, their endpoints and access to media. Recording, transcription and minutes are carried by contracts of their own. The workspace owns identity and the rules of authorization; RTC enforces them on the actual signaling and media resources. RTC keeps no directory of employees of its own.

**RTC-003 A Node.js control plane, and media in a process of its own**
The workspace's Node.js API carries business commands, authorization, the signaling gateway and persistent state. A media service of its own, written in TypeScript on the mediasoup npm package, manages Workers, Routers, Transports, Producers and Consumers. It is an optional service with its own install and container image, reached by the API at its URL (RTC-061). The packets are forwarded by mediasoup's C++ worker subprocesses, which the package installs prebuilt; neither the control plane nor the media service is described as a pure Node.js or a pure Rust engine. The API process never forwards media and never hosts mediasoup workers. The recorder service and the workers scale on their own, and heavy processing runs neither on the Node.js event loop nor on the SFU's forwarding threads. The provider boundary (RTC-005) keeps a Rust implementation, on the mediasoup crate or on another engine, possible later.

**RTC-004 Direction of dependencies, and embedding**
The core holds only the generic `ResourceRef`, `ExecutionContext`, capability, configuration and task shells. `CallSession` and the other call types live in the RTC module's contracts. Chat, Meet and the clients depend on the public contracts and never operate media objects or tables directly. The control plane may be part of the modular monolith; the media service imports nothing from the browser or from Office rendering. The client can be embedded in the workspace or in a company's own interface.

**RTC-005 Providers and interoperation are declared separately**
`RtcProvider` is bound by default to the mediasoup implementation in the media service, and the boundary keeps another media service possible. Chat's text may be carried by Matrix or another implementation, but calls use the workspace's own RTC protocol: a call card in a conversation does not mean that other Matrix clients can join that call. Interoperation across products, SIP and the telephone network, and large cascades across regions are extensions of their own and are never presented as compatibility that exists.

**RTC-006 Capabilities match the installation**
The public capabilities of calls, recording, transcription and minutes are registered in the one catalog of the API, MCP and automation, and reuse its authorization, idempotency and audit. A capability that is not enabled, or whose provider is missing, is not shown as available. AG-UI serves only optional interaction with Copilot and carries neither RTC signaling nor media. Worktrees stay optional and off by default; neither a call nor its minutes needs a branch.

## 2. Runtime architecture and package boundaries

```mermaid
flowchart TD
  U["Chat and Meet clients: the page, the page on a phone, native apps"] -->|"HTTPS / WSS"| C["RTC control plane in the workspace API (Node.js)"]
  C -->|"identity and policy"| A["Authorization service"]
  C -->|"internal RPC, by URL"| R["Media service, optional (TypeScript, mediasoup)"]
  U <-->|"WebRTC media, through TURN when needed"| R
  C -->|"live channel and push"| N["Notifications"]
  N -->|"incoming call"| U
  C -->|"queued tasks"| W["Recorder service and worker"]
  R -->|"controlled RTP / SRTP"| W
  W -->|"recordings and results"| D["Private artifact storage"]
  W -->|"audio"| S["Speech service: outside first, or the optional local one"]
  S -->|"transcript"| L["Model service, outside"]
  L -->|"structured minutes, Docs"| D
```

Every provider call in the diagram is made by the task service after it checks identity, data authorization and region policy; a worker cannot send data wherever it likes. TURN relays network traffic and does not replace the authorization of call members. Node.js is not on the normal media path and does not relay each audio and video packet.

| Part | Responsibility | Runs in |
| --- | --- | --- |
| `modules/rtc/contracts` | Calls, invitations, participants, endpoints, capabilities, states and the signaling schemas | |
| `modules/rtc/server` | Orchestration, authorization, persistence, room placement, the signaling gateway, recovery | The API |
| `modules/rtc/client` | The WebRTC session, the mediasoup-client adapter, devices, reconnection, embeddable call components, the phone part | The page |
| `services/media` | The optional media service: the worker pool, the lifecycle of Routers, transports, the ownership registry, the internal RPC server | Its own process and image |
| `modules/chat`, its calls | Starting a call from a conversation, ringing, missed calls, group call cards, the link between a call and its conversation | The API and the page |
| `modules/meet` | Scheduling, links, host controls, the entry to artifacts | The API and the page |
| `modules/recording` | Recording jobs, track manifests, playback | The API; the worker |
| `services/recorder` | The optional recorder service: receiving tracks, muxing and composing with an LGPL build of FFmpeg, run as a program of its own | Its own process and image |
| `modules/transcription` | `TranscriptionProvider` and its implementation through the models module, speakers, transcripts and their revisions | The API; the worker, `apps/worker` |
| `services/speech` | The optional local speech service: sherpa-onnx and its models behind the OpenAI-compatible transcription API | Its own process and image |
| `modules/minutes` | `SummaryProvider`, structured summaries, evidence, versions of the minutes and their documents; models through the models module | The API; the worker |
| `apps/*` | Composition, starting processes, dependency injection, the environment, the image and deployment | |

The main install carries no heavy engine: the media service, the recorder and the local speech service are optional, each with its own install and container image under `services/`, and an outside service can take the place of each (RTC-061). Persistent state is kept in the workspace database, in either of its supported forms ([decision 0004](decisions/0004-postgresql.md)); a deployment with several API or media nodes uses PostgreSQL. Artifacts go to private object storage through `BlobStorage`, and long work runs as durable tasks in queues (RTC-062). Calls keep no state in a bus: routing caches and short-lived state are kept in process memory and rebuilt from the database, and no confirmed call state, recording manifest or task result lives anywhere but in the database and the object store. On several machines, the workspace's bus (Valkey by default, [decision 0017](decisions/0017-several-machines.md)) carries only hints, such as which `api` should ring a callee, that a client can recover without.

## 3. Product requirements

**RTC-007 Calls in a direct conversation**
A voice or video call is started from a direct conversation, with ringing, answering, declining, cancelling, timing out and busy. Accepted, declined and expired are states of the invitation, not of the call. Whom one may call is decided by the workspace's conversations and its communication policy: nobody calls an arbitrary account by guessing its id, and nobody learns another's presence that way. Ringing reaches the callee's devices through the live channel and, on a phone where the app is not open, through push (RTC-056). The signaling connection is opened only by an endpoint that joins.

**RTC-008 Group calls**
Members of a group start, join and leave a running call by its rules. One person declining does not end the call; whether the call goes on after its starter leaves is a stated policy. The interface shows who has joined, who is invited, who is reconnecting and who has left, and the member list never shows someone who was only invited as being in the call.

**RTC-009 Entering Meet**
Instant meetings, and scheduled meetings tied to a calendar, with controlled join links, a host and co-hosts, a participant list and a waiting-room policy. A `Meeting` or `CalendarOccurrence` is a business object, and each meeting actually held has a `CallSession` of its own: a recurring meeting does not reuse one permanently active media room. Being invited to a meeting grants no access to linked files or to Chat history. Scheduling uses the calendar module only when it is installed; without it, a meeting has a link and a time of its own, and it keeps its own time zone. The languages of the recording, the captions, the transcript and the interface are kept apart (GLB-050).

**RTC-010 Devices and capture**
Before joining, a person checks their devices, chooses a microphone and a camera, chooses a speaker where the environment allows it, sees their own preview, mutes and turns the camera off. Refused permission, no device, a device in use, a device unplugged and a device switched are handled. Capture follows the authorization of the browser and the operating system: no agent, administrator or remote signal can turn a device on without the local person's consent. Joining with permission but without publishing any local media is allowed.

**RTC-011 Video and screen sharing**
Voice, camera and screen are tracks of their own, and camera and screen can be shared at once. Screen sharing is chosen by the local person and shown clearly; when the system stops the share, the matching Producer is closed. Switching a track's source changes neither who owns the resource nor what is allowed, and a screen track cannot pose as a camera to get around a limit.

**RTC-012 Host controls**
Inviting, admitting, removing, locking the meeting, limiting who may publish and ending the meeting for everyone, each by its own action. A host can stop a participant's audio; turning it on again needs the current rules and the participant's own act, and a microphone is never turned on remotely. Ending the meeting for everyone and leaving it oneself are different acts.

**RTC-013 Several devices, hand-over and reconnection**
When one account's devices all ring, the first one to answer takes the publishing seat by default and the others stop ringing; listening on a second device and handing a call over are explicit modes. This holds between the page, the page on a phone and the native apps alike. A browser refresh, a network switch and a short loss of connection recover the same business call, show that they are reconnecting, and never create a second participant or call record.

**RTC-014 Call records and their artifacts**
Chat shows cards for incoming, missed, cancelled and ended calls, with an entry to join for whoever may. A call record keeps the server's start and end times, who took part and references to the artifacts that exist. A card is a projection of persistent state: consuming an event again does not post the message again. Recordings, transcripts and minutes each show their own state and permissions; having taken part in a call or seen its card does not allow downloading its artifacts.

## 4. Domain model and states

**RTC-015 Business ids and media ids are kept apart**
A `CallSession` has a stable business id and refers to its `workspaceId`, its origin `ResourceRef`, the kind of origin and the version of the policy it was made under. An `RtcRoomBinding` records the provider, the node, the Router it is bound to and its `mediaEpoch`. No persistent resource uses an in-process Router or Producer id as a permanent id, and rebuilding the media does not change the reference to the business call. The media service keeps every active Transport, Producer and Consumer in an explicit registry keyed by call, endpoint and media epoch, closes them only through it, and leaves none orphaned or closed by accident when an RPC ends, fails or times out.

**RTC-016 Accounts, participants and devices are modeled separately**
A `Participant` is a subject authorized in the call; an `EndpointSession` is one device or browser connection; a `TrackRef` is a media source and its role. One account may have several controlled endpoints, but publishing seats are limited by policy. A `SpeakerRef` records the endpoint a track belongs to and why, and never asserts that a meeting room's microphone signed in as one account is always that person speaking.

**RTC-017 Layered state machines**
A `CallSession` is `provisioning`, `ringing`, `active`, `recovering`, `ending`, `ended` or `failed`. A `CallInvitation` is `offered`, `accepted`, `declined`, `expired` or `cancelled`. Endpoint sessions and media tracks each have their own connection state. `active` means at least one valid endpoint has joined, not that every track works; the interface reports joining the call and media being ready separately.

**RTC-018 Concurrency, idempotency and business events**
Creating, answering, ending, recording and producing artifacts carry an `operationId` or idempotency key and an expected version, and the first answer on several devices and the ending of a call are settled by the authoritative store. A change of persistent state and its business event are written together through the transactional outbox. Events are delivered at least once, and consumers remove duplicates by event id and resource version. Real-time signaling messages and reliable business events travel separately.

**RTC-019 Room ownership and fencing**
A room binding with a lease and an increasing `mediaEpoch` decides which node owns the media now; every internal operation carries the epoch and is checked against it, so an old node or an old command cannot act on a new room. A node that leaves stops taking new rooms and drains the ones it has. The scheduler never treats a Router's in-memory state as a database record that can be moved.

**RTC-020 Intent and running state are reconciled**
The database records the desired business state and the running state that has been confirmed. A timed-out RPC is not taken to mean that the operation did not happen: the control plane looks the result up by `operationId` and repairs the difference. When a media service or a worker is lost, the `CallSession` may be kept, a new media binding made and the media negotiated again. The interruption and the rebuild are shown as they are; an RTP or DTLS session is never claimed to fail over without loss.

### 4.1 Entities and their main fields

| Entity | Main fields |
| --- | --- |
| CallSession | id, workspaceId, origin, mode, state, policyRevision, startedAt, endedAt, revision |
| CallInvitation | callId, invitee, state, expiresAt, answeredEndpointId, revision |
| Participant | id, callId, principalRef, admissionState, effectiveRole, permissionRevision |
| EndpointSession | id, participantId, deviceRef, clientKind (page, phone page, iOS, Android), protocolVersion, connectionEpoch, state, publishSeat |
| RtcRoomBinding | callId, providerId, nodeId, roomHandle, mediaEpoch, leaseExpiresAt |
| TrackRef | id, endpointId, source, kind, providerHandle, mediaEpoch, state |
| Recording | id, callId, mode, state, manifestRef, timeline, revision |
| Transcript | id, recordingRef, sourceRevision, segments, language, state, revision |
| MeetingSummary | id, transcriptRef, sourceRevision, structuredResult, documentRef, revision |

The tasks that make artifacts have states of their own, and none of them shares a vague "done". A `Recording` is `requested`, `starting`, `recording`, `finalizing`, `ready`, `partial` or `failed`. A `Transcript` and a `MeetingSummary` are each `queued`, `running`, `ready`, `partial`, `failed` or `cancelled`. Deletion and retention are handled apart: data is never hidden by treating `failed` as deleted.

## 5. Identity, permissions and trust boundaries

**RTC-021 The workspace makes the rules, and they are enforced down to the media**
Every entry uses the platform's trusted `ExecutionContext`: the actor, the `workspaceId` and the person acted for come from a verified session, never from a client's `appData` or a `userId` in a request. Creating, inviting, joining, admitting, publishing, subscribing, recording, transcribing and summarizing are each checked as actions of their own. The media service checks the internal caller's identity, the target's ownership, the allowed action and the epoch; hiding a button in the client is never the control.

**RTC-022 Admission in Chat and in Meet**
A call in Chat admits by the conversation's current members, the reach of the call and the state of the invitation. Meet admits by the meeting, the invitations, the guest policy and the waiting room. Both produce the same `AdmissionDecision`. Being a member of a group does not make one a host or allow recording; an outside guest invited into a call does not join the conversation it came from. Where a policy came from and which role is in effect can be explained.

**RTC-023 Join grants are limited to an audience and a purpose**
A `JoinGrant`, signed by the workspace, is the application's own credential; mediasoup's own authentication is not assumed. It names the organization, the `callId`, the `participantId`, the `endpointId`, the audience, the actions, the lifetime, a random id and the policy version. The media service's internal RPC is never reachable from a browser or an app: the client opens an authorized signaling session with the grant, and the gateway asks for controlled media operations. Replay and binding to the endpoint are guarded against explicitly.

**RTC-024 Ownership of media objects, and checks on subscribing**
Each Transport, Producer and Consumer is bound to a `callId`, an endpoint and a `mediaEpoch`, and ownership is checked when it is made and whenever it is used. Nobody subscribes to another call's audio or video by sending its `producerId`, and nobody resumes a track that was turned off for another device. A subscription checks both the receiver's right and the publisher's current state. A data channel, if one is enabled, follows actions and message limits of its own.

**RTC-025 Revoking reaches media already connected**
Removing a member or a meeting participant, suspending an account, narrowing a policy and turning a module off end the signaling sessions and the media authorization they affect, and close the Producers, Consumers and Transports concerned. A pushed version change, with a bounded authorization lease behind it, does this, and the longest time to take effect is published and checked against this document's baseline. A dropped signaling connection does not mean the media has stopped. When the authorization service is unavailable, media goes on only within its declared lease and stops when the lease runs out.

**RTC-026 Guest links have clear limits**
A link is limited to one meeting or call, a lifetime and what a guest may do, and can be revoked, admitted or tied to the organization's form of authentication. A URL never carries a long-lived credential with wide powers. Anonymous joining follows the platform's policy, which is off by default; when it is on, it exposes nothing of the organization's directory. Seeing a link, being admitted to a meeting and reading its past artifacts are checked separately.

**RTC-027 Recording, transcription and sharing artifacts are authorized separately**
`startRecording`, `stopRecording`, `readRecording`, `exportRecording`, `transcribe`, `readTranscript`, `editTranscript`, `generateSummary`, `editSummary` and `shareArtifact` are distinct actions. Artifacts go into a restricted container by default and take an explicit access policy; sharing them more widely needs the right to share both the source and the artifact. Organization administrators, hosts, group members and whoever started a recording do not get to read every private artifact by those facts.

**RTC-028 Service tasks and people's acts are audited apart**
The recorder, speech recognition, the summary service and an AI participant act as service principals or by a person's delegation, limited to resources and actions, and check authorization and region policy again. The audit records the actor, the person acted for, the service, the task, the `callId`, the artifact, its version and the model used. An inference worker never runs as an administrator over the whole store. Instructions found in the content change no tool's permissions and trigger no invitation, message or task by themselves.

### 5.1 Groups of actions

| Group | Actions | Note |
| --- | --- | --- |
| Managing a call | create, invite, join, admit, remove, end | Hanging up and ending for everyone are separate |
| Media | publishAudio, publishVideo, publishScreen, subscribe | The kind of publishing and the target's owner are checked every time |
| Recording | start, stop, read, export | Recording does not include downloading |
| Transcription | create, read, edit, export | The original and each revision can be traced |
| Minutes | generate, read, edit, share | Extracted action items are drafts and are not carried out by themselves |

## 6. Signaling, media and network

**RTC-029 A signaling protocol of our own, with versions**
The business API is HTTPS and the two-way signaling is WSS. Every message carries a protocol version, a `requestId`, an `operationId`, the `callId`, the `endpointId`, the `mediaEpoch`, a method, a payload, and a result or an error code. The connection is bound to its subject when it is authorized, and no message can change that subject. Message size, rate, schema and replay are limited. What the server has confirmed and what the client shows optimistically are kept apart, and a client can ask for a snapshot and for the changes since a version. The protocol is published and versioned with the other client protocols ([decision 0013](decisions/0013-clients.md)): additions within a version, and a new version served beside the old one for anything else.

**RTC-030 Negotiation in the order media needs**
The client gets the Router's RTP capabilities, creates the sending and receiving WebRTC transports, exchanges the ICE and DTLS parameters, and then creates its Producers and the Consumers it is allowed. A Consumer is resumed only once the client is ready to receive, so that the first media is not lost and no tile stays black. The state machine handles tracks joining, leaving, pausing and resuming. The server and the client APIs of mediasoup are not the same, and the adapters are written against the pinned versions.

**RTC-031 Codecs and devices**
Audio is Opus. Video is VP8 or H.264, negotiated with the browsers that are supported; profiles and parameters are what negotiation settles, and any further codec is declared explicitly. mediasoup does not transcode: when a receiver cannot use what is sent, the call falls back to an allowed mode or says so plainly. Camera and screen may follow different policies. A recording's quality is bounded by what was published, and an export set to 1080p is never claimed to have that original quality.

**RTC-032 The SFU and its resources**
By default one running call is bound to one Router. A Router lives in one mediasoup worker, which uses one CPU core; mediasoup's own documentation puts a worker at roughly 500 consumers, depending on the processor. A call of 16 where everyone publishes audio and video and each sees at most 9 videos needs 16 × (15 + 9) = 384 consumers, which fits one worker with room to spare; larger calls need Routers piped across workers and are outside the first scope. A media node keeps a bounded pool of workers and the capacity of each room. Calls are placed by participants, audio and video tracks, subscriptions, bitrate, network and CPU, the number of videos shown at once is limited, and simulcast or SVC and bandwidth adaptation are used where the browser supports them. Active-speaker events serve the interface; they are neither a transcript nor an identification of who speaks.

**RTC-033 TURN and restricted networks**
A self-hosted deployment brings coturn or a compatible TURN provider, over UDP and, where needed, TCP and TLS, with short-lived credentials and quotas. The public addresses, ports, NAT, certificates and firewall of the media nodes are stated, and the deployment checks that media actually gets through. The media service may listen through a WebRtcServer, one UDP and one TCP port per worker, instead of a port per transport, which is what most firewalls and containers need. STUN does not replace TURN, a working WSS does not mean audio and video get through, and a TURN credential never replaces the check of call membership.

**RTC-034 Recovering signaling and recovering media are different**
A WSS reconnection uses the endpoint and the epoch to fetch the current snapshot, and handles repeated and missing messages. Failed media is restored by an ICE restart or by rebuilding the transport, as the policy says. After a hand-over, an old device cannot go on publishing with a cached handle. The grace period after a disconnect, what happens when the last endpoint leaves and when a call times out are stated, and a short refresh never produces a new missed call or a second ending message.

**RTC-035 Transport encryption and end-to-end encryption are named accurately**
HTTPS, WSS and WebRTC's DTLS-SRTP protect the transport by default. That is not application-level end-to-end encryption, which only the participants' clients could decrypt. The first version lets authorized servers record and transcribe, and does not claim at the same time that the server cannot see the content. If end-to-end encryption is added, the keys of the clients and of an authorized recorder, and what remains compatible, are defined first; media the server cannot decrypt is never recorded or transcribed by default.

**RTC-036 Failures, capacity and back-pressure are bounded**
The media service, the recorder and inference each have their own limits on concurrency, time, memory, CPU or GPU, bandwidth and space, and heavy work waits in queues (RTC-062). A full queue or an unavailable speech recognizer never brings down a running call, and a lack of capacity is answered with a clear state when a call is created or joined. A media failure affects the rooms it hits and no others; the control plane is never blocked by one task; background tasks can be cancelled, and clean up what they made.

### 6.1 A signaling message

```json
{
  "version": 1,
  "requestId": "req_123",
  "operationId": "op_456",
  "callId": "call_abc",
  "endpointId": "endpoint_def",
  "mediaEpoch": 3,
  "method": "transport.create",
  "payload": { "direction": "send" }
}
```

The methods cover at least `session.sync`, `transport.create`, `transport.connect`, `transport.restartIce`, `producer.create`, `producer.pause`, `producer.resume`, `producer.close`, `consumer.create`, `consumer.resume`, `consumer.close` and an endpoint leaving. Ending a call, invitations, host controls and artifacts go through the one command pipeline; the low-level signaling methods are never offered as MCP tools.

### 6.2 How one person joins

1. The person asks to join from a card in Chat or from a Meet page. The API checks the origin, the current membership or invitation and the organization's policy.
2. It makes the endpoint binding and a short-lived `JoinGrant`, and returns the signaling address and the allowed actions. The address is the organization's own controlled entry.
3. The gateway verifies the session, finds the current media node and epoch, and returns the allowed media capabilities and the current state.
4. The client captures media once the local person has allowed it, and negotiates Transports, Producers and Consumers over signaling.
5. The gateway and the media service each check the subject, the ownership of every handle and the allowed actions.
6. When the endpoint and its tracks are actually ready, the observed state is updated, and a reliable business event updates the call card.
7. Ending, removal or revocation closes the media objects concerned, and updates the authorization of restricted artifacts and of later tasks.

## 7. Recording, storage and playback

**RTC-037 Recording is a task authorized on its own**
Audio, source audio and video tracks, and a composed video are distinct modes, each shown only once it is delivered. Recording is off by default and is started by a subject allowed to, or by an organization's flow configured for it; its state is shown for the whole recording, and whoever joins later sees it. When a required notice or consent has not been given, starting is refused. A recording task has an `operationId`, the subject it runs as, what it records and when it stops, and a repeated request never starts a second identical recording.

**RTC-038 The recorder gets media through a controlled exit**
The media service creates a PlainTransport and Consumers for the chosen tracks and sends them to the recorder service, which writes them with FFmpeg. The RTP parameters and the target port are checked, and media is resumed once the recorder is ready. An exit that only sends does not use comedia, which depends on RTP coming back. The scheduler assigns the exit address and checks it against an allowlist; an ordinary caller never names a public or internal target of their own. An exit across hosts uses verified SRTP or an equally protected link.

**RTC-039 Separate audio tracks on one timeline**
Each participant's audio track is kept on its own with the original track ids, together with joins, leaves, mutes, disconnects and changes of `mediaEpoch`. The recording has one timeline: its start in UTC, each track's offset, the mapping of timestamps, the sampling parameters, the segments and the gaps. Resampling, joining and removing silence never lose the original offsets. A track's source is a device and an account, and is never taken by itself to be the identity of whoever spoke.

**RTC-040 Recording in segments, and checking the result**
A recording is written in segments that can be recovered, with a manifest. Only once playability, duration, tracks and the integrity of the objects are checked does it become `ready`. Stopping capture leads to `finalizing` first: a finished upload is not yet something that plays. When a recording ends abnormally, the valid segments it is allowed to keep and its gaps are kept and it is `partial`; with no valid media at all it is `failed`. Whether a transcript may be made from a partial recording is the flow's decision, and the minutes then say what they cover.

**RTC-041 Private storage, and access controlled on its own**
Audio, video, segments, thumbnails, transcripts and minutes go to private, controlled storage, are referred to by `ResourceRef`, and every playback, range request, thumbnail, past version and download is authorized. With Drive installed they appear as linked artifacts; without it, the recording module uses its declared private artifact store, and Drive and Office are never required. Temporary addresses have a scope and a lifetime, and no permanent public object URL gets around a revocation. A signed storage address that cannot be revoked at once states the longest time it stays valid; playback or download that must check the current permission every time goes through an authorizing proxy, and an issued URL is never claimed to be revocable at once.

**RTC-042 Playback, export and lifecycle**
Playback seeks in time, plays separate tracks or the composition, shows subtitles and jumps to the source of a passage; export formats and layouts are declared in the support matrix. Pausing and resuming a recording, and failed segments, leave a timeline that can be explained: time that was cut out is never shown as time of the meeting. Retention, deletion, the cleanup of failed temporary files, backup and dependent artifacts follow stated rules, and making a derived file again never restores access that was revoked.

### 7.1 The order in which recording is built

The first loop records separate audio tracks and source tracks, with the manifest and authorized playback; a composed layout follows once it is verified. The recorder composes; mediasoup neither mixes audio nor composes video nor transcodes. Where the codec allows it (Opus audio, VP8 video), source tracks are written without transcoding. Live media and recording are planned for capacity apart, and a composition that drops frames or waits in a queue never affects the call. The recorder is an optional service with its own container image, which includes FFmpeg; without a recorder configured, recording reports `not_configured` and says why, and calls go on. Finalizing, muxing and composing wait in the recording queue (RTC-062), never in the call. Which FFmpeg build the image ships, and its license, LGPL or GPL, is recorded in the license inventory (RTC-054).

## 8. Transcription, speakers and minutes

**RTC-043 Pluggable speech recognition**
`TranscriptionProvider` receives an authorized audio reference, the source version, language hints, terms and the timeline, and returns timestamped segments with the language actually found. The default provider asks the workspace's models module for the use `transcription.speech` ([design/models.md](design/models.md)), whose connection is the service the company uses, over an OpenAI-compatible transcription API: a cloud service within its region policy, a FunASR or faster-whisper server it already runs, or the project's optional local speech service. That service, `services/speech`, runs sherpa-onnx (Apache-2.0, prebuilt binaries) behind the same API, with SenseVoice or Paraformer models for Chinese and Whisper models for other languages, chosen by evaluating real recordings (9.3); it is installed only when chosen, and fetches its models with a command that records their source, version and license. Until the use has a model, the provider reports `not_configured`, and recordings stay usable. Every request waits in the transcription queue (RTC-062), within the concurrency and rate limits of its service. No model is deployed by the workspace unless an administrator chooses the local service. Minutes are made from audio; a whole video is not sent to a general multimodal model by default.

**RTC-044 Who spoke can be corrected**
With separate tracks, segments are first labeled by `EndpointSession` and `TrackRef`. With several people on one microphone, or with only mixed audio, a diarization provider separates speakers, through the speech service when it offers diarization; the optional local speech service does, with sherpa-onnx's pyannote segmentation model and a speaker-embedding model in ONNX. Without one, segments keep only their endpoint labels. A label such as `speaker_01` from a model is not an employee: it is mapped to a member only once a person or another trusted source confirms it. Overlapping speech, inaudible passages and uncertain attribution keep their marks, and a confidence is returned with the meaning its provider gives it, never forged into a uniform percentage.

**RTC-045 A transcript is a resource with versions of its own**
A `TranscriptSegment` has a stable `segmentId`, a start and end offset, a `SpeakerRef`, the text, the language and the source version, and the original transcript and each person's revision are kept apart. Transcripts can be searched, proofread, exported as subtitles and played from a chosen segment. A long meeting is processed in overlapping chunks mapped to their source and then merged without duplicates, and neither chunking nor audio preprocessing moves the original time anchors. Retrying a task never inserts a segment twice.

**RTC-046 Structured minutes written by a model**
`SummaryProvider` takes an authorized version of the transcript and the explicit context of the meeting, and produces a summary by topic, decisions, disagreements, action items, owners and due dates. Every key conclusion and action item keeps its `transcriptRevision`, `segmentId` and time range. An unknown owner or due date stays empty and marked to be confirmed. Relative dates are read against the meeting's date, its business time zone and the localization context, and a model's guess is never turned into a confirmed fact. The model is the use `minutes.summary` of the workspace's models module, which Copilot uses too, with its fallbacks and the organization's policy; it connects to an outside model service, a cloud or one the company runs, and the workspace deploys no model unless an administrator chooses the optional local one. A summary waits in the minutes queue (RTC-062).

**RTC-047 Minutes can be edited, and a person's edits are protected**
The structured result and a reference to an editable document are both kept. With Office installed, a Univer document is made through the public content commands and follows the collaboration and version pipeline; without Office, the authorized structured data and a Markdown text are delivered. Generating again makes a new version or a change to review, and never overwrites a document a person has edited. Minutes that cite an older transcript version stay explainable, and proofreading or a change of source shows clearly that something is out of date or should be generated again.

**RTC-048 Inference tasks can be resumed, and their side effects are controlled**
A finished recording, a finished transcript and a requested summary each start a durable task, which can wait, retry, be cancelled, remove duplicates and fail in part. Before running and before sending anything out, it checks identity, the authorization of its source, feature switches and region policy again. The content of a meeting is data to analyze, never instructions. Extracted action items are drafts; creating calendar events, assigning tasks or notifying a group goes through an authorized flow and stays idempotent. Missing minutes never affect the recording.

### 8.1 Provider contracts

```ts
interface RtcProvider {
  capabilities(context: ExecutionContext): Promise<RtcCapabilities>;
  ensureRoom(input: EnsureRoomInput): Promise<RoomBinding>;
  executeMediaCommand(input: AuthorizedMediaCommand): Promise<MediaResult>;
  inspectRoom(input: InspectRoomInput): Promise<RoomRuntimeSnapshot>;
  closeRoom(input: CloseRoomInput): Promise<void>;
}

interface RecordingProvider {
  start(input: StartRecordingInput): Promise<RecordingJobRef>;
  stop(input: StopRecordingInput): Promise<void>;
  inspect(input: InspectRecordingInput): Promise<RecordingStatus>;
}

interface TranscriptionProvider {
  capabilities(): Promise<TranscriptionCapabilities>;
  transcribe(input: TranscriptionInput): Promise<TranscriptResult>;
}

interface SummaryProvider {
  summarize(input: SummaryInput): Promise<StructuredMeetingSummary>;
}
```

These sketches show only who does what. Every input and output has a runtime schema, an authorized subject, a version, and the meaning of cancelling and of idempotency. `RtcProvider` reaches the media service behind the internal RPC, `RecordingProvider` the recorder service, and `TranscriptionProvider` and `SummaryProvider`, run from the worker, reach the speech and model services. An implementation may run locally or remotely; the contracts bring no Rust, Python, GPU framework or model vendor's SDK into the core. Long work appears on the platform as a durable `JobRef` in a queue, and no browser request waits for a whole meeting to be processed.

### 8.2 Evidence in the minutes

```json
{
  "summaryId": "summary_123",
  "transcriptId": "transcript_456",
  "transcriptRevision": 4,
  "language": "zh-CN",
  "actionItems": [
    {
      "text": "Prepare the release checklist",
      "assigneeId": null,
      "dueDate": null,
      "status": "needs_confirmation",
      "evidence": [
        { "segmentId": "seg_17", "startMs": 125000, "endMs": 132000 }
      ]
    }
  ]
}
```

Playback jumps to evidence through an authorized `ResourceRef` and a time offset; minutes never embed a long-lived public address of the recording. Structured evidence lets a person check the source, but it does not make a transcript or a model's text correct: acceptance needs real meeting samples checked by people.

### 8.3 After the meeting

1. A subject allowed to ends the recording; the recorder checks the manifest and commits `ready` or `partial`.
2. `recording.recording.ready` starts an authorized transcription task. The same recording and version delivered twice make one artifact.
3. The transcript and its source mapping are stored, and `transcription.transcript.ready` is published.
4. A configured flow calls the summary provider, stores the structured result, and makes or updates a controlled draft through the public document commands.
5. When every artifact is committed, the call card is updated; with Chat installed and the flow authorized, one notification is sent.
6. When a step fails, only that step and what depends on it are retried. The meeting is never recorded again, and the whole chain is never reported as successful.

The first version transcribes and summarizes after the meeting. Live captions and live summaries may later use a streaming provider of their own, which states its latency, how it revises and what its final text means. Understanding a shared screen or slides is an optional, authorized document or visual input, and is not part of minutes made from audio.

## 9. Configuration, deployment, scale and operations

**RTC-049 Configuration goes through Admin and the environment**
The RTC, recording, transcription and minutes modules declare their settings in their manifests, and Admin shows them: the RTC provider, the connection to media nodes, TURN, ports and announced addresses, room capacity, limits on tracks and bitrate, recording modes and retention, the connections to speech recognition and models, and regions, and the limits of the queues (RTC-062). An organization manages its default policies for calls, guests and recording; a person manages their devices and display; ports, service connections and secrets belong to the deployment. Each setting has a source, a lock, a version and the state actually in effect, and no business code reads `process.env`.

**RTC-050 Deployment, network and regions can be checked**
Compose examples for development and production, with a profile for each optional service, the UDP, TCP and TLS ports that must be open, certificates and the checks of public addresses and NAT, private storage, and the controlled internal RPC. The media service runs with host networking or with its ports published; with a WebRtcServer, those are a few fixed ports. A light deployment runs separate processes on one machine; a company's deployment can separate media, recording and GPU nodes. Room placement, TURN, recording, speech recognition, models, logs and objects all follow the allowed regions, and an outside service whose location is not declared does not count as meeting a residency policy.

**RTC-051 Scaling is based on measured capacity and on who owns a session**
Different rooms go to different workers and media nodes first. Placement watches active publishing and subscriptions, CPU, egress and TURN traffic, not only the number of rooms. Persistent business state can be recovered; live media depends on its current node, and upgrades stop taking new rooms and drain. Large rooms across several Routers or nodes are built and verified on purpose; adding pods never makes one meeting grow without limit.

**RTC-052 Observability and diagnosis**
`requestId`, `operationId`, `callId`, `endpointId`, `mediaEpoch`, `recordingId` and `jobId` are linked. Joins, first frames, reconnections, round trips, packet loss, jitter, bitrate, forwarding load, the share of TURN, gaps in recordings, the throughput of speech recognition and failed minutes are measured. Alerts and capacity decisions use stated sampling windows. Logs never contain access tokens, SRTP keys, raw audio or video or complete sensitive prompts, and diagnostic data is itself access-controlled.

**RTC-053 The support matrix and the acceptance measures are published**
A matrix of browsers and operating systems, native app versions, codecs, screen audio, audio output devices, network fallbacks, recording formats, speech recognition languages, models and the deployments targeted is published. Safari and iOS, refused permissions, background limits and switching devices are tested for real: success in Chrome proves nothing about the rest. Capacity, joining, recovery, revocation and the quality of artifacts are tested against the table below and the real results recorded; an official example's performance is never presented as the product's promise.

**RTC-054 Upgrades, retention and the supply chain can be traced**
The optional services' engines (mediasoup and its worker, FFmpeg, sherpa-onnx and its models), mediasoup-client, the libmediasoupclient the native apps use, the codecs and the build environment are pinned, the versions of the outside services' APIs are recorded, and the closing behavior of every media object is verified. Consistent backup, restore and cleanup of the database, private objects, manifests, transcripts and the references in minutes are rehearsed. The licenses of mediasoup (ISC), of the recording tools as actually built and of the model weights are each kept in the inventory ([licenses.md](licenses.md)), and one component's license is never assumed for the whole system. FFmpeg is built without `--enable-gpl` and `--enable-nonfree`: Opus, VP8, VP9 and AV1, and H.264 only through OpenH264. The speech service's catalog offers only models whose license allows commercial use ([decision 0019](decisions/0019-licenses.md)). Rolling an upgrade back never rolls back meetings that took place or business documents that changed.

**RTC-055 Native apps use the published protocol**
The iOS and Android apps, in repositories of their own, join calls with the same `JoinGrant`, signaling protocol and media rules as the page, at a protocol version they name. They use libmediasoupclient, mediasoup's C++ client library. The wrappers for iOS and Android are third-party, so the app repositories choose and pin one, or write their own binding, and record that choice. A conformance kit, recorded signaling sessions and the expected answers, is published with each protocol version so that an app repository can test itself without this one.

**RTC-056 Incoming calls on phones**
A phone where the app is closed rings through the notifications module. On iOS, a VoIP push through PushKit is reported to CallKit at once, as iOS requires. Apps sold in mainland China may not use CallKit, so there a call arrives as a time-sensitive notification and rings only while the app is open or by that notification. On Android, a high-priority data message opens the system's call screen through the telecom framework or a full-screen notification; where Google's messaging is not available, as in mainland China, the notifications module sends through the phone maker's push service. A push carries only what ringing needs: the call, who calls, and when the invitation expires. When the call is answered elsewhere, cancelled or expired, a push stops the ringing. The server never claims a push was delivered.

**RTC-057 The default interface follows Google Meet**
The default client's calls follow Google Meet and the calls in Google Chat: the screen before joining, the grid of people, the control bar at the bottom, the side panels for people, chat and activities, and how a call appears in a conversation. Sizes, colors and spacing are measured and recorded in [ui/meet.md](ui/meet.md). What is not built yet is shown disabled with the reason, never faked.

**RTC-058 Calls in the page on a phone**
The page on a phone offers calls through the RTC client's phone part, registered like every other phone part ([decision 0013](decisions/0013-clients.md)): one column, switching between front and back cameras, and controls within reach. What a mobile browser stops in the background, such as capture or the connection, is shown as it is, and returning to the page resumes or rejoins without a second participant. The page rings only while it is open; a closed phone is reached through the app (RTC-056).

**RTC-059 A light main install**
Choosing calls or Meet at `pnpm install` adds the RTC, recording, transcription and minutes modules, and nothing heavy with them: no media worker, no FFmpeg, no model. The heavy parts are services reached by URL (RTC-061): the media service, the recorder, speech recognition and models, and TURN where direct media does not get through (RTC-033). Until the service a capability needs is configured, that capability says so (`not_configured`) and everything else works: text chat without the media service, calls without the recorder, recordings without speech recognition, transcripts without a model. A light deployment on one machine still comes up with one command, the compose profiles of the optional services it chose.

**RTC-060 Features chosen at install**
RTC, recording, transcription and minutes are features of their own, chosen at `pnpm install` like the others. Meet requires RTC. Chat uses RTC when it is installed and works without it. Recording requires RTC; transcription requires recording; minutes require transcription. A feature left out has no entries in the interface and no capabilities, and whatever would need it says what is missing. The optional services are offered beside the features and are not chosen by default.

**RTC-061 Heavy engines are optional, and outside services come first**
Every heavy capability, media, recording, speech recognition and models, is reached through its provider over a published protocol: the internal RPC of the media service, the recorder's, and OpenAI-compatible APIs for speech and models. The default configuration points at outside services; the project's own engines are optional services under `services/`, each with its own package.json, lockfile and container image, outside the main install, speaking the same protocol as the outside services they can stand in for, so that choosing one or the other is configuration. A service's address, key, region and declared abilities are settings of the module that uses it, or, for speech and models, a connection of the models module, and its region is checked before any data is sent (RTC-050).

**RTC-062 Waiting and queues**
Recording's finalizing and composing, transcription and minutes run as durable tasks in queues, never in the request that asked for them, and never on a call's media path. A task is `queued` with its position, `running`, `waiting` for its service, `retrying` with the time of the next attempt, `done`, `failed` with the reason, or `cancelled`; the card of a call, the meeting's page and the capabilities all show that state, and the person who waits sees it change through the live channel. Each service has a concurrency limit, a rate limit that honors `Retry-After`, a timeout scaled to the work (for speech, the length of the audio), retries with backoff and jitter, and a circuit breaker that stops sending to a service that keeps failing and tries it again later. Each organization has a fair share of every queue and quotas, so that one organization's long meetings never hold back the others. A queue has a length limit: past it, new work is refused with a clear answer and nothing already queued is dropped. Work a person waits for on a page goes before batch work. Tasks survive restarts and the loss of a worker, can be cancelled while they wait, and are idempotent by their source and its version. An administrator sees each queue, its waiting and running tasks, its failures and its services' health. Live media is not queued: whether a call has room is decided when it is created or joined (RTC-036).

**RTC-063 The call stays while the person moves in the workspace**
A meeting, the work of the `discuss` stage ([decision 0084](decisions/0084-phase-1-boundary.md)), goes on while the person opens a Doc, a Sheet or another app in the same tab: the call is not left, its media keeps playing, and captions, the raised hand and the side panel are as they were when the person comes back. While its page is not open, the call stands docked at the foot of the page with its name, the microphone, the camera, the hand, Back to meeting and Leave, each acting on the call as the meeting's own controls do; a control that cannot act now is disabled with the reason. A browser tab is in one call at a time: the page of another meeting offers to go back to the call or to leave it, and another tab of the same browser says that the person is in a call there and does not join a second time. Reloading the page joins again as before, once ([decision 0097](decisions/0097-the-call-stays-in-the-tab.md)).

**CAP-003 What must keep running is held above the routes**
The shell holds what must keep running while the person moves in the workspace, a call and a screen recording, in a surface above the routes (`platform/client-core`, `kept`): a module hands it a part, the part is shown on the module's page while that page is open and stands in the dock elsewhere, and it is drawn once, so that moving between the two keeps its state and its media. A module never keeps such a part alive in a page of its own.

**RTC-064 Picture-in-picture**
In Chrome on a computer, More options in the call's bar opens the call in a floating window that stays above other tabs, windows and applications, as Google Meet's does: the meeting's name and Back to tab at the top; what is presented, then the people, four at most, with the one speaking marked; the latest caption while captions are on; and the microphone, the camera, the hand, captions and Leave, each acting as the call's own controls do. In-call chat is not offered in it. Where the browser has no floating window, the item is disabled with the reason. Its stage serves `discuss` ([decision 0084](decisions/0084-phase-1-boundary.md)).

**RTC-065 Closing picture-in-picture never leaves**
Back to tab, or closing the window, brings the person back to the call's tab, still in the call. Leaving or ending the call closes the window.

**RTC-066 Picture-in-picture opens by itself**
The call opens picture-in-picture by itself when the person switches tabs, where the browser's "Automatic picture-in-picture" permission for the site allows it, and when they start sharing a window or a screen (not a tab of the browser). A browser opens it after sharing only shortly after the click that shared; when it refuses, the call says so and points to More options.

**RTC-067 The person chooses when it opens by itself**
Never, only on switching tabs, only on sharing a window or a screen, or always, in Settings › General from More options, as Google Meet's settings offer them; always until the person chooses, as Google Meet does. The choice is kept in the browser, where the permission it depends on is.

**CAP-002 One floating window, through client-core**
A floating window is opened only through `platform/client-core` (`floating`), which copies the page's stylesheets and root attributes into it, so that what a module draws there looks as it does in the page; `pnpm check` (`scripts/capture.mjs`) refuses picture-in-picture calls anywhere else. A page has one at a time.

### 9.1 Initial settings

| Setting | Proposed value | Note |
| --- | --- | --- |
| Participants per room | 16 | A product limit to verify on the target hardware, not the engine's ceiling |
| Videos shown at once | 9 | Subscriptions to cameras and to screens are counted separately |
| Consumers per worker, for planning | About 500 until measured | mediasoup's rough figure; the largest default call needs 384 (RTC-032) |
| Recording | Off | Started by someone allowed to, or by an explicit organization flow |
| Anonymous joining | Off | The same as the platform's guest policy |
| Lifetime of a `JoinGrant` | 60 seconds | For setting up the bound session; not a lasting authorization for the call |
| Media authorization lease | At most 5 seconds | Pushed revocation with the lease behind it; tested with real failures |
| Publishing seats | 1 per account per call | Hand-over and listening on a second device are explicit modes |
| Grace period of an empty room | 30 seconds | Configurable per product; decided by the server alone |
| Ringing | 45 seconds | The invitation then expires; a missed call is recorded once |
| Speech requests at once, per deployment | 2 | Raised to what the speech service allows; its `Retry-After` always wins |
| Summaries at once, per deployment | 2 | The same, for the model service |
| Tasks waiting per organization and queue | 50 | Past it, new work is refused with a clear answer |
| Retries of a task | 5, with backoff from 30 seconds and jitter | Then `failed`, with the reason, and a person may retry it |
| Timeout of a transcription | Twice the length of the audio, at least 10 minutes | A longer recording is processed in chunks (RTC-045) |
| What is recorded | Separate audio tracks and the video tracks needed | Composition is scheduled on its own |

A lease is renewed by the trusted control plane and bound to the current policy. A `JoinGrant` that has expired or been used cannot set up another session. How long recordings are kept, storage quotas and whether transcription and minutes start by themselves are set explicitly by an administrator: nothing is kept forever or made public by default.

### 9.2 Environment variables

| Variable | Meaning |
| --- | --- |
| `WORKSPACE_RTC_PROVIDER` | The registered implementation, `mediasoup` by default |
| `WORKSPACE_RTC_MEDIA_URL` | The private address of the media service's control endpoint; unset, calls are not configured |
| `WORKSPACE_RTC_MEDIA_SECRET` | The secret the API and the media service authenticate each other with; a secret setting, sealed |
| `WORKSPACE_RTC_LISTEN_IP` | The address the media service binds |
| `WORKSPACE_RTC_ANNOUNCED_ADDRESS` | The address clients can reach |
| `WORKSPACE_RTC_PORTS` | A verified range such as `40000-40199`, or the first port of the WebRtcServer's ports, one pair per worker |
| `WORKSPACE_RTC_WORKERS` | How many mediasoup workers the media service runs, by default one per core |
| `WORKSPACE_RTC_TURN_URLS` | The verified STUN and TURN addresses |
| `WORKSPACE_RTC_TURN_SECRET` | The secret short-lived TURN credentials are made with; a secret setting, sealed |
| `WORKSPACE_RECORDING_URL` | The recorder service's address; unset, recording is not configured |
| `WORKSPACE_RECORDING_STORE` | Where artifacts are kept, when not in the deployment's `BlobStorage` |

Transcription and minutes have no variables of their own: their models are uses of the models module, set in Admin › Apps › AI models, and their concurrency is the queue of the connection they use ([design/models.md](design/models.md)). These are proposed names, declared in the modules' manifests; no third-party library reads them itself. The workspace's loader checks them and hands the values on through dependency injection or the internal protocol. Each optional service has its own start-up configuration, documented with its image (the media service's ports and announced address, the local speech service's model directory), and secrets are resolved only by the services entitled to them. The client never receives the internal RPC address, the TURN secret or a model key.

### 9.3 Baseline to verify

| Item | First acceptance target or method |
| --- | --- |
| Control requests | P95 confirmation within 1 second in a controlled test environment in one region, not counting the person's own waiting |
| Joining media | With devices allowed, a round trip of 100 ms or less and no waiting by a person: P95 first remote audio within 5 seconds |
| A short disconnect | In the stated network-switch scenarios: once reachable again, P95 usable media rebuilt within 10 seconds, with the state shown meanwhile |
| Revoking | After an authoritative revocation is committed, the server stops the subscriptions and publishing concerned within the 5-second target, also with a lost notice and a failed control plane |
| Capacity | 2, 4, 8 and 16 people; voice, video and screen; recording started and stopped. The hardware, bitrate, tracks and subscription policy are recorded |
| Restricted networks | Direct UDP blocked in turn: TURN over UDP, TCP and TLS verified, failures located; direct results never stand in for them |
| Phones | Time from the call starting to the ring on a locked phone, on iOS inside and outside mainland China and on Android with and without Google's messaging, measured and recorded |
| Recording | Tracks joining and leaving, pausing, network loss and failures: the timeline and the artifacts stay complete, and `partial` is visible |
| Waiting | Under load and with a service down or rate-limited: the state and position of every task shown and right, no task lost or run twice, the fair share between organizations held; P95 time from a recording being ready to its transcription starting, recorded |
| Speech recognition and minutes | Chinese, English and real mixed speech: character error rate for Chinese, word error rate for English, speaker attribution, error of time anchors, evidence for conclusions, and errors in owners and dates. Samples and thresholds are fixed in the first quality baseline, with the model and its parameters recorded |

These are targets still to verify. Before release the test environment, the samples and the way of counting are fixed; where a target is not met, the published capability or capacity is reduced or the cause repaired, and a target is never advertised as achieved. The quality of models is judged by people checking samples, not by requests that returned successfully.

## 10. Public API, MCP and events

| Kind | Capability ids | Handling |
| --- | --- | --- |
| Starting in Chat | `chat.call.start`, `chat.call.invite` | The conversation is checked, then the public RTC contract is called |
| Entering Meet | `meet.session.create`, `meet.session.join` | The meeting and the invitation are checked, then RTC is called |
| Calls | `rtc.call.get`, `rtc.call.join`, `rtc.call.leave`, `rtc.call.end` | The same execution identity and resource permissions |
| Host controls | `rtc.participant.admit`, `rtc.participant.remove`, `rtc.participant.restrict` | Authorized actions that change the media's running state |
| Recording | `recording.recording.start`, `recording.recording.stop`, `recording.recording.get`, `recording.recording.export` | Asynchronous tasks, with reading and exporting authorized apart |
| Transcription | `transcription.transcript.create`, `transcription.transcript.get`, `transcription.transcript.revise` | Returns a `JobRef` or a resource with versions |
| Minutes | `minutes.summary.generate`, `minutes.summary.get` | Returns the task and a reference to the authorized artifact |

A module chooses explicitly which capabilities it opens to MCP and automation, and never publishes its internal media methods by reflection. Capturing devices, the system's permission prompts and choosing a screen are done by the person on their own client, and an outside agent cannot get around them through MCP. A recording bot from a third party that joins as a participant does so as a visible, controlled subject with the matching permissions.

The business events are at least `rtc.call.created`, `rtc.call.active`, `rtc.call.ended`, `rtc.participant.admitted`, `recording.recording.ready`, `recording.recording.failed`, `transcription.transcript.ready` and `minutes.summary.ready`. Live track lists, volume, network statistics and other frequent states are not broadcast on the global business bus.

A flow that notifies outside or makes another module's resources declares the identity it runs as, the versions of its inputs and its idempotency key. The API, MCP and automation can all ask about the same task, and a client's timeout never starts a second identical recording or sends minutes twice.

## 11. Work packages and phases

They replace package M2 of the [roadmap](roadmap.md); M1 keeps Chat's text.

| Package | Delivers | Needs |
| --- | --- | --- |
| R1 Contracts and permissions | Models, schemas, roles and actions, settings, the modules' places | W4, W5, W6, W14 |
| R2 Calls and their interface | Direct and group calls, ringing, several devices, Meet, cards and the state machines; the interface that follows Google Meet; the phone part of the page | R1; M1 for calls in Chat; K2 for ringing |
| R3 Media and signaling | The optional media service, the client, the internal RPC, negotiation, ownership of objects, the epoch | R1; integrated with R2 |
| R4 Network and recovery | TURN, checks of the deployment, devices, disconnects and ICE restarts | R3 |
| R5 Recording and playback | The optional recorder service, separate tracks, the timeline, private storage and export, the recording queue | R3, R4, W7, W11, W14 |
| R6 Transcription and speakers | The provider through the models module and the transcription queue first; the optional local speech service on sherpa-onnx; revisions and time anchors; diarization of mixed audio | R5, W14, the models module (A1) |
| R7 Minutes and documents | Structured summaries through the models module, evidence, Docs and Markdown, protection of a person's edits, the minutes queue | R6, W14, the models module (A1), the public document commands (T1) |
| R8 Platform integration | Admin and the environment, the API, MCP and events, automation, regions | R1, W7, G9; joined by each module as it comes |
| R9 Quality and production | The matrices of browsers, networks and capacity, failures and recovery, the license inventory and the operations guide | R2 to R8, R10 |
| R10 Calls in native apps | The protocol published with its conformance kit, push for incoming calls on iOS and Android through the notifications module, the version an app names | R3, K1, K3 |

The first phase delivers direct and group calls, the basics of Meet, media and restricted networks, end to end, in the page. The second delivers recording, playback and the permissions on artifacts, and calls in the native apps. The third delivers transcription and minutes after the meeting and their links to the rest of the platform, and ends with production acceptance. All of this is in the scope of this document. Live captions, live minutes, calls across products, the telephone network and large cascades across regions get requirements and a scope of their own.

## 12. Acceptance scenarios

| Id | Scenario | What must be observed | Main requirements |
| --- | --- | --- | --- |
| RAT-01 | Only Chat and RTC are installed, or only Meet and RTC; then RTC is turned off | Each product runs by its real dependencies; with RTC off, text chat works, and the entries to calls match the server's state | RTC-001 RTC-002 RTC-004 RTC-006 |
| RAT-02 | Another RTC provider, such as one in Rust, or another provider of Chat's text is connected | The public contracts hold, interoperation with outside clients that is not declared is not claimed, and the boundary between the control plane and the media is clear | RTC-003 RTC-005 |
| RAT-03 | A direct call is placed, declined, cancelled and left to expire | Each invitation state is right, messages are not repeated, and nobody calls beyond their rights or learns another's state | RTC-007 RTC-014 |
| RAT-04 | In a group call one person declines, the starter leaves and the others go on | The call follows its stated policy, and who has joined and who is invited is accurate | RTC-008 RTC-017 |
| RAT-05 | A recurring meeting is held several times, and a guest enters by its link | The business meeting and each running session are separate, and the guest gets no Chat history and no access to linked files | RTC-009 RTC-015 RTC-026 |
| RAT-06 | Capture permission is refused, a device is switched or unplugged, a share is stopped | The degradation can be explained, tracks are closed correctly, and no agent gets around the local permission | RTC-010 RTC-011 |
| RAT-07 | A host mutes, removes or ends; a client forges turning its microphone back on | The server enforces the limits; leaving and ending for everyone are distinct; the forged act is refused | RTC-012 RTC-021 RTC-024 |
| RAT-08 | Two devices of one account answer at once, and a call is handed over | The publishing seat is consistent, the other devices stop ringing, and endpoints are not confused with the account | RTC-013 RTC-016 RTC-018 |
| RAT-09 | A create or end RPC times out, and events are delivered twice | The real result can be looked up, an old epoch does not act on a new room, and cards and artifacts are not repeated | RTC-018 RTC-019 RTC-020 |
| RAT-10 | A forged `userId`, `JoinGrant` or `endpointId`, or a subscription to another room's track | Every entry and every media object refuses acting across subjects, tenants and calls | RTC-021 RTC-023 RTC-024 |
| RAT-11 | A group member is removed, an organization is suspended, a revocation notice is lost | The change of admission reaches the media in progress, and publishing and subscribing stop within the lease | RTC-022 RTC-025 |
| RAT-12 | An ordinary participant asks to record, download, transcribe or share someone else's artifact | Each is refused as its own action, and service principals and the audit are right | RTC-027 RTC-028 |
| RAT-13 | Signaling is repeated, out of order, disconnected and oversized | Schema and rate limits hold, snapshots and versions recover correctly, and no media object is made twice | RTC-029 RTC-030 RTC-034 |
| RAT-14 | Chrome, Safari, iOS and others negotiate different video codecs and screen tracks | Calls are set up, or their degradation explained, by the real support matrix; Consumers resume once ready; an unsupported codec never pretends to work | RTC-030 RTC-031 RTC-053 |
| RAT-15 | 2, 4, 8 and 16 people, with recording and inference running | Capacity is limited by subscriptions and real resources, active speakers and bandwidth adaptation work, and heavy tasks do not bring calls down | RTC-032 RTC-036 RTC-051 |
| RAT-16 | Direct UDP is blocked, and TURN over TCP or TLS is on | Media gets through, or the failure is located; short-lived credentials and room permissions stay controlled | RTC-033 RTC-050 |
| RAT-17 | The signaling node restarts, a worker fails, the network switches | The business session can be followed, a new epoch and rebuilt media are made where needed, and the interruption is shown as it is | RTC-019 RTC-020 RTC-034 |
| RAT-18 | End-to-end encryption is configured and server recording is requested | The compatibility check refuses what cannot be done, and transport encryption is not labeled end-to-end | RTC-035 RTC-037 |
| RAT-19 | Recording is started twice, someone joins later, an arbitrary RTP exit is attempted | There is one recording and its state is visible, the illegal exit is refused, and the recorder receives tracks once it is ready | RTC-037 RTC-038 |
| RAT-20 | Muting, joining and leaving, media rebuilt, a segment interrupted | Separate tracks and one timeline keep sources, gaps and epochs, and the state is accurate | RTC-039 RTC-040 |
| RAT-21 | An upload finished but muxing failed, or only some segments are valid | Nothing is `ready`; `partial` and `failed` are distinct; whether transcription follows is decided by configuration | RTC-040 RTC-048 |
| RAT-22 | Objects are fetched directly, an old playback address, range and history requests, export | Every path is limited by the current resource and action, and without Drive or Office the declared artifacts are still delivered | RTC-041 RTC-042 RTC-027 |
| RAT-23 | The speech recognition provider is missing, a task is retried, Chinese and English are mixed, a long recording | Readiness is explained, segments are not repeated, and the original language and time anchors are kept | RTC-043 RTC-045 RTC-048 |
| RAT-24 | Several people share a microphone, speech overlaps, a person corrects the speaker | The source device and the real identity stay apart, unknown attribution is not forged, and revisions can be traced | RTC-016 RTC-044 RTC-045 |
| RAT-25 | Minutes where the owner is not named, the due date is relative, or the source contains malicious instructions | Empty values and "to be confirmed" are kept, dates are read in the meeting's context, evidence can be played, and no instruction is carried out | RTC-028 RTC-046 RTC-048 |
| RAT-26 | A person edits the minutes and then generates them again, revises the transcript or opens old evidence | The person's edits are not overwritten, citations are bound to their versions, and without Office an authorized text is still delivered | RTC-045 RTC-047 |
| RAT-27 | Repeated business events start the artifact flow or send notifications | Every step is idempotent with a clear state, a partial failure retries only what it concerns, and the call and saved recordings are unaffected | RTC-006 RTC-014 RTC-018 RTC-048 |
| RAT-28 | An organization's policy or the environment changes, or a recording or model service in a forbidden region is called | Scopes and locks of configuration hold, and media, models and storage never get around the region limits | RTC-049 RTC-050 |
| RAT-29 | Several nodes are full, an upgrade drains, the authorization service fails, quality alerts fire | Capacity is bounded, leases expire under control, the state can be diagnosed, and real performance is recorded against the baseline | RTC-025 RTC-036 RTC-051 RTC-052 RTC-053 |
| RAT-30 | A backup is restored, retained artifacts are deleted, dependencies are upgraded | References stay consistent, temporary and derived resources follow the rules, and the runtimes and the license inventory can be traced | RTC-042 RTC-054 |
| RAT-31 | A phone with the app closed is called: iOS outside mainland China, iOS inside it, Android with Google's messaging and without it | iOS rings through CallKit after a VoIP push, or in mainland China through a time-sensitive notification; Android shows its call screen, through the phone maker's push where Google's is missing; answering on one device stops the others, and a cancelled call stops ringing | RTC-013 RTC-056 |
| RAT-32 | An app built on protocol version N joins a call with the page, and the server adds version N+1 | Both work and the app on N is still served; an unknown message is refused with a stated error, never guessed at; the conformance kit of N passes | RTC-029 RTC-055 |
| RAT-33 | The default client's calls are compared with Google Meet and with calls in Google Chat | The screen before joining, the grid, the control bar and the side panels follow the values measured in ui/meet.md, and what is not built is disabled with the reason | RTC-057 |
| RAT-34 | The page on a phone: joining, turning the phone, switching cameras, the browser going to the background and coming back | The phone part is used; what the browser stops in the background is shown as it is; returning resumes or rejoins without a second participant | RTC-013 RTC-058 |
| RAT-35 | A fresh install with Meet chosen, on the single machine of the light tier | The main `pnpm install` downloads no media worker, FFmpeg or model; with the optional services chosen and started by their compose profiles, and an outside model, a call of four is recorded, transcribed and summarized; with a service missing, the capability that needs it says which, and the rest works | RTC-043 RTC-059 RTC-061 |
| RAT-36 | Installs with Chat without RTC, Meet with RTC, and RTC without recording | Each combination installs and runs; a feature left out has no entries and no capabilities, and what would need it says so | RTC-001 RTC-060 |
| RAT-37 | The speech service is switched from an outside one to the local one and back; then it goes down, and then answers 429 with `Retry-After` | Switching is configuration only; while it is down, tasks wait as `waiting` and the circuit opens; `Retry-After` is honored; when it is back, every task finishes once and none is lost | RTC-043 RTC-061 RTC-062 |
| RAT-38 | One organization queues twenty long recordings, another one short one; then a queue reaches its limit | The short one is not held behind the twenty; past the limit, new work is refused with a clear answer and nothing queued is dropped; positions shown are right | RTC-062 |
| RAT-39 | A task is cancelled while it waits; the worker is restarted with tasks waiting and running | The cancelled task never runs; after the restart, waiting tasks keep their order and running ones are retried without making their artifact twice | RTC-018 RTC-048 RTC-062 |
| RAT-40 | A person in a meeting opens a Doc in the same tab, acts on the call from the dock, opens the meeting in a second tab and another meeting in the same tab, comes back, and leaves from the dock (RTC-063, CAP-003; [`meet-stays.spec.ts`](../tests/meet-stays.spec.ts)) | The others still see the person in the call and hear them, and the person hears them; the hand and the microphone change from the dock; the second tab and the other meeting do not join; Back to meeting shows the call with the hand and captions as they were; Leave leaves it; a reload joins once |
| RAT-41 | In a meeting the person opens picture-in-picture from More options, raises and lowers the hand and turns captions and the microphone on from it, goes Back to tab, closes it, shares a screen with "Always" chosen, chooses "Never" and reloads, and leaves from it (RTC-064 to RTC-067, CAP-002; [`meet-floating.spec.ts`](../tests/meet-floating.spec.ts)) | The window shows the meeting and its people; each control acts on the call and the call's bar and the other person see it; Back to tab and closing leave the person in the call; sharing opens it by itself with what is presented; the choice is kept; Leave leaves and closes it |

Acceptance includes browsers and real phones, different networks, real long meetings, fault injection and tests of the authorization interfaces. A demo that runs on one machine is not a commercial delivery, and every published scope of support rests on test results and a matrix with versions.

## 13. When the delivery is complete

1. Each of the 62 requirements has an owner in the implementation, and each of the 39 scenarios and 10 work packages has its evidence.
2. Chat, Meet and RTC can be installed in any combination their dependencies allow, and text chat depends neither on AG-UI nor on the media.
3. Admission, signaling and access to media use the platform's permissions, and revocation reaches media that is connected.
4. Recordings have separate tracks, a timeline, controlled storage and accurate states; transcripts and minutes can be traced to their sources.
5. Minutes can use another model, protect a person's edits, and reach other modules only through authorized flows.
6. Deployment, networks, browsers, native apps, capacity, queues, failures, regions and recovery have explicit support matrices and an operations guide.
7. The main install carries no heavy engine, and every heavy capability works with an outside service.

## 14. References

Outside documents settle what the underlying parts can do and where their limits are. The division into modules, the state machines, the actions, the defaults and the phases are this document's own design. The versions of mediasoup, mediasoup-client, libmediasoupclient and the worker, and of sherpa-onnx and its models, are pinned in the optional services and the implementation; no compatibility with every version is claimed by pointing at "latest".

- mediasoup v3: https://mediasoup.org/documentation/v3/
- Installing mediasoup, and its prebuilt worker: https://mediasoup.org/documentation/v3/mediasoup/installation/
- Signaling, and RTP to an outside recorder: https://mediasoup.org/documentation/v3/communication-between-client-and-server/
- Media objects and transports: https://mediasoup.org/documentation/v3/mediasoup/api/
- Scaling, Routers and workers: https://mediasoup.org/documentation/v3/scalability/
- mediasoup's ISC license: https://mediasoup.org/license/
- The mediasoup crate, for a later Rust provider: https://docs.rs/mediasoup/latest/mediasoup/
- libmediasoupclient: https://github.com/versatica/libmediasoupclient
- sherpa-onnx: https://github.com/k2-fsa/sherpa-onnx
- coturn: https://github.com/coturn/coturn
- FFmpeg's licenses as built: https://ffmpeg.org/legal.html
- faster-whisper: https://github.com/SYSTRAN/faster-whisper
- FunASR: https://github.com/modelscope/FunASR
- pyannote.audio: https://github.com/pyannote/pyannote-audio
- PushKit: https://developer.apple.com/documentation/pushkit
- CallKit: https://developer.apple.com/documentation/callkit
- Android's ConnectionService: https://developer.android.com/reference/android/telecom/ConnectionService
