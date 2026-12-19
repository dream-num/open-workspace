# Calendar: technical design

For indexed search, the PostgreSQL repository can read a page of series and their calendars together in one workspace. The Calendar service retains its original checks for virtual calendars, sync state, invitations, occurrence visibility and grants. No decision is shared between candidate selection and release.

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

Given only `ids`, `calendar.event.list` resolves up to 100 known series at once. The calendar and event placements are checked together. Missing and busy-only entries are omitted, and guest-list visibility applies to each result. Only schedule fields, visible participant ids, attachment references and resource bookings are returned. The range form still expands recurring events and exceptions. The local search index continues to exclude provider calendars and single-occurrence invitations.

### Built with L1

Calendars and events on the workspace's own store, in `server/service.ts` with their schemas in `server/definitions.ts`. The page reads the same answers; their shapes are repeated in `client/api.ts` until L2 needs them on a second side and they move to `contracts/`.

```ts
interface CalendarRecord { id; owner; name; description?; color; timeZone?; primary; organization: "none" | "freeBusy" | "read"; version }
interface EventRecord {
  id; calendar; series: EventSeries;                       // platform/intl: kind of time, zone and policy, RRULE, exdates, rdates, overrides, uid
  title; description?; location?; attendees: string[]; attachments: { type; id }[];
  busy: boolean; visibility: "default" | "public" | "private";
  source?: { timeZone?; kept?; keptComponents? };          // what an imported event said that is not modelled, written back as it came
  defaults?: string[];                                     // settings left to their defaults, such as dst
  firstAt; lastAt: number | null;                          // only where occurrences can fall, with two days to spare; never the occurrences
  version;
}
```

A person's own calendar is `primary:<id>`, there for every member and kept once something is put in it or changed about it.

| Capability | Does | Channels |
| --- | --- | --- |
| `calendar.calendar.list`, `create`, `update`, `delete` | The caller's calendars with their level; a calendar of one's own; name, color, zone and what the organization sees; deleting one made by the caller, never the own one | all |
| `calendar.event.list` | Occurrences between two instants for a viewer's zone, at most 400 days; without calendars, everything the caller reads and their invitations | all |
| `calendar.event.get` | One event with its series; a private one is busy only for whoever merely reads its calendar | all |
| `calendar.reminder.set` | Sets or clears the caller’s own lead time for a readable event or series. Migration 311 holds independent selections. The worker rechecks current access, RSVP, exceptions and time before notifying that person. | all |
| `calendar.event.create` | An event in a calendar the caller writes to. A start the clocks skip or repeat is refused with the reason and the choices until `dst` chooses; without one, the start must exist once and later occurrences are read as RFC 5545 reads them, and a flow's default is skip and earlier (GLB-030); either way `defaults` says what was left | all |
| `calendar.event.update`, `delete` | From `expectedVersion`. `scope`: `all`, `this` (an override of its time, or an exdate), `following` (`splitSeries`: the series ends before, and a new event with its own uid starts there). A new time for the whole series drops the single changes named by the old starts and lists them in `dropped` | all |
| `calendar.event.import`, `export` | `importICalendar` and `exportICalendar`; a UID that is there already updates its event, never doubles it | all |
| `calendar.freebusy.query` | Merged busy intervals of people's own calendars or of calendars, free events left out, and a person's working hours with their version (GLB-033); `unavailable` for what is not shared | all |
| `calendar.access.list`, `share`, `remove` | Google Calendar's four levels: `freeBusy` a viewer of `calendar.freebusy`; `read`, `write`, `manage` a viewer, editor or manager of `calendar.calendar` | all |

A date-only series uses a date-based rule. A timed event can also use minute and hour intervals. If an imported iCalendar file pairs a date-only start with a sub-day rule, the source rule is preserved for export, the import reports the difference and Calendar shows the start without expanding it.

