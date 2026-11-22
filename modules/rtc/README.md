# Calls (RTC)

Voice and video calls that Chat and Meet share: calls and their state, invitations and ringing, participants admitted by the rules of what each call was started from, endpoints and publishing seats, join grants, the signaling gateway, and the client of the optional media service that forwards the media ([requirements](../../docs/requirements-rtc-meet.md), [decision 0015](../../docs/decisions/0015-calls-meetings-and-minutes.md), [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md), [decision 0049](../../docs/decisions/0049-calls-in-the-core-a-port-and-meet.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1, R2, R3, R4, in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | RTC-001 to RTC-036, RTC-049, RTC-059, RTC-060 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)) |
| Depends on | `platform/core` (`call.ts`), `platform/server-core` (`calls.ts`), `modules/organization` through `MEMBERSHIPS`, `modules/authorization` for the live channel; `services/media` by URL |
| Today | R1 to R4 built on `wp/r1-calls`: the server side, its repository on both databases, the `CALLS` port, the capabilities, the signaling gateway, the media client, TURN credentials and the deployment's check. No page of its own: Meet's draws calls (decision 0048) |

## Owns

- Calls, invitations, participants, endpoints and tracks, and the binding of each call's media with its epoch
- Admission at every join, by the rules an origin registers; the call's own rules over them: removal, the lock, the limits
- Join grants and the signaling gateway; the media service's client, its leases and the rebuild of a call's media
- TURN credentials, and the checks of what a deployment's calls need

## Offers to others

- The `CALLS` port: Chat and Meet start calls from their conversations and meetings and register who may join them; recording asks who someone is in a call
- `rtc.call.get`, `.list`, `.ringing`, `.join`, `.answer`, `.leave`, `.end`, `.invite`, `.update`; `rtc.participant.admit`, `.remove`, `.restrict`, `.hand`; `rtc.deployment.check` for the deployment's administrators
- The events `rtc.call.*`, `rtc.invitation.*` and `rtc.participant.*`, which the live channel carries to whoever may read the call
- The signaling protocol of `platform/core/src/call.ts`, for the page and the native apps

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| R1 | The contracts and their schemas, the actions and roles, the settings, the places of rtc, recording, transcription and minutes | done |
| R2 | Calls by their state machines: ringing, answering on one device, group calls, the waiting room, host acts, timers | done |
| R3 | The signaling gateway, the media client, ownership of media objects, the epoch, the optional media service | done |
| R4 | TURN credentials, the deployment's check, leases and revocation, reconnecting, ICE restarts, a media service that restarts | done, with what needs a real TURN server across networks named in PLAN.md |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- The origin's rules decide who joins; nothing here keeps a directory of people (RTC-002)
- A business id never names an in-process media object; the media service's handles are kept with their epoch (RTC-015)
- Every way in is checked on its own: the capabilities, the grant, each signaling message, each media object (RTC-021, RTC-024)
- No setting is read but through `CONFIGURATION`; the media service's own start-up configuration is its own (services/media)
