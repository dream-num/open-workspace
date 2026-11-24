# Calendar: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`contracts/` (models, service interface, capability and event definitions), `server/`, `client/`.

## Contracts

Built with G4, in `server/index.ts` until the client needs them in `contracts/`:

```ts
// Whose working time a calendar says. Organization and resource calendars are saved by administrators; a person saves their own hours.
type CalendarOwner = { kind: "organization" } | { kind: "person"; id: string } | { kind: "resource"; id: string };
interface BusinessCalendar {
  id: string; name: string; owner: CalendarOwner;
  version: number; latestVersion: number;
  appliesTo: ("schedules" | "deadlines" | "availability")[];   // organization: schedules and deadlines; person and resource: availability (L1)
  rules: BusinessCalendarRules;                                // platform/intl: working days, hours, holidays with their source, effective dates, exceptions
  savedAt: Instant; savedBy: { id: string; name: string }; note?: string;
}
```

| Capability | Does | Channels |
| --- | --- | --- |
| `calendar.timezone.list` | The zones the server knows, the release of the IANA database, whether scheduling may rely on them | all |
| `calendar.time.resolve` | Exactly one of `local`, `instant`, `date` with a zone (the caller's own when left out): the instant of a local time, or the reason and the choices when the clocks skip it or show it twice, and the choice made when `dst` is given; the wall clock of an instant; the bounds of a day | all |
| `calendar.businesscalendar.list`, `get` | The calendars the caller may use; one at its newest or at a named version, which never changes | all |
| `calendar.businesscalendar.compare` | What a later version, or rules not saved yet, would move: the days that differ and each given deadline under both. Changes nothing | all |
| `calendar.workingday.add` | A date some working days on, with the version it was worked out by | all |
| `calendar.businesscalendar.save` | A new calendar or its next version, from `expectedVersion`. Administration | HTTP, the command line; MCP where the organization opens administration |
| `calendar.workinghours.save` | The caller's own working hours, as the calendar `person:<id>` | HTTP, MCP, the command line |

`calendar.businesscalendar.updated` carries the id, the version, the version before and whose it is. Somebody else's working hours are not listed or read; a person's availability comes with L1.

The event types an event is stored in are `EventTime` and `EventSeries` of `platform/intl` (`recurrence.ts`): all-day with an exclusive end, in a zone of its own with its policy, floating, or an instant; a series with its RRULE, taken-out and added occurrences and overrides named by `recurrenceId`; `expandSeries` for a range and a viewer's zone; `overrideOccurrence` and `splitSeries` for "this event" and "this and following"; `importICalendar` and `exportICalendar` for exchange.

The rest is a sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface CalendarProvider { supports: { write: boolean; freeBusy: boolean }; events(context, range): Promise<CalendarEvent[]>; freeBusy(context, people, range): Promise<Busy[]> }
// The first provider is the workspace's own store (decision 0029); CalDAV, Google and Microsoft come later.

// In the core, filled by the `todos` module: planned blocks count as busy without the calendar reading to-dos' tables.
interface BusySource { busy(context, people, range): Promise<Busy[]> }
```

The to-dos' shape is the `todos` module's, sketched here until L2 makes its place:

```ts
interface Todo {
  id: string; list: { id: string }; owner: { id: string };
  title: string; notes?: string;
  state: "pending" | "open" | "done";
  due?: { date: string; time?: string; zone?: string };    // a date in the owner's zone, or a time with its zone (CAL-024)
  planned?: { start: string; end: string; zone: string };  // the block in the calendar; never moves `due`
  repeat?: { rrule: string; from: string };                // the next occurrence is made when this one is done (CAL-005)
  parent?: { id: string };                                 // a step of another to-do, one level deep (CAL-006)
  related: { id: string }[];                               // people added with @, through the shared picker (CAL-007)
  source?: { ref: ResourceRef; anchor?: { actionItem?: string; segment?: string; at?: number } };   // minutes and the action item
  createdBy: { kind: "person" | "agent" | "app"; id: string; onBehalfOf?: string };
  busy: boolean; completedAt?: string;
}
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- Built with G4 (migration 166): `calendar_business_calendars` (organization, id, name, whose it is, newest version) and `calendar_business_calendar_versions` (one row per version, the rules as JSON text, when and by whom, a note). A version is added and never changed
- `calendars`, `calendar_events`: the workspace's own store, the first provider
- `calendar_connections`: outside providers, later
- The `todos` module's `todo_lists` and `todos`, its own

## How it works

- Read-only, free and busy only, and details visible are three different answers.
- A date worked out in working days, and a schedule that keeps to working days, name the calendar's version. A new version rewrites nothing: `compare` lists what it would move, and whoever owns the result moves it (GLB-033).
- A zone is never taken from the server: left out, it is the caller's resolved time zone, and a caller without one is asked to name it.
- The top of Open Calendar switches between Calendar and Tasks; both pages share the header, and the choice is remembered (CAL-001).
- A to-do with a due date is drawn as a Due mark, in the day's all-day row without a time and at its time in the grid with one, taking no height and no busy time; one with a planned time as a block apart from events. Dragging or stretching the block calls `todos.item.schedule`; dragging the Due mark calls `todos.item.update` with the due date; "Remove from calendar" calls `todos.item.unschedule` (CAL-020 to CAL-022).
- Changes reach every open view through the live channel (K2) as `todos.item.*` events; done is struck through and kept unless hidden (CAL-030).

## Interface

Follows Google Calendar: the week grid, the small month on the left, the event dialog; its Tasks view and the task chips in the grid for the to-dos.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- A holiday provider that fetches public holidays: today `holidaySource` records where a list came from and which edition, and the list is entered. A provider is an outside service by decision 0016
- Where the affected flows and deadlines of a calendar change are shown together: `compare` answers for the deadlines it is given, and a flow shows the version it keeps to; one view over both belongs to Admin's page for business calendars, which is not built
- The Admin page for business calendars and the person's page for working hours, after Google Calendar's working hours and Admin's settings; G4 built the capabilities only
- The screens of Google Calendar's time zone settings named in G4's issue were not captured: the calendar's page comes with L1, and they are measured then, in [docs/ui/calendar.md](../../docs/ui/calendar.md)
- Repetition rules and time zones supported in the first version
- How a planned time goes out over CalDAV: the scheduling extension of VTODO or a derived VEVENT, by the clients in use
