# Calendar

Calendars, events, free and busy, invitations; and Open Calendar's switch between the calendar and its to-dos, which the module `todos` keeps ([decision 0029](../../docs/decisions/0029-calendar-and-todos.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | L1, L2, G4, G7, in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-07, COM-08, GLB-028 to GLB-031, GLB-033, GLB-050; [CAL-001, CAL-020 to CAL-024](../../docs/requirements-calendar-todos.md) for to-dos in the calendar |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Calendar, measured](../../docs/ui/calendar.md) |
| Depends on | `platform/*`; the authorization service, the memberships port, events and configuration when loaded |
| Today | Built for L1 and G4 (2026-11-22). `contracts/` holds the access levels and the wire shapes with their time types; `server/` keeps calendars, events and business calendars behind `CalendarRepository` (both databases, migration 60), serves 27 `calendar.*` capabilities on HTTP, MCP, the command line and flows (administration on HTTP and the command line) and declares 10 events; sharing goes through the authorization service as `calendar.calendar` and `calendar.freebusy`. `client/` is Open Calendar after Google Calendar: day, week, month and schedule views, the small month, Search for people, My and Other calendars, Create, making an event by dragging, the event dialog and card, More options with Find a time, repeating events edited one by one, onwards or all, settings and sharing with iCalendar in and out; Admin › Apps › Business calendars keeps the organization's business calendars by version and works out deadlines on them. The Tasks switch has its place and waits for L2. |

## Owns

- Calendars and events in the workspace's own database, behind the calendar contract; outside providers (CalDAV, Google, Microsoft) later
- The Calendar and Tasks switch, and the to-dos' Due marks and planned blocks drawn in the grid from the `todos` capabilities

## Offers to others

- `calendar.*` capabilities and events for programs, flows and the live channel: calendars and their list, events with their occurrences, answers to invitations, free and busy, iCalendar, the time of a local time in a zone, business calendars and working days, the zone rules in use
- `@open-workspace/calendar-contracts`: the access levels, `CalendarEvent`, `FreeBusy` and their schemas

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| L1 | Calendars and events on the workspace's own store, the grid following Google Calendar, creating and changing events, free and busy, the `calendar.*` capabilities and events | done |
| L2 | The Calendar and Tasks switch; to-dos' Due marks and planned blocks in the grid, dragging a block changing only its planned time; planned blocks counted as busy | planned |
| G4 | Events on the time types: local time, IANA zone, RRULE with exceptions, a policy for daylight saving time; all-day events as dates; business calendars with versions (GAT-14 to GAT-17) | done |
| G7 | Each attendee sees an event in their own time zone with the event's named; invitations rendered per recipient (GAT-12) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- An invitation gives no access to a file it links
- Read-only, free and busy only, and details visible are three different answers
- An event keeps its local time and its time zone; a person's time zone changes how it is shown, never when it is
- To-dos are the `todos` module's: the calendar reads them through its capabilities, never its tables, and dragging a block never moves a due date
