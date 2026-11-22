# Recording: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md).

## Shape

`server/` only; the page shows recordings in Meet's call screen (its More options and the recording mark), through the capabilities.

## Contracts

Who may do what is the core's `artifactAllows` and `mayRecord` (`platform/core/src/call.ts`): a recording has an owner, who manages it, and grants of viewer (reads), editor (also exports and has it transcribed) and manager (also shares). Starting and stopping are acts in the call, for its hosts, where the organization's `recording.allowed` lets people record (on by default, as Google Workspace has it where its edition records).

## Data

Migration 122, both databases: `recording_recordings`, each with its call, mode, state, owner and grants, the key it was started with, and when it was asked for, started and stopped.

## How it works

- Starting checks the caller's role in the call through the `CALLS` port, then keeps the recording as `requested` and tells the recorder at `recording.url`, signed with `recording.secret` like the media service's RPC; the recorder's answer makes it `recording`, its silence `failed` with the reason. A recording under way for the call is the answer to a second start (RAT-19).
- Stopping makes it `finalizing`, or `ready` where the recorder says it checked what it holds; a recorder that does not confirm leaves it `partial` (RTC-040).
- The people in the call see each recording's state (`recording.recording.list`, and the `started` and `stopped` events on the live channel); its contents are the owner's and the grantees'.

## Open

- The recorder's protocol beyond start and stop, the exit from the media service and the manifest are R5's; the two calls here are a sketch it may change.
- Whether the meeting's organizer, besides the one who started it, gets the recording by default, as Google Meet saves it to the organizer's Drive.
