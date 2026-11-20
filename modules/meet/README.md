# Meet

Meetings with audio, video and screen sharing. Built here, with the media forwarded by mediasoup, an engine that installs with the npm package.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | M2, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-01, COM-04, COM-08, GLB-028, GLB-050 |
| Read first | [Decision 0006](../../docs/decisions/0006-chat-and-meet-built-here.md), [Google Meet, measured](../../docs/ui/meet.md) |
| Depends on | `modules/organization`, `modules/authorization`; `modules/chat` only for the card that starts a meeting from a conversation |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- Meetings, links, who may join, guests
- Signaling
- Recordings as files in Drive

## Offers to others

- The meet contract with our implementation as the default provider

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| M2.1 | The evaluation of mediasoup against decision 0006, written down | planned |
| M2.2 | Meetings with a link, joining as a member or a guest, audio, video, screen | planned |
| M2.3 | Recordings as files; a file opened in a meeting is a reference | planned |
| G7 | A meeting keeps its own time zone, the organizer's when it is made; each participant sees it in their own; the client gets the resolved context; recording, caption, transcription and interface languages kept apart (GAT-12, GAT-27) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Who may join a meeting and who may open a file are decided separately
- The media engine sits behind a provider and can be replaced
- The time zone is the workspace's one resolved setting. A meeting keeps its own, and a participant's time zone only changes how it is shown to them
