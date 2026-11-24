# Calendar

Calendars, events, free and busy, invitations; and Open Calendar's switch between the calendar and its to-dos, which the module `todos` keeps ([decision 0029](../../docs/decisions/0029-calendar-and-todos.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | L1, L2, G4, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-07, COM-08, GLB-012, GLB-027 to GLB-031, GLB-033, GLB-050; [CAL-001, CAL-020 to CAL-024](../../docs/requirements-calendar-todos.md) for to-dos in the calendar |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Calendar, measured](../../docs/ui/calendar.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | `server/` runs with what G4 gave it: `calendar.timezone.list` and `calendar.time.resolve` (the kinds of time converted explicitly, skipped and repeated local times explained), and business calendars with versions in both databases (migration 166): `calendar.businesscalendar.list`, `get`, `compare` and `save`, `calendar.workingday.add`, `calendar.workinghours.save`, and the event `calendar.businesscalendar.updated`. No calendars, events or free and busy yet. `client/` is its place only: greyed in the launcher with a page that says what is coming. |

## Owns

- Calendars and events in the workspace's own database, behind the calendar contract; outside providers (CalDAV, Google, Microsoft) later
- The Calendar and Tasks switch, and the to-dos' Due marks and planned blocks drawn in the grid from the `todos` capabilities

## Offers to others

- `calendar.*` capabilities and events for flows
- Time for programs and business calendars at a version, read by automation's schedules through `calendar.businesscalendar.get`

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| L1 | Calendars and events on the workspace's own store, the grid following Google Calendar, creating and changing events, free and busy, the `calendar.*` capabilities and events | planned |
| L2 | The Calendar and Tasks switch; to-dos' Due marks and planned blocks in the grid, dragging a block changing only its planned time; planned blocks counted as busy | planned |
| G4 | Events on the time types: local time, IANA zone, RRULE with exceptions, a policy for daylight saving time; all-day events as dates; business calendars with versions (GAT-14 to GAT-17) | done as far as it goes without the calendar: the event types, series, exceptions and iCalendar are in `platform/intl` (`recurrence.ts`, `icalendar.ts`), where GAT-14 to GAT-16 pass at their level, for L1 to store and draw; business calendars and time for programs are served here (GAT-13, GAT-15, GAT-17) |
| G7 | Each attendee sees an event in their own time zone with the event's named; invitations rendered per recipient (GAT-12) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An invitation gives no access to a file it links
- Read-only, free and busy only, and details visible are three different answers
- An event keeps its local time and its time zone; a person's time zone changes how it is shown, never when it is
- To-dos are the `todos` module's: the calendar reads them through its capabilities, never its tables, and dragging a block never moves a due date
