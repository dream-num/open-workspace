# Meet: implementation plan

How the steps of [README.md](README.md) are carried out, by the design in [DESIGN.md](DESIGN.md). A step is taken on as the [repository guide](../../AGENTS.md#several-agents-at-once) says: claim it, one branch, one working tree, and leave this plan true.

The packages are the roadmap's R1 to R10 ([requirements](../../docs/requirements-rtc-meet.md#11-work-packages-and-phases)); this plan lists Meet's part of them.

## R2: Meetings

Needs: R1 (the contracts and the actions of `modules/rtc`), W4, W5; with R3 for the media.

1. Instant meetings with a link; joining as a member or a guest; the waiting room
2. Scheduled meetings, tied to the calendar module when it is installed
3. Hosts and co-hosts, and their controls through `rtc.participant.*`
4. The interface that follows Google Meet, measured in [ui/meet.md](../../docs/ui/meet.md), and its phone part

The phone lobby reports paused or ended preview tracks. Each device is opened independently, so switching cameras leaves the microphone alone. Browser coverage exercises ending and restarting a generated capture track, rotating a phone viewport, and returning from a frozen page to the same call endpoint. Physical device and live-media behavior remain part of RAT-34.

The home and phone layout, device-free admission, raising a hand and leaving use the installed Meet and RTC services. Access loss clears the displayed roster. Reusing a meeting code starts the next session with its own endpoint. Participants can share a meeting link or choose invitees before starting a group call; adding someone to a running call remains unavailable. Real-media calling and live lobby/control measurements remain open for RAT-07, RAT-33 and RAT-34. The two-account Meet browser scenarios exercise the host stopping a member’s microphone and removing them, the member leaving while the meeting continues, and a co-host ending it for everyone. Both sides see the audio restriction in People. Hosts and co-hosts do not see moderation actions against one another. The RTC service tests separately exercise the corresponding publishing permission and grant revocation. RAT-05 exercises three calls for one recurring meeting on SQLite and PostgreSQL. A guest who follows its link waits again for each occurrence, sees that call's in-call messages and cannot read the earlier call, meeting history or the contents of a linked Drive file. With M1 Chat installed, run `node --experimental-strip-types --test tests/verification/meet/recurring-chat.mts` on the two databases. The test uses the actual Matrix adapter and its loopback test server. A conversation member can read the team history and its file, while meeting admission grants the guest access to neither. This joint qualification passed on the combined R2 and M1 source. It can run on main once M1 Chat lands.

## R3: The page's media

Needs: R3's signaling in `modules/rtc`.

1. `client/call/signaling.ts`, the client of the signaling protocol, and `client/call/session.ts`, which negotiates a device's media in the order it needs, both tested without a browser ([session.test.ts](client/call/session.test.ts), [signaling.test.ts](client/call/signaling.test.ts))
2. The room opens the session with the join's grant, says what the media is doing, and has the microphone and camera controls of the call
3. `client/call/device.ts`, the media device on mediasoup-client: not built, because the dependency is not installed. Until it is, the controls are disabled with the reason and no tile shows video

`meet.session.join` answers a one-use join grant and keeps no copy of it. What remains for RAT-07, RAT-33 and RAT-34 is everything a browser's media shows: a host's stop seen and heard, the running call beside Google Meet, and the cameras and background of a phone.

## R5 to R7: A meeting's records

Needs: the recording, transcription and minutes modules.

1. The entry to a meeting's recordings, transcripts and minutes, each with its own state and permission

Proves: RAT-22, RAT-26, for what Meet shows.

## Every step

- Ends with `pnpm verify` passing and the handover the [repository guide](../../AGENTS.md#several-agents-at-once) asks for.
- Sets its state in the README's plan table and corrects the "Today" line.
- Records a choice that had alternatives as a decision; writes an unsettled one under "Open" in the design instead of deciding it silently.
