# Calls (RTC): technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The requirements are [requirements-rtc-meet.md](../../docs/requirements-rtc-meet.md); the choices that had alternatives are [decision 0049](../../docs/decisions/0049-calls-in-the-core-a-port-and-meet.md).

## Shape

| File | Holds |
| --- | --- |
| `platform/core/src/call.ts` | The shapes and schemas, the state machines, the actions, the artifact policy, the join grant's claims, the signaling protocol and its reader, the defaults of section 9.1 |
| `platform/server-core/src/calls.ts` | The `CALLS` port and the origin rules other modules register |
| `server/service.ts` | Calls by their state machines, inside the repository's transaction with their events; timers |
| `server/signaling.ts` | The WebSocket gateway: one session per endpoint, bound by its grant; ownership, epochs, limits, leases |
| `server/media.ts` | The media provider (`RtcProvider`) over the media service's signed RPC |
| `server/grant.ts`, `server/turn.ts` | Join grants; TURN credentials and the checks of STUN and TURN servers |
| `server/capabilities.ts`, `server/definitions.ts` | What programs call; the settings and events |
| `services/media` | The optional media service on mediasoup, outside the main install |

## Data

Migration 120, both databases: `rtc_calls` (with the media binding: provider, node, room, epoch, lease), `rtc_invitations`, `rtc_participants` (one per person and call), `rtc_endpoints`, `rtc_tracks` (each with the media handle and the epoch it belongs to), `rtc_grants` (join grants used, forgotten after they expire).

## How it works

- **Starting.** The origin's module checks its own resource and calls `CALLS.start`. A direct or group call rings its invitees (`rtc.invitation.offered`, which the live channel carries to them); a meeting's call is opened by whoever arrives first and is the same call for everyone until it ends.
- **Joining.** `join` asks the origin's rules, then applies the call's own: a host's earlier admission holds, someone removed waits, a locked call lets nobody new in, a full call refuses. An admitted caller gets an endpoint and a join grant valid for one minute and one use. One device per person publishes; another joins to listen, or with `handover`, which closes the first device's tracks.
- **Answering.** The first device to answer takes the invitation and the seat; the others are told they answered elsewhere, and their pages stop ringing on the event.
- **Signaling.** The client opens `/workspace-api/rtc/signaling` with its session and sends `session.open` with the grant. Every request after names the same call and endpoint, the current media epoch, and an operation id when it makes something; the gateway checks the call's rules (publishing each kind of media, subscribing), the ownership of each transport and track, and the epoch, before the media service is asked.
- **Media.** The first session places the call's room at epoch 1. The gateway renews the lease of every connected endpoint every two seconds; when the media service answers that it has no room, as after it restarted, the call's media is placed again at the next epoch and every session is told `media.rebuild`, which the clients answer by setting up again. Removal, a host's stop and a narrowed rule close the media concerned at once; a lost notice is covered by the lease.
- **Timers.** Every second, unanswered invitations expire (a direct call nobody answered is missed, once), devices that did not come back within the grace leave, and a call with nobody connected ends after its grace.

## Interface

Meet's page draws every call (`modules/meet/client`, decision 0049).

## Open

- Live track lists are sent as notices on signaling; active-speaker events (RTC-032) are not sent yet.
- Simulcast and bandwidth adaptation (RTC-032) are left to the browser's defaults; the capacity of RAT-15 is R9's.
