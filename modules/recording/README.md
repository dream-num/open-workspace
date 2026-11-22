# Recording

Recordings of calls and meetings: separate tracks on one timeline, kept in private storage and authorized on their own ([requirements, section 7](../../docs/requirements-rtc-meet.md#7-recording-storage-and-playback)). The recorder is an optional service reached by URL (`services/recorder`, [decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R1 (its rules), R5, in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | RTC-027, RTC-028, RTC-037 to RTC-042 |
| Depends on | `modules/rtc` through the `CALLS` port; the recorder service by URL |
| Today | R1 on `wp/r1-calls`: who may start, stop, read, export and share a recording, each checked on its own and audited; recordings kept on both databases (migration 122); starting and stopping told to a recorder at `recording.url`. The recorder, the tracks, the timeline, storage, playback and export are R5's |

## Owns

- Recordings of calls, their state, who started them, and who may reach them

## Offers to others

- `recording.recording.start`, `.stop`, `.get`, `.list`, `.export`, `.share`; the events `recording.recording.started`, `.stopped`, `.ready`, `.failed`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| R1 | The rules of recordings: starting and stopping a host's act where the organization allows; reading, exporting and sharing by owner and grants alone; started twice, one recording | done |
| R5 | The recorder service, separate tracks, the timeline, private storage, playback and export, the recording queue | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Taking part in a call, hosting it or administering the organization reaches no recording by itself (RTC-027)
- Recording does not include downloading: exporting is its own action