The reminder lead is a whole number of minutes from 0 through 10,080. A changed selection leaves the shared event version alone and emits `calendar.reminder.changed` for its owner. Its subject is that person's permanent reminder collection. The payload contains the event id and whether the reminder was enabled, updated or disabled. History, live delivery and Flow check the private audience. A waiting Flow checks the person's current organization membership before it can continue. An invited active guest can use their own event reminder. Reading the lead or shared event details still requires current access. Repeating the same selection emits nothing. The worker schedules future reminder deadlines in six-hour windows. When a new or changed event is already inside its lead, it can notify for the nearest upcoming occurrence. A durable notification key covers each person, event, occurrence and start time through retries. Floating and all-day reminders use the recipient's current zone. The notification provider applies the person's channel preferences. Per-event email routing and multiple advance times remain separate work.

Events, each about `calendar.calendar` with the calendar's id as subject, so the live channel asks whether a reader may read the calendar before it sends one: `calendar.calendar.created`, `.updated`, `.deleted`; `calendar.event.created`, `.updated`, `.deleted` (with `scope` and `recurrenceId`, `imported` from iCalendar); `calendar.access.changed`. They carry ids and the names of fields, never titles or times.

Who sees what (`server/access.ts`, AUTH-13): three resource types of the authorization service. `calendar.calendar` places the calendar with its owner, and its organization setting `read` as a container's viewer role for members; `calendar.freebusy` takes whatever role the caller has on the calendar, a viewer's for members where the organization sees free and busy, and its own grants; `calendar.event` takes the calendar's role, or a viewer's for whoever the event invites. A linked file is checked as a file, by Drive, so an invitation opens nothing (AT-36).

An event can store a color, formatted description lines alongside the searchable plain text, and guest permissions. Only directly invited people acting in person can exercise those permissions. A guest with permission to modify can change the title, location and description. Inviting adds people to the existing list. Neither action changes calendar membership. When the list is hidden, readers see only their own attendance and reply, and each invitation carries only its recipient as an iTIP attendee. Existing events without these permissions keep their original access.

An automatic decline copies the matching absence's message into the reply at the time of the conflict. The organizer and the respondent can read it in the event details. Other guests receive only the status. Recurring invitations can carry a different reply for each occurrence. Replacing a reply clears its old note. The message stays out of the shared event stream.

The provider sketch below stays a sketch: the workspace's own store is the only provider, and the shape is settled when CalDAV comes.

```ts
interface CalendarProvider { supports: { write: boolean; freeBusy: boolean }; events(context, range): Promise<CalendarEvent[]>; freeBusy(context, people, range): Promise<Busy[]> }
// The first provider is the workspace's own store (decision 0029); CalDAV, Google and Microsoft come later.

// In the core (`BUSY_TIME`, platform/server-core/src/busy.ts), built with L2: the calendar provides the registry, the
// `todos` module registers its planned blocks, and free and busy asks each source only for people whose free and busy
// the caller may see. A source answers spans, never what they are.
interface BusySource { module: string; busy(context, people, range): Promise<Map<string, BusySpan[]>> }
```

