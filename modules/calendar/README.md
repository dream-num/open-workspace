# Calendar

Calendars, events, free and busy, invitations.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | P1, G4, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-07, COM-08, GLB-028 to GLB-031, GLB-033, GLB-050 |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Calendar, measured](../../docs/ui/calendar.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | Its place only (`pnpm new:module`): `server/`, listed by the server and not started; `client/`, greyed in the launcher with a page that says what is coming. |

## Owns

- The calendar contract and a first provider

## Offers to others

- `calendar.*` capabilities and events for flows

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| P1 | Queries, creating and changing events, time zones and repetition, free and busy | planned |
| G4 | Events on the time types: local time, IANA zone, RRULE with exceptions, a policy for daylight saving time; all-day events as dates; business calendars with versions (GAT-14 to GAT-17) | planned |
| G7 | Each attendee sees an event in their own time zone with the event's named; invitations rendered per recipient (GAT-12) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An invitation gives no access to a file it links
- Read-only, free and busy only, and details visible are three different answers
- An event keeps its local time and its time zone; a person's time zone changes how it is shown, never when it is
