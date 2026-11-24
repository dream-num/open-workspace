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

- The page's media is `client/call/`: `signaling.ts` speaks the protocol of `platform/core/src/call-signaling.ts`, `session.ts` decides what is asked of the server and when, and `device.ts` is where the WebRTC engine plugs in. Capture is never started there: a track is handed in after the person's own act.
- Joining turns the meeting's rules (invitation, guests, waiting room) into rtc's `AdmissionDecision`; signaling and media are rtc's, over its WebSocket and its media service, with TURN for networks that block UDP.
- Who may join is decided by the meeting; who may open a file shown in it is decided by the file.

## Interface

Follows Google Meet: the lobby before joining, the grid of people, the bar of controls at the bottom, the side panel for people and chat.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- Live lobby and in-call reference measurements and the media transport are pending. Further open points are in [decision 0015](../../docs/decisions/0015-calls-meetings-and-minutes.md#open)