Where L2 goes: the port for busy time is read in `calendar.freebusy.query` (service.ts, where each calendar's spans are merged); due marks and planned blocks are drawn beside `layOut` in `client/layout.ts` and `TimeGrid` in `client/Calendar.tsx`; the Calendar and Tasks switch sits in the bar's navigation there.

The to-dos are the `todos` module's, built with L2: their shape and capabilities are in [its design](../todos/DESIGN.md). The sketch L2 started from:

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
- Built with L1 (migration 173): `calendar_calendars` (organization, id, owner, whether it is the person's own, the rest as JSON text, version), `calendar_events` (organization, id, calendar, uid unique in its calendar, the series and details as JSON text, `first_at` and `last_at`, version) and `calendar_event_attendees` (who each event invites), the first provider
- `calendar_connections`: outside providers, later
- The `todos` module's `todo_lists`, `todos` and `todo_people`, its own (migration 181)

## How it works

- Read-only, free and busy only, and details visible are three different answers.
- A date worked out in working days, and a schedule that keeps to working days, name the calendar's version. A new version rewrites nothing: `compare` lists what it would move, and whoever owns the result moves it (GLB-033).
- A zone is never taken from the server: left out, it is the caller's resolved time zone, and a caller without one is asked to name it.
- The top of Open Calendar switches between Calendar and Tasks; both pages share the header, and the choice is remembered (CAL-001).
- A to-do with a due date is drawn as a Due mark, in the day's all-day row without a time and at its time in the grid with one, taking no height and no busy time; one with a planned time as a block apart from events. Dragging or stretching the block calls `todos.item.schedule`; dragging the Due mark calls `todos.item.update` with the due date; "Remove from calendar" calls `todos.item.unschedule` (CAL-020 to CAL-022).
- Changes reach every open view through the live channel (K2) as `todos.item.*` events; done is struck through and kept unless hidden (CAL-030).

### Built with L2

- `client/todos.ts` asks the `todos` capabilities; `client/tasks-layout.ts` works out, without a browser, where Due marks and blocks go and what a drag changes: a block moved on the viewer's wall clock is sent back in its own zone, never shorter than a quarter of an hour; a due time is moved in its own zone, a due date by days.
- The grid lays planned blocks out with events, side by side; a due date is a mark under the all-day events of its day, a due time a 2px line at its minute with its label, taking no height. Each is dragged with the pointer or moved with the arrows (a quarter of an hour, a day; Shift stretches a block), and opens the to-do's panel when pressed. The month view shows them as chips.
- Create offers Event and Task. The view menu can hide completed tasks and show followed tasks. Space tasks and tasks shared through @ enter the personal grid for their owner by default. The viewer's separate choice to display followed work is stored per account on the device.
- Task rows and details share `TodoSourceLink` (CAL-013). For visible links only, the page uses the reader's live file metadata, Chat conversation without preview or Mail thread without marking it read. Only the name is displayed. Loss of source access disables the link.
- The Tasks view (`client/Tasks.tsx`): the filters of CAL-004, pending at the top with its count, one card per list shown, reordering by dragging or Alt with the arrows, and the panel (`client/TodoPanel.tsx`) with the due date and time, the planned time, the repetition, the list, steps, related members picked with @ in the notes or with the people picker, assigning, and the source.

### Built with G7

- **Invitations** (`server/invitations.ts`; GLB-025, GLB-028, GAT-12). Through the port `NOTIFICATIONS`, optional: a message id of the calendar's own catalog (`calendar.invitation.new`, `.changed`, `.cancelled`, with `.when` as the body) and typed parameters, never a sentence. A zoned time or an instant is one instant for every reader, with the event's zone to name; a date is the same date for everyone (GLB-029) and a floating time each reader's wall clock, so for those the recipients are grouped by the zone `LOCALIZATION` resolves for them and each group is given the moment that reads so there. Keys: `calendar:<event>:invited` once per invitee for good, `calendar:<event>:changed:<version>` per change of time, `calendar:<event>:cancelled`; an unread invitation is withdrawn when the event is cancelled. What each recipient is told is worked out before the change and told inside its transaction. The event is never written to.
- **One occurrence** (G7, RFC 5546). `EventRecord.occurrences` keeps who is invited to one occurrence alone, by its `recurrenceId`, and `EventRecord.responses` what invitees answered, for the whole event or one occurrence; both in the event's JSON, their invitees in `calendar_event_attendees` too, so that their invitations are found, with no migration. `calendar.event.update` with scope `this` takes guests beside the time: those not invited to every occurrence are invited to that one, under `calendar:<event>:invited:<occurrence>`, with the titles `calendar.invitation.newOccurrence` and the occurrence's own start; someone invited to every occurrence is taken off with scope `all`. A new time for that occurrence tells everyone invited to it (`changedOccurrence`), and `calendar.event.delete` with scope `this` tells them it is cancelled (`cancelledOccurrence`, `calendar:<event>:cancelled:<occurrence>`). They see that occurrence in `calendar.event.list` and no other. A new time for the whole series, or a split, drops the guests and answers of occurrences named by the old starts and lists them in `dropped`; the following part takes those after the split.
- **By mail.** Every invitation asks the notifications module to send it by mail too, which writes it for each recipient. It carries the iTIP object (`writeItip` of platform/intl): a REQUEST, or a CANCEL, with UID, SEQUENCE (the event's version), ORGANIZER (who made the event) and the ATTENDEEs with the addresses the directory gives; a whole event with its RRULE, exceptions and changed occurrences, one occurrence with RECURRENCE-ID and its own DTSTART and DTEND, in the event's own zone. The object is the same for every recipient; the mail's text is in each one's zone.
- **Answers.** `calendar.event.respond` keeps the caller's answer for the whole event or the occurrence named; an answer for one occurrence holds there over the one for the whole event (RFC 5546's instance over master), and `OccurrenceView.response` gives the caller's. Given an iTIP REPLY as `ics`, the event is found by its UID, its ATTENDEE must be the caller's own address and its RECURRENCE-ID, in whatever zone it was written, names the occurrence (`occurrenceIdOf`). The answer is read and written again inside one transaction, without a new version, so that the organizer's open changes are not refused for it.
- **The event's own zone** in its details (`ownTimeText` in `client/format.ts`): under the viewer's time, where the event was planned in a zone that reads otherwise.

### Built with R5: a meeting's recording on its event

- **`CALL_EVENTS`** (`server/attachments.ts`; port in `platform/server-core/src/calls.ts`). Google Meet attaches a recording started at the scheduled time to its meeting's Calendar event. The recording module asks, as the meeting's organizer, with the meeting, the instant the recording started and its Drive file: each event of the organizer's own calendars that links the meeting among its attachments (`{ type: "meet.meeting", id }`) and has an occurrence on at that instant gets the file among its attachments, once, at the next version, with `calendar.event.updated` naming `attachments`. Only the organizer's own calendars are looked in, so nothing lets one person change another's calendar, and the attachment opens nothing for the event's guests: Drive decides (COM-07).

## Interface

Follows Google Calendar (docs/ui/calendar.md): the bar of every app with Today, the arrows, the period and a view menu of day, week and month; Create, the small month, "Search for people" for others' free and busy, My calendars and Other calendars on the left, as a drawer on a phone; the grid on a white panel at 48px an hour, the all-day row, today's circle and the red line of now; the month with its cells. An event opens its details (`Dialogs.tsx`); Edit opens the event dialog (`EventDialog.tsx`), which holds everything the full event page has. A change or deletion of a repeating event asks This event, This and following events or All events. When the server refuses a start the clocks skip or repeat, the dialog shows its reason and the choices and saves only once one is chosen. A calendar's ⋮ opens its sharing at the four levels and what the organization sees. Its Tasks view and the to-dos in the grid came with L2, above.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

## Open

- **G7 left open.** Deleting the following occurrences tells nobody, and someone taken off an event, or off one occurrence, is not told. An answer is not told to the organizer, and replies by mail reach the workspace only when a program hands them to `calendar.event.respond`: no inbound mail is read. A guest of one occurrence is kept apart from a whole event's guests, so a title or a description of one occurrence still cannot change (see below). An all-day invitation is given as noon of its date in the zone the recipient had when it was sent; a reader who moves far enough before reading may see the date before or after, until the notification's parameters carry a plain date of their own (the notifications module's to add). Invitations by mail to people outside the organization are not built. The event's own time in the details was not compared with Google Calendar's screen.
- Whether an invitation counts as busy in the invitee's free and busy: today an event is busy in its own calendar's free and busy only, whatever the invitee answered (G7 keeps the answers)
- The Going? row was built after Google Calendar's without measuring it: the machine it was built on had no access to Google's products
- One occurrence changes only its time and its guests with scope `this`: a title or a description of one occurrence would need fields beside `SeriesOverride` of platform/intl
- Additional reminder channels and working locations remain open here. Personal reminders use the workspace notification inbox, and BP2 covers appointment schedules and booking pages. For video conferencing, `EventDialog` lets people attach or remove an Open Meet meeting (`{ type: "meet.meeting", id }`, created via `meet.meeting.create` on save when Meet is installed), automatically switches conferencing to pending when a guest is added to a new event if the administrator enabled `calendar.defaultConferencing` (respecting explicit removal), and `EventDetails` opens it directly (`Dialogs.tsx`, R5 `server/attachments.ts`).
- The event dialog opens in the middle of the page, not beside the slot as Google Calendar's does, and "More options" has no page of its own: the dialog holds every field. Dragging to make or move an event is not built
- Others' calendars the organization reads (`organization: "read"`) are not listed unless shared by name: Google Calendar's "subscribe to calendar" is not built

- A holiday provider that fetches public holidays: today `holidaySource` records where a list came from and which edition, and the list is entered. A provider is an outside service by decision 0016
- Where the affected flows and deadlines of a calendar change are shown together: `compare` answers for the deadlines it is given, and a flow shows the version it keeps to; one view over both belongs to Admin's page for business calendars, which is not built
- The Admin page for business calendars and the person's page for working hours, after Google Calendar's working hours and Admin's settings; G4 built the capabilities only
- The screens of Google Calendar's time zone settings named in G4's issue were not captured: the calendar's page comes with L1, and they are measured then, in [docs/ui/calendar.md](../../docs/ui/calendar.md)
- Repetition rules and time zones supported in the first version
- How a planned time goes out over CalDAV: the scheduling extension of VTODO or a derived VEVENT, by the clients in use
- Dragging a to-do from Tasks onto the grid (CAL-021): Tasks and the grid are two views behind the switch, so the planned time is chosen in the to-do's panel; Google's Tasks side panel beside the grid comes with the side panel of other apps
- Dragging a Due mark or a block in the month view: they open their panel there; the week and the day move them
- Google Calendar's Tasks view and task chips were measured on 2026-11-23 (docs/ui/calendar.md); L2 was built from those measures without putting the two side by side

## BP2 appointment schedules

The organizer edits availability and booking details in two steps. Both steps keep one draft until the explicit save. The week preview draws the weekly intervals and date-specific replacements in the draft zone, with one division per appointment. It queries Calendar free/busy for the selected calendar and week, without event titles. The public endpoint remains authoritative for actual starts, including date bounds, clock changes, buffers and daily limits.

An organizer publishes a named booking page for their own calendar. They set the appointment duration, IANA time zone, weekly intervals, minimum lead time, maximum advance, time between appointments and optional maximum bookings per day. A public link is an opaque page identifier. It lists the published title, optional public host name, description, time zone, duration and available starts in the visitor's chosen zone. The public name is an optional schedule setting stored with the schedule. Existing schedules keep the generic calendar label until explicitly edited. No account profile is queried by the public page.

A schedule can replace the weekly periods on individual dates with `adjustments`. Each date occurs once, in the organizer's zone. An empty period list closes that day. A date with periods can open an otherwise closed day, even when there is no weekly pattern. Remove the adjustment to restore the pattern. The preview, availability and reservation use the same precedence.

The optional `questions` array holds stable IDs and labels. Guest `answers` refer to that version's IDs. Unknown IDs, duplicates and missing required answers are refused. Answers are ordered by ID for request replay and appear on the private organizer event, never on the public page or receipt. The editor supports one phone field and custom text questions. The workspace limits the form to ten additional fields with 300 characters per answer to bound the public request. The existing verification challenge remains mandatory.

Formatted descriptions are lines with optional list markers and runs of text, emphasis and absolute HTTP(S) links. Calendar derives the plain `description` from `descriptionLines` when present. Neither HTML nor editor state travels as markup. Guest pages render the runs. Plain email, event descriptions and invitations keep the readable text and link destinations. The organizer's event stores contact details and answers first, then as much of the description as fits the 8,000-character event limit.

A booking snapshots the future leads in `reminderMinutes`. Omitting them leaves older schedules unchanged. The editor starts new schedules with 1,440 minutes and accepts up to five distinct whole-minute leads from zero through four weeks. Each `calendar.booking.remind` task carries only the booking ID and lead. Its deadline is the start instant minus the lead. The worker checks membership, calendar ownership, cancellation, event bounds and module state again. If several deadlines have passed, only the most recent applies. Advance notices expire at the start and a start-time notice has the same one-minute grace as a personal reminder. The worker consumes that lead and older leads in the transaction that queues the sealed message. Cancellation or event removal before that transaction suppresses the reminder. An edit or withdrawal of the public page does not change existing reservations. No private management token is retained for reminders. The existing JSON records on both databases accept the optional properties without a migration.

The optional `gridStart` on the HTTP query and `calendar.appointment.available` selects 42 visitor-local dates. The requested date must be within the first 37 cells. One busy-range read covers the picker and the requested seven days, even if the last day falls outside the picker. For dates outside the rolling week only the existence of a start is returned. Without `gridStart`, callers still receive one day. The client searches forward only on request, in bounded six-week increments up to one year. The response carries no event titles, descriptions, guest addresses, details of the organizer's other commitments or private calendar id. Google's [appointment schedule settings](https://support.google.com/calendar/answer/10729749?hl=en) describe the corresponding organizer controls.

Windows run from the start minute through the exclusive end minute on an organizer-local weekday (ISO Monday = 1). Midnight at the end of a day is minute 1440. A start is aligned to the appointment duration from the start of its window. The duration is elapsed time. The visitor's date selects the starting instant even when the visit ends on their next day. A clock gap offers no nonexistent start. A repeated start can name two distinct instants, each shown with its offset. A slot must remain within published hours throughout. All intervals are half-open, so an event that ends the moment a slot begins leaves it available when the buffer is zero. A nonzero buffer separates a proposed slot from a neighboring commitment; the booking operation also respects the buffer already promised by an earlier booking. The daily limit counts confirmed appointments for this schedule by the organizer's local start date. Existing busy events, recurring exceptions and planned busy blocks contribute time only.

The published link is `/#/bookings/<publicId>`. The public page and its mail-linked cancellation page open independently of a signed-in workspace, using release language packs and requests with credentials omitted. A visitor supplies their name, confirmation address, chosen instant, the version of the schedule they viewed and an opaque request id. Before the first reservation, the booking service checks that version and the slot's availability under the same calendar write fence used to serialize competing bookings on different pages belonging to that calendar. An uncommitted stale offer asks the visitor to choose again. A repeated request with identical input reuses its committed booking, event, meeting and notification, even after the organizer edits the schedule. Reusing a request id for changed guest details or another slot is a conflict. Withdrawn pages accept no new bookings. A private management link identifies one booking and is sent to its guest by the configured organization mail service. It gives no access to a calendar or to another guest's booking.

Schedules without a `conferencing` setting keep their original Open Meet behavior. Choosing `none` skips the meeting provider entirely. A linked meeting follows the same event schedule projection as a regular Calendar event, so cancellation invalidates the room. A private guest read returns the original page ID for rebooking. It includes the guest's details and any meeting code only while the booking is active. Neither an anonymous reservation receipt nor a program read includes those fields.

The organizer can opt into sharing their own email address through `includeInvitation`. Calendar saves this address on the booking to pair an iTIP REQUEST with a later CANCEL, using the event ID as UID. The private management link stays in the mail body. The transaction that cancels the appointment releases the slot before attempting a single guest cancellation notification. A mail outage can prevent that notification without blocking cancellation.

Programs in the workspace can use `calendar.appointment.available` with a public page identifier, visitor-local date and IANA zone. `calendar.appointment.reserve` takes that identifier and the same versioned guest input as the public HTTP route. The grant resource is the current public booking page, so it confers no access to the owner's calendar. A new publication requires a new item grant. The external action follows the workspace's existing consent policy. The program receives a receipt, and the guest receives the private management credential in the confirmation email.

## Suggest a time for two people

A timed, unsaved event on the caller’s own calendar can ask for a suggestion on its chosen date. The request binds the other member, local date, preferred start, duration, zone and optional timing preference. Calendar reads only authorized availability. Busy and working intervals are evaluated by Calendar, including working-day exceptions where supplied. When either person’s availability cannot be checked, no time is suggested. The configured workspace model ranks candidate times. It receives the timing preference and candidate times without either person’s name, event titles or calendar contents. Immediately before dispatch to each model, Calendar rechecks the current program grant, membership and every joint opening in the prepared prompt. A withdrawn opening prevents transmission. Before returning the chosen slot, Calendar checks that both people can still be checked and that the full duration is still free. The desktop draft offers a separate action to apply a suggestion. Only the existing event Save can create the event or invite a guest.


### Verified recipient cancellation (BP2, owner decision 2026-11-29)

A booking confirmation includes a signed-in Calendar link with the booking's non-secret record ID beside its private guest link. A person or their authorized assistant can read or cancel that one booking through `calendar.booking.get` or `calendar.booking.cancel`. The only input is the booking ID. The original workspace and the current actor's verified account address must match the reservation. An administrator, an unverified profile, and a different mailbox have no additional standing. Revocation applies to retries. Both the account and guest-link paths share the same serialized event deletion and leave the same cancelled receipt.

A personal opening uses the caller’s selected time zone, their current working hours and the same recurrence, invitation and busy-source checks as joint scheduling. With no saved hours, the existing personal agent default is Monday through Friday, 09:00–17:00 in that zone. A reservation locks Calendar, evaluates the exact interval again using the current clock, and creates one private event with no guests. The result reports unavailable when a timing or access check no longer holds.

Calendar also declares the organization settings `calendar.defaultReminderMinutes` (default 10 minutes, Google Calendar's default event notification) so downstream features such as Chat space-agent meeting reminders (CA6, AGH-252) read the calendar's configured default lead without importing Calendar, and `calendar.defaultConferencing` (default `false`) so administrators can enable automatic Open Meet video conferencing for new events with guests (`defaultConferencing: true` on `calendar.calendar.list`, applied in `EventDialog` unless removed).

### Opt-in private Google calendar

A member with organization and personal write access selects one writable Google calendar. The server binds its ID to a separate owner-only Calendar record. The account owner can pause reconciliation or disconnect the account. Existing availability connections retain the free/busy projection. The details mode imports default events, attendee addresses, responses, conference URLs and recurrence exceptions. The meeting transport uses the selected calendar for every read and write.

Each linked series carries a remote ID, ETag and native revision. Native cancellations record an explicit pending deletion. Polling uses Google's incremental cursor, enumerates all pages on expiry and commits the cursor after both directions finish. Local edits use conditional remote writes. The worker groups changes by series. It defers the conflicting series and its incoming changes in the private calendar checkpoint, advances the cursor for unrelated meetings, and sends the owner a keyed attention notification. Before writing a moved occurrence, it checks its last acknowledged revision or the original generated interval, then uses a conditional write. A queued refresh checks the member, account and permissions again, including when the Calendar page is closed.

For a conflicting occurrence time, `calendar.conflict.get` returns the two intervals and a revision bound to the checkpoint, occurrence and both copies. The private owner can call `calendar.conflict.resolve` with that revision to keep either time. Keeping OWS conditionally patches only the instance start and end. Keeping Google updates the single native override. A short transaction records the accepted choice before the call to Google. Another process can complete the same decision after an interruption. Google requests run outside database locks and use the observed instance ETag. The series and unrelated pending changes keep their own reconciliation state.

Google instance acknowledgements carry the room, conference URL, roster completeness and emails of extra guests in the existing event JSON. For older records, the next sync retrieves missing instance details by ID even if the cursor has advanced or the ETag is unchanged. An empty string on a refreshed instance clears it. The event exposes additional guests, excluded series guest IDs and unanswered IDs per recurrence ID. Searches use the effective room and roster. A full response can complete a partial roster at the same ETag. An organizer changes only the identified instance, retaining Google's other attendee objects and replies. A partial roster cannot acknowledge a local guest edit. The enabled account reports the number of deferred meetings in its private checkpoint, independently of the number of provider changes.

### Google offline access (BP81, notice and carry out)

`calendar.google.authorize` returns a browser URL. The authorization code flow uses [Google offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline), S256 PKCE and ten-minute signed state bound to the member, workspace, redirect, provider settings, requested access and previous grant. Only a direct member may start or finish. The authenticated callback runs `calendar.google.finish` over HTTP, emits `calendar.google.authorized` and redirects without the code. The server checks granted scopes and identifies the member by the primary calendar ID. The selected meeting calendar may have a different ID.

The existing sealed account credential holds both tokens and expiry. SQLite and PostgreSQL need no schema change. The five-minute Calendar job also checks availability-only grants. Requests renew within one minute of expiry or retry a 401 once. Concurrent callers share a request per process. A short, expiring lease inside the sealed grant coordinates workers. Transactions compare lease ownership before writing a result or marking a rejection. Network failures remain retryable. A rejected grant pauses that account and gives its owner one reconnect notification per consent. Consent replacement or disconnection withdraws an unread reminder. Removing personal write consent pauses the private calendar without deleting its data.
