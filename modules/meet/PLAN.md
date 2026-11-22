# Meet: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

The packages are the roadmap's R1 to R10 ([requirements](../../docs/requirements-rtc-meet.md#11-work-packages-and-phases)); this plan lists Meet's part of them.

## R2: Meetings

Needs: R1 (the contracts and the actions of `modules/rtc`), W4, W5; with R3 for the media.

- [x] Instant meetings with a link; joining as a member or a guest; the waiting room
- [ ] Scheduled meetings, tied to the calendar module when it is installed: a meeting keeps a start, an end, a time zone and a repeating rule already; Calendar's side waits for L1, and the home page's Schedule in Calendar is disabled with that reason
- [x] Hosts and co-hosts, and their controls through `rtc.participant.*` and `rtc.call.update`
- [x] The interface that follows Google Meet, recorded in [ui/meet.md](../../docs/ui/meet.md), and its phone part; Calls with ringing; the chat of a call
- [x] The page's WebRTC session over mediasoup-client (R3), devices and reconnection (R4)

Proves: RAT-05, RAT-07, RAT-33, RAT-34 (`tests/calls.spec.ts`, `apps/api/src/calls.test.ts`).

## R5 to R7: A meeting's records

Needs: the recording, transcription and minutes modules.

1. The entry to a meeting's recordings, transcripts and minutes, each with its own state and permission

Proves: RAT-22, RAT-26, for what Meet shows.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
