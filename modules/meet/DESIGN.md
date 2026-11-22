# Meet: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`. Calls, signaling and media are `modules/rtc`'s ([requirements, section 2](../../docs/requirements-rtc-meet.md#2-runtime-architecture-and-package-boundaries)); Meet keeps what makes a call a meeting.

## Contracts

The call types are the core's (`platform/core/src/call.ts`); Meet reaches calls through the `CALLS` port ([decision 0049](../../docs/decisions/0049-calls-in-the-core-a-port-and-meet.md)). A meeting, as `meet.meeting.get` answers it: its id and code, title, host, co-hosts and people invited, start, end, time zone and repeating rule, access and guests, the caller's standing in it, and the call that holds it now.

## Data

Migration 121, both databases: `meet_meetings` (the code unique across the deployment, because a link carries the code alone) and `meet_messages` (the chat of each call). Calls, participants and endpoints are RTC's; recordings are the recording module's.

## How it works

- **Admission.** Meet registers the rules of `meet.meeting`: the host and co-hosts come in as hosts, people invited come in, members come in by the meeting's access (`trusted`, Google Meet's default for an organization; `open`; `restricted`, where others ask), and the organization's guests ask, where the meeting lets guests in. RTC asks these rules at every join and adds the call's own (removal, the lock). A change of access or guests revisits the running call: whoever is no longer let in is removed, down to the media.
- **Each time it is held.** Joining a meeting with no running call opens one; the call ends when everyone has gone and its grace has passed, or a host ends it. The next join opens a new call, so a meeting held weekly has a call each week (RTC-009).
- **Calls.** Meet's Calls rings members as calls of origin `meet.call`, which only the people rung may join.
- **Chat.** A message is kept with the call it was written in and read by its participants; `meet.message.posted` reaches them on the live channel.
- **Files.** Nothing in a meeting grants access to a file or a conversation; each is shared on its own.

## Interface

Follows Google Meet, as [docs/ui/meet.md](../../docs/ui/meet.md) records it: the home page with its rail of Meetings and Calls, the code field and New meeting; the green room with one's preview, the devices and Join now or Ask to join; the call with its tiles, the bar of microphone, camera, captions, raise hand, present, more options and leave, and the panels of meeting details, people, in-call messages and host controls; the incoming call card. On a phone the same page is one column, with a switch between cameras. Captions, presenting from the green room and scheduling in Calendar are disabled, each with its reason.

The page's call (`client/call/session.ts`) is a mediasoup-client session over the signaling protocol: it sets up its transports, publishes the microphone and camera as the person left them, receives each track of the others and resumes it once ready, restarts ICE on a failed transport, and sets everything up again after a reconnection or a new media epoch, showing that it reconnects.

## Open

- The second pill of Google Meet's top bar is left out; New meeting holds for later, now, and Schedule in Calendar (disabled until L1).
- The live captions of Google Meet's bar wait for live transcription, which the requirements leave to a streaming provider of its own (section 8.3).
