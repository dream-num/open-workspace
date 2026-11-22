# Meet

Meetings with audio, video and screen sharing. Built here, on the calls `modules/rtc` shares with Chat: the media is forwarded by mediasoup in a media service of its own, an optional service reached by URL ([decision 0016](../../docs/decisions/0016-heavy-work-optional-and-queued.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | R2, R3, R4 (its page's part), G7, in the [roadmap](../../docs/roadmap.md#calls-meet-and-meeting-records) |
| Requirements | COM-01, COM-04, COM-08, GLB-028, GLB-050; RTC-001, RTC-002, RTC-009, RTC-012, RTC-022, RTC-026, RTC-057 ([calls, Meet and meeting records](../../docs/requirements-rtc-meet.md)) |
| Read first | [The requirements on calls](../../docs/requirements-rtc-meet.md), [decision 0015](../../docs/decisions/0015-calls-meetings-and-minutes.md), [decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [Google Meet, measured](../../docs/ui/meet.md) |
| Depends on | `modules/rtc` through the `CALLS` port, `modules/organization`, `modules/authorization`; `modules/calendar` for scheduled meetings, when it is installed; `modules/chat` only for the card that starts a meeting from a conversation |
| Today | R2 built on `wp/r1-calls`: meetings with a code, their access, guests and co-hosts, held on RTC's calls; calls from Meet's Calls; the chat of a call; the page following Google Meet (home, green room, call, panels, ringing) with its phone part and the WebRTC session over mediasoup-client (decision 0049). Scheduling in Calendar waits for L1, captions for live transcription |

## Owns

- Meetings: instant and scheduled, links, hosts and co-hosts, the waiting room, guests
- Host controls, through the actions `modules/rtc` enforces
- The Meet client, which follows Google Meet
- The entry to a meeting's recordings, transcripts and minutes, each owned by its own module

## Offers to others

- `meet.meeting.create`, `.get`, `.list`, `.update`; `meet.session.create`, `.join`, `.list`; `meet.call.start`; `meet.message.post`, `.list`, for the API, MCP and flows
- The call screen at `#/meet/call/<id>`, for a call of any origin, as Google Chat opens a call in Meet
- The events `meet.meeting.created`, `meet.meeting.changed`, `meet.message.posted`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| R2 | Meetings with a link, joining as a member or a guest, the waiting room, host controls, the interface that follows Google Meet, the phone part of the page | done, except scheduling in Calendar (L1) |
| R5 to R7 | The entry to a meeting's recordings, transcripts and minutes | planned |
| G7 | A meeting keeps its own time zone, the organizer's when it is made; each participant sees it in their own; the client gets the resolved context; recording, caption, transcription and interface languages kept apart (GAT-12, GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Who may join a meeting and who may open a file are decided separately
- A meeting is a business object; each time it is held is a call session of its own (RTC-009)
- The media engine sits behind `RtcProvider` and can be replaced
- The time zone is the workspace's one resolved setting. A meeting keeps its own, and a participant's time zone only changes how it is shown to them
