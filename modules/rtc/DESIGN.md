# Calls design

Chat and Meet can share this service. Selecting Meet installs Calls. Selecting Chat alone keeps text chat independent of the call service.

The install-time dependency list is in [module.json](module.json). Its [server manifest](server/index.ts) is discovered by the API entry. Leaving the feature out removes its manifest from the generated module list.

R3 adds signaling and the media service's client, below. R4 adds TURN, the checks of a deployment and recovery.

The product contracts are in [Calls, Meet and meeting records](../../docs/requirements-rtc-meet.md).

R2 registers its authoritative call memberships, device ownership and media bindings on `RTC_PERMISSIONS`. Each lookup uses the verified session. The shared idempotency repository records a grant’s random identifier through expiry, so only one API process can accept it.

## R2 invitation and device scenarios

- **RAT-03.** A direct invitation rings only the person named by its origin. Declining, cancellation by the starter, and expiry each close the offer once. Reading another user's invitations or an invitation from a different workspace reveals no call.
- **RAT-04.** Declining a group invitation affects that invitee. The remaining participants continue after the starter leaves unless the call's policy says to end it.
- **RAT-08.** Concurrent answers from two devices of one person claim at most one publishing seat. Both stop ringing. A second device can listen, or take over the publishing seat explicitly. Reconnecting the same endpoint keeps the same participant.

RTC evaluates the originating module's current admission decision before joining. A direct call has its two people and nobody else. A group call admits whoever its origin admits at that moment, rung or not: for a conversation its members, also one added after the call began; an origin that admits only the people called, as Meet's own calls do, refuses the others in its rule. A meeting or conversation retains its business ID when a call ends. Each new session has a separate call ID. Device joins and answers can return one-use grant material. These results are excluded from reusable command receipts.

The last device leaving an active room starts a 30-second grace period. A return within that period clears the stored deadline. The RTC sweep ends a room still empty at the deadline, including after a process restart. Migration 122 recovers the deadline for already-empty rooms.

A grant for a versioned endpoint carries its connection epoch. Reconnecting or handing the publishing seat to a second device changes that epoch. The permission service reads the current endpoint mode and connection epoch before accepting a grant. A listening device can subscribe. The origin supplies the current role for moderation.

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

- R4: the media authorization lease enforced by the service when the workspace is gone, TURN credentials in the join answer (`iceServers` is empty today; the page hands what it gets to both of its transports), ICE restarts as recovery (today a device whose connection failed joins again and sets everything up anew, in `modules/meet/client/call/session.ts`), an endpoint's `reconnecting` state and grace.
- R5: the controlled exit of tracks to a recorder.
- R9: capacity measured on the target hardware, simulcast, active speakers.
- R10: the protocol's conformance kit for the native apps.

## Open

- **A session's actions leave out what a host stopped.** `session.open` answers `you.actions` without the publishing action of a source a host stopped, though the participant may turn it on again by their own `producer.create` where the rules allow. The page therefore takes the rules from `rtc.call.get`, which answers them by role and policy alone. Whether the session's answer should say the same is to be decided with the protocol's next addition.
- **A call's tracks are listed only over signaling.** `CallSnapshot` names `producers`, and `rtc.call.get` answers none: who publishes what is known to a device in the call and to no program. Whether a capability should answer it is a question of [the requirements on programs](../../docs/requirements-agent-friendly.md).
- **Where the shared call client lives.** The requirements name `modules/rtc/client`; Chat and Meet both need it, and a module may not import another. Today it is `modules/meet/client/call/`, used by Meet's page, which Chat's calls open. A contribution point of the client core, or a place in it, is to be decided when Chat shows media in its own page.
- **A second media node.** The binding records the node and the lease, and one service is configured by URL. Placing calls across several nodes, and draining one, needs a list of nodes and their measured capacity (RTC-051).
- **The three numbers above** are ours and not a published default of the industry; they are settings, to be confirmed by measurement.
