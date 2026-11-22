# Calendar: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). The calendar of L1 and G4 is built; the to-dos of L2 are described here until the `todos` module has its own design.

## Shape

`contracts/` (`@open-workspace/calendar-contracts`: access levels, wire shapes, schemas), `server/` (repository, service, capabilities, iCalendar, access), `client/` (Open Calendar). Time itself is `platform/intl`'s (`time.ts`, `recurrence.ts`, `days.ts`, `business.ts`) on the core's types ([decision 0047](../../docs/decisions/0047-temporal-native-first.md)).

## Contracts

```ts
type AccessLevel = "none" | "freeBusy" | "details" | "edit" | "manage" | "owner";
interface CalendarEvent {
  id: string; seriesId?: string; recurrenceId?: string;          // an occurrence is <series>_<its local start>, stable across zones and rules
  calendar: string; title: string; description?: string; location?: string;
  allDay: boolean; start: PlainDate | LocalDateTime; end: PlainDate | LocalDateTime;   // all day: dates, end exclusive (GLB-029)
  timeZone?: TimeZoneId; startInstant?: Instant; endInstant?: Instant;               // timed: local intent, zone, the instants now (GLB-028)
  recurrence?: { rule: string; exdates?: string[]; rdates?: string[] };              // on local time (GLB-031)
  dst: DstPolicy; transparency: "busy" | "free"; visibility: "default" | "public" | "private";
  organizer; attendees: Attendee[]; attachments: { type: "drive.file"; id; name }[];
  restricted?: true; canEdit: boolean; myResponse?: Response; version: number; timeZoneRules?: string; source?: { uid; lost? };
}
interface FreeBusy { person; visible: boolean; busy: { start: Instant; end: Instant }[] }   // nothing else (AT-36)
```

The first provider is the workspace's own store (decision 0029). The provider seam of COM-08 is the repository and the capabilities for now; CalDAV, Google and Microsoft come as providers when the first of them is built.

## Data

In the workspace database, both forms, migration 60 ([platform/database/src/schema/calendar.ts](../../platform/database/src/schema/calendar.ts)):

- `calendars`: owner, name, color, zone fixed when made (GLB-015), whether it is the person's first, what the organization sees
- `calendar_lists`: each person's list, shown or hidden, in their own color
- `calendar_events`: an event's fields as JSON, with columns for what is searched: calendar, series and replaced start, iCalendar UID, the span in milliseconds (wide enough for every zone when all day, open for a series without end), the zone rules its instants were worked out with
- `calendar_attendees`: guests as an index, so a guest finds their invitations without a copy of the event
- `calendar_business`: every version of each business calendar

## How it works

- **Time.** A timed event keeps its local start and end and its zone; the server resolves the instants with the event's policy and records the zone rules' version. A start the clocks skip or pass twice is refused with the choices unless the caller gives `dst`; the page asks the person (GLB-030). An all-day event is dates. A series is expanded on local time, each occurrence keyed by its local start; a changed occurrence is a row that names its series and that start; taking one out adds an EXDATE; "this and following" ends the series with an UNTIL before it and starts a new one with the rest of its COUNT.
- **Access.** Through the authorization service (AUTH-13, [decision 0048](../../docs/decisions/0048-calendar-access-levels.md)), on two resource types: `calendar.calendar` (viewer: every detail, editor: changes to events, manager: sharing too) and `calendar.freebusy` (when it is busy, which anyone with a role on the calendar has as well). What the organization's members see without a grant is the calendar's own setting, given from the resolver as a role; guests of the organization never get it. A free and busy answer has spans only. A private event is shown to those who may only read as time taken. A guest sees the event they are invited to whatever the calendar allows them, and an invitation gives no access to an attached file (COM-07).
- **People.** Guests are the organization's members, named by the memberships port. Their first calendar is made when it is first needed, in UTC when someone else's action makes it.
- **iCalendar.** Import keeps zones, dates, rules, removed starts and changed occurrences, reads a floating time in the calendar's zone and says so, lists by event what it could not keep (alarms, outside guests, a second rule) and skips an event in a zone the runtime does not know. Importing again changes by UID and adds nothing. Export writes IANA zone ids.
- **Zone rules.** At start, and on `calendar.zonerules.apply`, timed events whose span reaches the future and that were worked out on other rules are worked out again; a past instant stays; `calendar.zonerules.applied` lists what moved (GLB-034).
- **Business calendars.** The organization's, by version, kept in Admin › Apps › Business calendars; `calendar.workday.add` names the version it used and `calendar.workday.effects` lists what another version would change, without changing anything (GLB-033, GAT-17). Flows (F3) and to-dos (L2) keep the deadlines.
- **The page.** Open Calendar shows events in the person's zone and names an event's own zone in its card when it differs; it works out what it shows on the browser's Temporal and sends only local times with their zone.
- **To-dos (L2).** The top of Open Calendar switches between Calendar and Tasks; the switch is in place and Tasks is disabled with its reason until L2. A to-do with a due date will be drawn as a Due mark, one with a planned time as a block apart from events; dragging the block calls `todos.item.schedule`, moving the mark `todos.item.update`, "Remove from calendar" `todos.item.unschedule` (CAL-020 to CAL-022), and planned blocks count as busy through a port in the core.

## Interface

Follows Google Calendar ([docs/ui/calendar.md](../../docs/ui/calendar.md)): the bar, Create, the small month, the side column, the week grid and the event dialog measured; the month, day and schedule views, the card and More options follow the same values and were not measured.

## Open

- **VTIMEZONE.** Export names zones by IANA id without VTIMEZONE components, which Google Calendar, Apple Calendar and Outlook read; RFC 5545 asks for them. Writing them from the runtime's transitions is the next step if a client needs them.
- **Repetition rules.** BYYEARDAY, BYWEEKNO and BYSECOND are refused as unsupported and listed on import; one RRULE per event is kept.
- **Free and busy of a person's other calendars.** Only the first calendar and invitations count, as Google Calendar does by default; letting a person choose more is a setting to add.
- **An event in another calendar.** Moving an event between calendars is refused; Google Calendar allows it for the organizer.
- **Business calendars in Admin.** Admin › Apps › Business calendars keeps one segment of working hours a day; the type holds several, and the page shows the first.
- How a planned time of a to-do goes out over CalDAV: the scheduling extension of VTODO or a derived VEVENT, by the clients in use.
