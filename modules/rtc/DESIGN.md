# Calls design

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

R3 adds signaling and the media service's client, below. R4 adds TURN, the checks of a deployment and recovery, after R8.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

R2 registers its authoritative call memberships, device ownership and media bindings on `RTC_PERMISSIONS`. Each lookup uses the verified session. The shared idempotency repository records a grant’s random identifier through expiry, so only one API process can accept it.

## R2 invitation and device scenarios

- **RAT-03.** A direct invitation rings only the person named by its origin. Declining, cancellation by the starter, and expiry each close the offer once. Reading another user's invitations or an invitation from a different workspace reveals no call.
- **RAT-04.** Declining a group invitation affects that invitee. The remaining participants continue after the starter leaves unless the call's policy says to end it.
- **RAT-08.** Concurrent answers from two devices of one person claim at most one publishing seat. Both stop ringing. A second device can listen, or take over the publishing seat explicitly. Reconnecting the same endpoint keeps the same participant.

RTC evaluates the originating module's current admission decision before joining. A direct call has its two people and nobody else. A group call admits whoever its origin admits at that moment, rung or not: for a conversation its members, also one added after the call began; an origin that admits only the people called, as Meet's own calls do, refuses the others in its rule. On PostgreSQL a call's transaction that asks its origin names its organization when it begins, so Chat's part of that organization is locked, shared, from its first statement: a change of a conversation's members asked for after the transaction began waits for it, which answers by the members it began with, and other organizations' Chat goes on ([decision 0068](../../docs/decisions/0068-chat-locks-per-organization-taken-at-start.md)). A meeting or conversation retains its business ID when a call ends. Each new session has a separate call ID. Device joins and answers can return one-use grant material. These results are excluded from reusable command receipts.

The last device leaving an active room starts a 30-second grace period. An instant meeting opened with `openImmediately` starts that same timer at creation until someone joins. Scheduled meetings keep their usual first-join behavior. A return within that period clears the stored deadline. The RTC sweep ends a room still empty at the deadline, including after a process restart. Migration 122 recovers the deadline for already-empty rooms.

A grant for a versioned endpoint carries its connection epoch. Reconnecting or handing the publishing seat to a second device changes that epoch. The permission service reads the current endpoint mode and connection epoch before accepting a grant. A listening device can subscribe. The origin supplies the current role for moderation.

## Large rooms (RTC-016, RTC-025, RTC-032)

Within the admission transaction, count distinct participants with non-left endpoints. Look up just the joining person's devices for handover. Group devices once when projecting the full roster. Each media request reads the caller's objects and a session snapshot includes other participants' producers. Policy changes, removal and lease renewal still check the whole call. An admission alone can wait for the next signaling pass, which already reads the call revision. The media service indexes objects by endpoint so creating a subscription and expiring a device do not scan the entire audience.

An admitted meeting participant can request `stage: true` on `rtc.call.get`. The database selects the first default room size plus one admitted participant for polling detection, the caller, admitted agents, raised hands, active or paused publishers, and waiting participants. The service applies the same waiting-room visibility rules as the full snapshot. This is a projection, so callers needing a count or a complete roster omit the flag. Ordinary calls and completed meetings retain their previous behavior. New consumers keep the producer source for subscription limits. Older rows still resolve the source from their producer.

The [large-room drills](../../tests/perf/meet-media-room.md#large-room-drills) distinguish a signed-in session, an allocated consumer and a receiver decoding packets. Each room has a single placement per epoch.

## R3: media and signaling

Contracts: [`call-signaling.ts`](../../platform/core/src/call-signaling.ts), what a device and the workspace say to each other, and [`media-service.ts`](../../platform/core/src/media-service.ts), what the workspace and a media service say to each other. Both are in the core because two packages speak each without importing one another.

```mermaid
flowchart LR
  P["Page or app"] -->|"rtc.call.join over HTTP: endpoint, grant"| C["call-service.ts"]
  P <-->|"signaling WebSocket"| G["signaling.ts"]
  G --> M["media.ts"]
  C -->|"after commit"| M
  M -->|"rows: intent, confirmed"| D[("rtc_room_bindings, rtc_media_objects")]
  M -->|"signed RPC, never in a transaction"| S["Media service"]
  S -->|"events.read"| M
  P <-->|"WebRTC media"| S
```

### The database is the authority

`rtc_room_bindings` has one row per call: the provider, the node and its start, the room's handle, the media epoch, the call's media version and the operation that places or closes the room. `rtc_media_objects` has one row per transport, producer and consumer, under its endpoint, epoch and operation (migration 123). Ids given to clients are these rows' ids; the service's handles never leave the server (RTC-015).

Every act is three steps, because a transaction holds the database's one writer and must not wait for a network: record the intent (`placing`, `pending`), ask the service, record what it answered (`ready`, `active`). What changed in between is seen in the third step, and what the service made for nothing is closed again. A request that got no answer is not taken for failed: `media-client.ts` asks `operation.get` what became of it, and sends it again under the same operation only when it never arrived (RTC-020).

An object ends by being marked `closing` first, at which moment nobody is shown it or may use it, and is then closed at the service and marked `closed`. `reconcile` does this from the rows alone, so it can be done again by any process after any failure. It runs when an `rtc.*` event commits and on a sweep every five seconds, and ends what the call no longer allows: an endpoint that left, a participant removed, a device that handed its publishing seat over, a source a host stopped, a source the rules no longer let that role publish, an intent nobody confirmed within 30 seconds, and the room of a call that is over (RTC-021, RTC-025).

### The media epoch

`rtc_calls.media_epoch` rises each time the call's room is placed. A room that is lost, because the service said `room.lost`, answered that it has no such room, or started again, moves the call to the next epoch in one transaction with the event `rtc.call.media`: every object of the old epoch is closed, and the new room is made, which closes the old one at the service if it still has it. A request of an older epoch is refused by the gateway (`stale_epoch`) and by the service; a grant names its epoch and opens nothing under another (RTC-019).

### Cluster placement (RTC-019, RTC-020, RTC-025, RTC-051)

With `rtc.mediaCluster`, the API injects the OWS roster and pinned RPC transport through `RTC_MEDIA_NODES`. The agent forwards the signed media protocol to one local SFU. The control listener verifies the caller's cluster certificate. The workspace checks both the agent's node identity and the SFU's signed answer. Neither the browser nor the media node receives database credentials.

Overlapping negotiations share one in-flight roster lookup. The next lookup reads membership again so a drain or removal takes effect. Device renewals for each machine are split by serialized UTF-8 request size, including the envelope. Even a single large room may span requests because each renewal extends only the named devices. The API advances the binding deadline only when all its batches succeeded and the SFU still has that epoch. Persistence updates only the two lease timestamps on ready bindings matching the workspace, call, epoch and placement operation. PostgreSQL updates those rooms in one statement. SQLite reuses a conditional update in one transaction. The reconnection sweep visits only rooms with overdue devices, and rechecks each device in its call transaction. Agent renewals retain their own shorter deadline. The [cluster drills](../../tests/perf/meet-cluster.md) exercise the signed path and recovery.

For a new binding the scheduler probes active machines outside the transaction. A matching protocol, lease enforcement and spare consumer capacity are required. It ranks the candidates by consumer utilization, rooms and reported CPU. The first transaction stores the OWS node ID in the placement intent. Other processes follow that ID for every operation, including retries, exits and entries. Each node has an independent event cursor, boot ID and lease batch. Events must match the bound node and epoch. A lost room starts a new epoch. When a binding expires and the owner no longer answers, a sweep can place the call elsewhere. Healthy nodes continue renewing while another times out.

A configured origin can use the least loaded eligible edge in its group. A lone edge cannot own a call. Without a matching edge the origin keeps both directions. The existing private binding records both node IDs and boot IDs. Each API can reconstruct the same pair. A receive transport has a private routing prefix that the API removes for RPC and restores on events and operation recovery. Both SFUs must renew the same epoch. A restart on either side invalidates it.

The two services exchange SRTP offers via the authenticated control plane. The first request for a track creates one native pipe consumer and an edge producer with the original ID. The edge handles later subscriptions directly. A relay stays reserved until its source closes or expires. No client can nominate a peer. Exits, entries and publishing transports stay on the origin. This design moves subscription work to a single edge. It does not spread a room's receivers among multiple edges.

### The signaling gateway

`signaling.ts` accepts the WebSocket at `/workspace-api/rtc/signaling`.

| Check | Where | Refusal |
| --- | --- | --- |
| Who is calling | The connection's cookie or bearer token, when it is accepted; a page of another site is refused | `unauthenticated`, `forbidden`, as a `closed` message |
| The session | `session.open` consumes the join grant: signed, for this caller, call, endpoint, policy revision, media epoch and connection epoch, once | `unauthenticated`, `forbidden` |
| The subject of a request | The session's call and endpoint, whatever the message names | `forbidden` |
| Size | 64 KiB a message | Close 1009 |
| Rate | A token bucket per connection, `rtc.signalingBurst` and `rtc.signalingPerSecond`; a client that keeps on is cut off | `rate_limited`, then close 1008 |
| Shape | A schema for the envelope and for every method; the version; the method's name | `invalid_message`, `unsupported_version`, `unknown_method` |
| Repetition | A `requestId` seen before is answered with its first answer; an `operationId` answers the object it made | The same answer |
| Epoch and connection | The call's media epoch; the endpoint's connection epoch, which a newer join raises | `stale_epoch`, `stale_session` |
| Action | The caller's membership and the action, by `RTC_PERMISSIONS`, on every request | `forbidden` |
| Ownership | The object named is of this call and epoch and, except for subscribing, of this endpoint; subscribing asks the receiver's right and the publisher's state | `not_found`, `forbidden` |
| Order | A producer needs a connected sending transport; a consumer is made paused and resumed once its receiving transport is connected | `out_of_order` |

Requests of one connection run one after another. What changes reaches the sessions from the database: a watcher per call reads the call's media version and tells each session what changed since the version it has, at once for a change this process made and within a second for another's. The same look ends the session of an endpoint that left, was removed or was superseded. A connection that drops closes no media; the device joins again with its endpoint and opens with `resume`, and a page that was loaded again opens without it and has its earlier objects closed (RTC-034).

### What a host stopped

`rtc.participant.restrict` marks the source stopped, and `reconcile` closes its producer: the track is gone, not paused, so no handle can resume it. Turning it on again is the participant's own `producer.create` from their own device. It clears the stop only where the call's rules let their role publish that kind, and is refused with `stopped` otherwise. There is no act by which anyone else turns a microphone on (RTC-012).

### The internal RPC's security

The media service answers only requests signed with `rtc.mediaSecret`: HMAC-SHA-256 over the method, a timestamp it accepts for 60 seconds, a nonce it accepts once, and the body's hash. The workspace believes only answers signed with the same secret over its request's nonce. The service's address, the secret and its handles are never part of an answer to a client. Both sides refuse a secret shorter than 32 bytes. The service's own checks are in [its README](../../services/media/README.md#protocol).

### Settings

| Setting | Default | Source |
| --- | --- | --- |
| `rtc.mediaUrl`, `rtc.mediaSecret` | None: calls have no media | The deployment's |
| `rtc.mediaTimeoutSeconds` | 5 | Ours, not taken from a published default, to be confirmed under load in R9: the requirements ask for control requests confirmed within one second at the 95th percentile (section 9.3) |
| `rtc.signalingBurst`, `rtc.signalingPerSecond` | 120, 20 | Ours, from the arithmetic of a join in a call of sixteen: about sixty requests at once |

### Left for the packages that follow

- R4: built, [below](#r4-network-and-recovery).
- R5: built. The controlled exit of a track to a recorder is `exits` in `server/media.ts`, provided as `CALL_EXITS` (platform/server-core/src/call-exits.ts) to the recording module: the call's tracks at its current epoch, and `exit.create`, `exit.resume`, `exit.close` and `lease.renew` at the media service by the workspace's own track ids. Exits are not rows here: they live within their producer and their room, and the recording module keeps their intent and operations ([its design](../recording/DESIGN.md#r5-recording-and-playback)).
- R9: capacity measured on the target hardware, simulcast under sustained load and active speakers.
- R10: [versioned native conformance fixtures](../../docs/protocols/rtc/README.md), current and previous signaling on the same running call, and native incoming-call reconciliation.

## R8: calls as a part of the platform

What makes calls a module like the others: what it declares, what it says about itself, what an organization and a deployment set, where its media may go, and what turning it off means.

| Part | File | Does |
| --- | --- | --- |
| The provider | `server/providers.ts` | The media providers calls can be bound to (`rtc.provider`), each with the workspace's signaling and media protocols, what it carries, where it runs (a media service of its own, never the API, RTC-003) and the outside clients that can join its calls: none. A call card in a conversation whose text Matrix carries does not let Matrix clients join (RTC-005). Another engine, Rust or other, is another service speaking the same media protocol at the configured address: `node.describe` says what it is, and nothing else changes (RAT-02) |
| What calls can do | `server/status.ts` | `rtc.service.get`, everyone's, on every channel: the provider, whether a call joined now carries media and why not, whether STUN and TURN are set and whether devices get them (not yet: R4), the organization's defaults. Read from the settings and the policy only. `rtc.deployment.check`, administration: asks the media service to describe itself, signed, and checks the grant key, the region and the STUN and TURN addresses, each check `ok`, `degraded` or `failed` with whether it changes only what people get (`display`) or stops work (`business`), as Reporting › Operations does. Neither answers an address or a secret |
| Where the media is computed | `server/residency.ts` | `rtc.mediaRegion` declares the media service's region. Every join that would place a room asks the region module's check for `process` there first, in the API; a refusal is audited by the region module, and the call goes on without media, `media.state` `not_configured` with the reason, no grant, no room. A service whose region nobody declared does not meet a policy that limits processing (RTC-050). The media service is declared as a provider, so that the operations view and a move's plan see it |
| Turned off | `server/index.ts` | Where the organization turned the module off (`workspace.module.turn`), the registry refuses `rtc.*` itself; the calls port refuses `start`, `join` and `answer`, which Chat and Meet reach without going through rtc's capabilities, and answers `available()`, which Meet gives as the availability of what holds a meeting (RAT-01) |
| Defaults | `server/settings.ts`, `server/index.ts` | `rtc.screenSharing`, the organization's: who may share a screen in a call that starts, unless its origin says otherwise. A call that runs keeps its rules |
| Flows | none of its own | Every `rtc.*` event is a starter and every capability on the `automation` channel a step, as for any module; `rtc.deployment.check` is not one |
| Chat's calls turned off | `modules/chat/server` | Chat gives the calls port's `available()` as the availability of `chat.call.start` and as each conversation's `may.call`, refused `callsOff` with the reason; its page shows the call button disabled with it (RAT-01) |
| A recording's region | `modules/recording/server/residency.ts` | A recording is refused, with the reason and audited, where the organization's residency policy does not allow the recorder's region (`recording.recorderRegion`) or this deployment's store, as the media's region is held here (RAT-28) |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `rtc.provider` | The deployment's | `mediasoup` | The only provider registered |
| `rtc.mediaRegion` | The deployment's | None: undeclared | RTC-050, RTC-061 |
| `rtc.screenSharing` | The organization's | `everyone` | Google Meet's default: everyone in a call may present unless host management says otherwise |

The media service's own start-up variables (its listening address, announced address, ports and workers, section 9.2) are its own, read by `services/media`, and not settings of the workspace.

## R4: network and recovery

What keeps a call going when the network does not, and stops it when the workspace no longer allows it (RTC-019, RTC-020, RTC-022, RTC-025, RTC-033, RTC-034, RTC-050).

| Part | File | Does |
| --- | --- | --- |
| TURN for devices | `server/turn.ts` | `rtc.turnUrls` as RFC 7064 and 7065 write them. A join that answers a grant answers `iceServers`: the STUN addresses as they are, and the TURN addresses with a credential by the REST API for TURN services (draft-uberti-behave-turn-rest-00, section 2.2; coturn's `use-auth-secret`): the username is the expiry and the endpoint's id, never the person, and the password the HMAC-SHA-1 of it with `rtc.turnSecret`. It lasts `rtc.turnCredentialSeconds`, a day as the draft recommends. `transport.restartIce` answers a credential made then, so that a call longer than one still reaches a relay. A credential lets a device use the relay and nothing else: being in the call is the grant's |
| The probe | `server/probe.ts` | The workspace's own small STUN and TURN client on node:dgram, node:net and node:tls: a Binding request to a STUN address; to a TURN address an Allocate that must be challenged, then one with a credential made as a device's is, then a Refresh that gives the allocation back. It says at which step an address stopped: its name, the connection, the answer, the credentials (including a TURN server that relays for anyone), the relay |
| The checks | `server/status.ts` | `rtc.deployment.check` adds `network` (the addresses and ports the media service announces, a private address said to be one), `lease` (whether the service says it enforces the lease) and `relay` (every address probed, within `rtc.mediaTimeoutSeconds`). `turn` now says whether TURN is reachable over TCP or TLS, not only UDP. `rtc.service.get` says that devices are given the servers |
| The lease | `server/media.ts`, `server/index.ts`, `services/media/registry.ts` | A room is made with `leaseSeconds` (`rtc.mediaLeaseSeconds`, the baseline's 5 seconds, section 9.1). The service gives each endpoint a lease from its first transport and ends everything of an endpoint whose lease runs out, reporting its transports closed with `lease_expired`. The workspace renews, in one `lease.renew` for every call with media, three times a lease, the endpoints `authorize` lets go on; a room the service no longer holds at that epoch is placed again |
| Admission again | `server/call-service.ts` | `authorize` asks the call's origin again and, where the organization module is installed, whether the person is still an active member. Whoever is denied or suspended is removed from the call there, with `rtc.participant.removed`, so the media closes as a removal's does even when the origin's notice (`revisit`) was lost. A call of an organization that turned calls off is not renewed at all |
| Reconnecting | `server/signaling.ts`, `server/call-service.ts` | A signaling connection that drops without `session.leave`, while the server runs, makes its endpoint `reconnecting`, raises the call's revision and publishes `rtc.endpoint.changed`. Media is not closed. Joining again with the endpoint makes it `connected`; staying away for `rtc.reconnectGraceSeconds` (30, `CALL_DEFAULTS`) makes it leave as leaving would, and its participant with it when it was their last device |
| ICE restarts | `modules/meet/client/call/session.ts`, `device.ts` | The page restarts ICE on the same transport when its connection fails, or stays disconnected for two seconds, and takes the fresh TURN credentials with `updateIceServers`. A restart that does not connect within ten seconds, a third one within a minute, or a device that cannot restart sets everything up anew as R3 did |
| Devices | `modules/meet/client/call/local.ts`, `Room.tsx` | The microphone and the camera are chosen in the call from the settings half beside them, the speakers where the browser lets a page choose them. The chosen device replaces the track in the same producer; one that cannot be opened turns the source off and says why. The lobby offers the speakers between the microphone and the camera, as Google Meet's does, disabled with the reason where the browser has no `setSinkId` |
| The checks in Admin | `modules/admin/client/calls.tsx` | Each check of Admin › Apps › Calls is named (`admin.calls.check.<id>`: `network` is "Media ports", `lease` "Media authorization lease", `relay` "TURN relays") with a line under its name that says what it looks at (`admin.calls.checkHelp.<id>`), in English and Chinese. A check a newer server adds shows its id until it is named |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `rtc.turnCredentialSeconds` | The deployment's | 86400 | draft-uberti-behave-turn-rest-00, section 2.2 |
| `rtc.mediaLeaseSeconds` | The deployment's | 5 | The requirements' baseline, section 9.1 |
| `rtc.reconnectGraceSeconds` | The deployment's | 30 | `CALL_DEFAULTS.reconnectGraceSeconds` (RTC-034) |

### Left for the packages that follow

- R5: built, above: a recorder's exits are leased as a device's media is, under the recorder session's own name.
- R9: the two waits of an ICE restart and the renewal's cost measured under load; the share of TURN measured (RTC-052).

## MA1: the agent in a call

What makes a Workspace Agent a participant of its own ([the agent as a call participant](../../docs/design/agent-host.md), sections 2, 4 and 8; AGH-100, AGH-103 to AGH-105, AGH-302, AGH-305). RTC keeps the agent's place and moves no audio yet; who may appoint is the place's module's, and the appointment itself is the delegations'.

| Part | File | Does |
| --- | --- | --- |
| The participant and the endpoint | `server/agent.ts`, `server/repository.ts` | `CALL_AGENTS.join` makes a participant whose user is the agent's account, `kind: "agent"` with whose agent it is and its face, co-host for a hosting agent, and an endpoint of the client kind `agent` in the mode `publish`. One row per appointment (`rtc_call_agents`, migration 330) names both, the agent's state and whether a host took over. Joining twice joins once; a second hosting agent is a `conflict`; a meeting that is full refuses the agent as it would a person. Without a media service the join is `not_configured` with the reason (AGH-105) |
| What a join never does | `server/call-service.ts` | A join takes `clientKinds`, checked in the service too, so no device and no program is an `agent` endpoint; nobody joins with the agent's endpoint, and a join in the agent account's name makes or revives nothing. The call's origin is not asked about an agent, at a join, at the lease's look or when the origin says its rules changed: its standing is its appointment's |
| Whose authority | `server/call-service.ts` | A host act and a read whose actor names an agent are answered by the agent's own participant where it is admitted to this call and is its actor's; in any other call the agent's call is its person's, as before. An agent moderates neither itself nor is it admitted or denied; a host removes it though it is a co-host, and that removal is its stop: its part ends at once and its appointment is ended with `removed` |
| The voice session | `server/voice-session.ts` | One per call an agent is in (`rtc_voice_sessions`, migration 330), a source of the keeper of kept connections with a lease of its own (`rtc.voiceLeaseSeconds`, renewed three times a lease). The holding takes the session under its lease's fence, which makes the agents' endpoints `connected`; a later holder's fence is greater, and a holding that finds one writes nothing. At every renewal it reads the session, the call and, where a module provides them, the appointments in force again, and an agent whose appointment ended leaves. It renews the agents' media lease every second. The session is kept while any registered need wants it (`CALL_VOICE_SESSIONS.need`): the agents in the call are RTC's own, and captions a person turned on will be another (MA2). The needs are asked outside any transaction at each renewal, when an agent leaves and on the sweep, and the session ends when none says yes; a need that fails counts as yes. A need that became true asks for the session with `wake`, which a session ending at that moment sees by its row's time. The parts that hear and run the agent (MA2, MA3) register on `CALL_VOICE_SESSIONS` |
| Reconnecting and the takeover | `server/voice-session.ts`, `server/index.ts` | Every process sweeps the open sessions three times a lease: a held session whose lease no process holds is `lost` and its agents' endpoints `reconnecting` (`rtc.endpoint.changed`, `holder_lost`); the next holding makes them `connected` (`held`). The participant, the endpoint and the appointment's row are the same throughout. A worker that stops cleanly says `lost` itself. An agent's endpoint is exempt from `rtc.reconnectGraceSeconds`: it has no signaling connection to come back |
| The stop and the hold | `server/agent.ts`, `server/media.ts` | `leave` writes the rows and then closes the endpoint at the media service (`endpoint.close`) from the calling process; `hold` writes the hold, which the next read of anyone sees. Neither waits for a worker (AGH-302). Out of reach, the media service ends the endpoint itself: the holder renews it under `agents` for three seconds, the service holds it to that whatever is asked, and the call's own renewal never names it |
| An empty call | `server/call-service.ts` | People keep a call open; an agent's endpoint does not. A call left by its last person ends after its ordinary empty time, and its agents leave with it |
| What devices are told | `server/signaling.ts`, `server/media.ts` | The watcher reads the agents of its call with the call's state and sends each session a `live` message with every agent state it was not told (`agent.state`): a hint read from the rows, so it reaches the sessions of every machine within a look. A hold raises the call's revision too, so a client that knows no live message reads the call again |
| Attendance | `server/attendance.ts` | The report lists agents under `agents`, apart from `attendees`, and counts only people toward the two a report needs |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `rtc.voiceLeaseSeconds` | The deployment's, read at start | 6, from 3 to 7 | Ours, sized for AGH-305: a takeover takes a lease and a renewal at the worst, 8 seconds, and 7 keeps it under 10 |

### What it costs

Each call an agent is in is one write to `cluster_leases` per renewal, every 2 seconds at the default, by the worker that holds it, and one request to the media service per second; each process reads the open sessions and their leases three times a lease. A hundred such calls are 50 small writes a second, on SQLite through its single writer.

### Left for the packages that follow

- MA2: the call voice service (`rtc.callVoiceUrl`), its client and stream, exits for what is heard, the listening state and captions. `CALL_AGENTS.join` will refuse where that service is missing, as the design says; today it asks for the media service alone, and `listening`, `captions`, `say`, `clear` and `captionsAfter` are refused with the reason. A hold will also clear the voice there (`voice.clear` with `hold`).
- MA3: the entry for the agent's voice, which belongs to the agent's endpoint and so falls under its three-second lease, and the loop's session with its acting context.

## MA2: hearing a call

How a call is heard, for the captions a person reads for themselves and, in the step that follows, for an agent that hears the room ([the agent as a call participant](../../docs/design/agent-host.md), sections 2 to 4 and 7; AGH-111 to AGH-114, AGH-304). RTC moves the audio and keeps who hears; it calls no model. The transcription module's part recognizes what is heard (`CALL_VOICE_SESSIONS.hearing`), and Meet offers the capabilities.

| Part | File | Does |
| --- | --- | --- |
| The call voice service's client | `server/call-voice-client.ts` | The signed RPC of `platform/core/src/call-voice-service.ts`, as `media-client.ts` is for the media service, and the session's stream: a WebSocket opened with the holding's fence, signed as `session.stream` over the session's id and the fence, with a `ping` a second, ended here too when nothing came for three seconds. What comes on it is read as the service reads what it is sent: a frame that does not read, or a message only the workspace says, ends it |
| Hearing | `server/hearing.ts` | Carried by the holding of the call's voice session (`carry`), and only while it is needed (`needed`): someone admitted reads captions, or an agent hears the room. Then each person's microphone, never an agent's, goes from the media service through an exit to an address the call voice service answers, used only where `rtc.callVoiceAddresses` allows it and with SRTP off the media service's host; the exit is resumed once the service listens. Frames are handed to the recognition part by participant. A track is heard as Opus or as PCM, as the part asks (`hearIn`), and as PCM where the service says its sender writes no level (`no_level`). Once nothing needs it, the exits and the service's session are closed within a second |
| Whether it may begin | `server/hearing.ts` (`admit`) | A call that is not heard begins to be heard only where it can be for all its microphones: a recognition part, a call voice service and a media service, room at the call voice service (`node.describe`'s capacity) and at the speech model's connection (the part's `ready`). Otherwise the act is refused with the reason, and nothing is thinned out (AGH-304) |
| Captions | `server/captions.ts` | Who reads them (`rtc_caption_readers`, migration 332), the final captions with their place in the call (`rtc_captions`, 333), kept under the fence of the holding that made them and forgotten when the call ends, by the sweep that looks at the voice sessions. A caption is a live message, never an event: it goes on the bus between machines to every process, and signaling sends it to the sessions of those who read captions, as the last look read them; a change of readers makes signaling look at once. `CALL_AGENTS.captions` and `captionsAfter` are these, with nothing said before the reader's admission (AGH-011) |
| The session's hooks | `server/voice-session.ts`, `server/index.ts` | Hearing is a need of MA1's session (`rtc.hearing`, through `CALL_VOICE_SESSIONS.need`), so a session with no agent goes on while someone reads captions, and turning captions on asks for the session with `wake` once the reader is committed. MA1's holding gains `carry`, what it runs beside its renewals and ends with them |
| Who hears, kept for the next step | `rtc_listening`, migration 332 | The agents that hear the room, by participant, with who turned it on and whether notes are taken (AGH-110, AGH-114). Hearing already counts them; `meet.listening.set` writes them in the step that follows |

### Settings added

| Setting | Scope | Default | Source |
| --- | --- | --- | --- |
| `rtc.callVoiceUrl` | The deployment's | None | The design: `https`, or `http` on a loopback address, refused otherwise (`callVoiceAddressProblem`) |
| `rtc.callVoiceSecret` | The deployment's | None | As the media service's |
| `rtc.callVoiceAddresses` | The deployment's | `127.0.0.1`, `::1` | As `recording.exitAddresses`: where the media service may send microphones to be heard |

### What it costs

A call that is heard is one session at the call voice service and one exit per person's microphone, each a consumer of the media service's worker; the media service's `WORKSPACE_RTC_EXIT_ADDRESSES` must list the call voice service's address. The exits are renewed every second for ten seconds. Each final caption is one row while the call runs.

### Left for the step that follows

- `meet.listening.set`, the listening state shown to everyone before joining and at a phone's width, turning hearing off when a guest joins where the organization forbids it, the kept transcript and "notes are taken" (MA2's last step).

## Open

- **The agent's states before it hears.** Without MA2 an agent in a call is `idle`, `held` or `blocked`; `listening` and the others are set by the parts that follow.
- **A voice session's lease is read at start.** The keeper takes a source's lease when the source is added, so a change of `rtc.voiceLeaseSeconds` holds from the next start.
- **The waits of an ICE restart are ours.** Two seconds disconnected before a restart and ten seconds for a restart to connect are not a published default; they are constants of the page, to be measured and made settings with R9.
- **Whether a TURN credential should be shorter.** The REST draft recommends a day; a credential made per endpoint and refreshed with every ICE restart could live minutes. The setting allows it from 60 seconds.
- **A service principal in a call other than a recorder** is not leased: endpoints and, since R5, a recorder session's exits are.

- **A session's actions leave out what a host stopped.** `session.open` answers `you.actions` without the publishing action of a source a host stopped, though the participant may turn it on again by their own `producer.create` where the rules allow. The page therefore takes the rules from `rtc.call.get`, which answers them by role and policy alone. Whether the session's answer should say the same is to be decided with the protocol's next addition.
- **A call's tracks are listed only over signaling.** `CallSnapshot` names `producers`, and `rtc.call.get` answers none: who publishes what is known to a device in the call and to no program. Whether a capability should answer it is a question of [the requirements on programs](../../docs/requirements-agent-friendly.md).
- **Where the shared call client lives.** The requirements name `modules/rtc/client`; Chat and Meet both need it, and a module may not import another. Today it is `modules/meet/client/call/`, used by Meet's page, which Chat's calls open. A contribution point of the client core, or a place in it, is to be decided when Chat shows media in its own page.
- **Further capacity signals.** Placement still needs egress, TURN load and projected subscription demand. A room spanning physical media machines needs its own forwarding protocol and qualification.
- **The three numbers above** are ours and not a published default of the industry; they are settings, to be confirmed by measurement.
- **Chat's call button where calls are off is disabled with the reason, not hidden.** Chat's contract says that the page disables what a conversation refuses and says why (`ConversationPermissions`), as Meet's home disables what would hold a meeting; so `may.call` is refused `callsOff` with the calls port's reason, `chat.call.start` is `not_enabled` for programs, and the button stays, disabled, with the reason. Calls that are not installed are still not offered at all. Google's admin help (support.google.com/a/answer/9381403) says that with Meet turned off people cannot start meetings or use Meet in Gmail, yet still receive Meet calls and join meetings others made; here calls off stops joining as well, since the calls module is off. The owner settled it: calls turned off

## MA3: Agent voice, barge-in and turns

`server/voice.ts` carries both hearing and speaking on the held call's single call-voice session and fenced WebSocket stream. When an appointed hosting agent speaks (`CALL_AGENTS.say`), RTC opens `voice.open` on `services/call-voice`, creates an audio entry on `services/media` (`media.ts` `openEntry`, inserting a visible microphone producer row in `rtc_media_objects` so participants subscribe and recorders capture it while `hearing.ts` skips agent producers), and calls `voice.start`. Ogg Opus pages are unwrapped incrementally into raw 20 ms Opus frames; audio stays strictly in memory on the holder, and cross-process handoff uses `rtc_voice_utterances` (migration 334) with `audio_base64` cleared immediately on claim and deleted when the call ends. Human voice activity on heard tracks arms a `copilot.callBargeInMs` timer so brief noises do not cut speech while sustained human speech clears the stream immediately and records `barge` latency from human voice onset during playback through the clear acknowledgement, including the noise filter (AGH-122, AGH-301). RTC reads the configured delay once as each utterance opens. Hold and stop call `voice.clear` directly from the calling process (AGH-004, AGH-175, AGH-302). Stage timings emit through `CALL_VOICE_SESSIONS.onStage` into Prometheus histogram `workspace_call_agent_stage_seconds{stage}`. for everyone stop starting, answering and joining alike, and Chat's button stays disabled with the reason.
- **A policy that changes during a call.** The region is asked at every join, so nobody new gets media in a region the policy no longer allows; media already flowing in a running call goes on until the call is placed again. Whether a change of the residency policy should end the media of running calls is not settled.
- **Several providers at once.** One provider is chosen per deployment. Choosing one per organization, or a second for calls in another region, needs a list of media services with their regions, which the current single-region pool does not provide.
- **Turning RTC off for an organization does not turn Meet off.** Meet stays in the launcher and its meetings work, with what holds one disabled with the reason. Whether turning a service off should turn off the services that require it (`module.json`'s `requires`) is a question for the platform.

## MA5: Participant queue snapshot and serialized speech handoff

`CALLS.participants` exposes admitted participant views (including `handRaisedAt` timestamps) to Meet's agenda service without crossing module boundaries. In `server/voice.ts`, concurrent calls to `play()` (for instance a direct `meet.agent.decide` announcement overlapping a call-loop turn) serialize `ensureVoiceOpen` via a shared promise and reserve `activeSpeech` synchronously before awaiting `voice.clear`, bounding the previous turn's settle wait so rapid handoffs never deadlock.

## MA7: Port hooks for Meet interaction

`Calls` (`platform/server-core/src/calls.ts`, implemented in `server/call-service.ts` and `server/signaling.ts`) provides three internal hooks used by Meet's interaction service: `participants(workspaceOrContext, call)` to list active admitted people for breakout room assignment, `closeCall(workspace, call, reason)` to end breakout room RTC calls cleanly when rooms close or expire, and `broadcastLive(workspace, call, message)` to push ephemeral `CallLiveMessage` payloads (`reaction`, `reactions.state`) to connected signaling sessions locally and across processes over `BUS` channel `"rtc.live"` without database persistence or business events.
