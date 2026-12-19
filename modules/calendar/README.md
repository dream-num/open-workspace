# Calendar

Calendar registers `calendar.occurrence.due` for Flow meeting offsets. Its payload identifies the calendar, event, recurrence and timing. The Flow worker schedules only subscribed occurrences and verifies the current Calendar view when each is due.

Employees can set one private advance reminder per event or series, from its start to one week before. Calendar rechecks current access and occurrence time when the workspace worker delivers it. Programs can subscribe to their own `calendar.reminder.changed` events and read the current lead with `calendar.event.get`. Organization administrators configure the default event notification lead with `calendar.defaultReminderMinutes` (10 minutes by default, matching Google Calendar; also used by Chat's space agent thread reminders in CA6) and whether new events with guests automatically attach Open Meet video conferencing with `calendar.defaultConferencing` (`false` by default, exposed to members and programs on `calendar.calendar.list`). Timed events can repeat in minutes or hours. Both timed and all-day events support daily intervals and larger periods, including monthly date and weekday patterns.

Calendars, events, free and busy, invitations; and Open Calendar's switch between the calendar and its to-dos, which the module `todos` keeps ([decision 0029](../../docs/decisions/0029-calendar-and-todos.md)).

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | L1, L2, G4, G7, BP2, MA10 (Send my agent RSVP), BP34 (Calendar Business Plus parity), in the [roadmap](../../docs/roadmap.md) |
| Requirements | COM-07, COM-08, GLB-012, GLB-027 to GLB-031, GLB-033, GLB-050; [CAL-001, CAL-020 to CAL-024](../../docs/requirements-calendar-todos.md); [CAL-BP-001 to CAL-BP-006](../../docs/requirements-business-plus.md#calendar-parity-bp34) |
| Read first | [Architecture, section 14](../../docs/architecture.md#14-providers-and-connectors), [Google Calendar, measured](../../docs/ui/calendar.md) |
| Depends on | `platform/*`, `modules/authorization` |
| Today | L1 is built on what G4 gave. `server/` keeps calendars and events on the workspace's own store in both databases (migrations 166 and 173): an event is its `EventSeries` of `platform/intl`, expanded for the range and the viewer's zone. It serves `calendar.calendar.*`, `calendar.event.*` (list, get, create, update and delete by this, following or all, iCalendar import and export), `calendar.freebusy.query` and `calendar.access.*`, with their events, over HTTP, MCP, the command line and flows; who sees what is answered by the authorization service through `calendar.calendar`, `calendar.freebusy` and `calendar.event` (`server/access.ts`). G4's time for programs and business calendars are unchanged. `client/` is the Calendar app: day, week and month, the small month, the event dialog and details, people's free and busy, and a calendar's sharing, after Google Calendar. L2: the calendar provides `BUSY_TIME`, and `calendar.freebusy.query` counts the to-dos' planned blocks as busy; the Calendar and Tasks switch sits at the top, remembered; Tasks (`client/Tasks.tsx`) lists the to-dos by list with its filters and pending; the grid draws Due marks and planned blocks (`client/TodoMarks.tsx`), dragged or moved from the keyboard, each without the other; a to-do opens in its panel (`client/TodoPanel.tsx`); all of it through the `todos` capabilities and live from `todos.*`. G7: where the notifications module is installed, invitees are told when they are invited, when the time changes and when the event is cancelled, each in their own language, format region and zone with the event's own time named where it reads otherwise; business keys tell nobody twice (`server/invitations.ts`, GAT-12). An event's details name its own time and zone where they read otherwise than the viewer's. Then: someone can be invited to one occurrence alone (`calendar.event.update` with scope `this` and guests), sees that one and no other, and a change of its time or its cancellation tells everyone invited to it of that occurrence alone; every invitation goes by mail too, written for each recipient by the notifications module, with an iTIP REQUEST or CANCEL that names the occurrence by RECURRENCE-ID in the event's own zone (RFC 5546); `calendar.event.respond` answers for the whole event or one occurrence, or takes a mail program's iTIP REPLY, and an answer for one occurrence holds there (`calendar.event.responded`); the details show Going? Yes, No, Maybe. R5: the calendar provides `CALL_EVENTS`, by which a finished recording is attached to its organizer's events that link its meeting and were on when it started (`server/attachments.ts`). Its client manifest (`client/manifest.tsx`) registers the `calendar.schedule` horizontal `PersonCard` action (`service: "calendar"`, `order: 30`) via `registerPersonAction`, opening a pre-addressed new-event dialog via `#/calendar?invite=<email>` for people and groups with an email address. |

BP2 lets calendar owners create, publish and withdraw weekly or date-specific appointment schedules through six organizer capabilities. Guests can browse a six-week calendar, compare up to seven days of available starts, reserve a slot anonymously and cancel their own booking through the private link sent by email. The event, optional native Meet meeting, booking receipt and queued confirmation commit together on SQLite and PostgreSQL. See the [appointment design](DESIGN.md#bp2-appointment-schedules) for the public data boundary.

Choose **Create → Appointment schedule**. Set the title, duration, weekly hours and time zone. Under **Adjusted availability**, choose a date to replace its hours. Remove all its periods to close that day, or remove the adjustment to follow weekly hours again. Use the week preview to compare hours with busy times on the selected calendar. On a phone, open **Weekly preview** and return with **Back**. Choose **Next** to set the optional public name and format the description. Under **Booking form**, add an optional or required phone number or custom question. **Booking confirmations and reminders** lets you enable or disable guest email reminders and choose up to five times. New drafts start with one reminder a day before the appointment. Under **Video conferencing**, select **Open Meet** or **No video conference**. The default confirmation hides the organizer’s address. **Add invite** includes the organizer’s email in a calendar invitation. Save the draft, publish the page and copy the public link from **Booking pages**. The organization needs outgoing mail and a public workspace URL. Open Meet requires a signed-in account with access to the meeting.

Programs can also read a published page with `calendar.appointment.available` and confirm a chosen time with `calendar.appointment.reserve`. These capabilities target one published page and use the same handler as the unsigned visitor. The guest controls their confirmed booking through the private link in the email.

### Public booking HTTP

A visitor supplies the published page identifier. These routes work without a workspace session. The six organizer operations use the capability registry and its HTTP, MCP, CLI and Flow channels.

| Method and path | Input and outcome |
| --- | --- |
| GET `/workspace-api/bookings/:publicId` | Supply the visitor-local `date` and IANA `timeZone`. Optional `gridStart` adds `availableDates` for a six-week picker and `following` for six days after the requested date. The original single-day `slots` field is unchanged. |
| POST `/workspace-api/bookings/:publicId` | Supply `start`, `expectedVersion`, `name`, `email` and a fresh UUID `requestId`. For published `questions`, send `answers` as `{ id, value }` entries, including each required ID. An unchanged retry of a committed request returns the original receipt. A stale uncommitted offer requires a new selection. |
| POST `/workspace-api/bookings/manage/get` | The guest's email link supplies the private `token` in the request body. The response describes that booking only. |
| POST `/workspace-api/bookings/manage/cancel` | The same private `token` cancels the associated booking and returns its current state. |

Availability and reservation also use the registry for authenticated programs as described below. A recipient with a matching verified account in the workspace can use the booking reference from their signed-in confirmation link with `calendar.booking.get` and `calendar.booking.cancel`. Their Copilot can propose cancelling the same reference and waits for confirmation under the default policy. The separate guest link continues to work for recipients without a verified account. Only the two guest HTTP routes accept its private credential.

## Owns

- Calendars and events in the workspace's own database, behind the calendar contract; outside providers (CalDAV, Google, Microsoft) later
- The Calendar and Tasks switch, and the to-dos' Due marks and planned blocks drawn in the grid from the `todos` capabilities

## Offers to others

Workspace search indexes local event titles, descriptions and locations (SRC-002a). Calendar batches current calendar and event access checks for each result page. It still checks private details, series invitations and program grants per event. Google coexistence calendars and searches for specific occurrences use the live calendar reader.

- `calendar.*` capabilities and events for flows. Grants distinguish free/busy lookup from reading event details. The event grant distinguishes editing from changing attendees, sending invitations and cancelling them. Exporting iCalendar requires `export` (AGP-024, AGP-025).
- Time for programs and business calendars at a version, read by automation's schedules through `calendar.businesscalendar.get`
- `CALL_EVENTS`: what another module attaches to the events a call's origin is held at, a meeting's recording first

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| L1 | Calendars and events on the workspace's own store, the grid following Google Calendar, creating and changing events, free and busy, the `calendar.*` capabilities and events | done |
| L2 | The Calendar and Tasks switch; to-dos' Due marks and planned blocks in the grid, dragging a block changing only its planned time; planned blocks counted as busy | done |
| G4 | Events on the time types: local time, IANA zone, RRULE with exceptions, a policy for daylight saving time; all-day events as dates; business calendars with versions (GAT-14 to GAT-17) | done as far as it goes without the calendar: the event types, series, exceptions and iCalendar are in `platform/intl` (`recurrence.ts`, `icalendar.ts`), where GAT-14 to GAT-16 pass at their level, for L1 to store and draw; business calendars and time for programs are served here (GAT-13, GAT-15, GAT-17) |
| G7 | Each attendee sees an event in their own time zone with the event's named; invitations rendered per recipient (GAT-12); invitations for one occurrence | in progress: built; GAT-12, and an occurrence invited to, changed, cancelled and answered by mail, run over HTTP and MCP on both databases (`apps/api/src/communication-time.test.ts`, `server/invitations.test.ts`); the event's own zone and a guest of one occurrence answering it are in `tests/calendar.spec.ts`, written and not run |
| BP2 | Weekly appointment schedules, conflict-checked anonymous reservations, a private event, a Meet link and email confirmation | in progress. The real HTTP, MCP and SMTP paths run on both database adapters. Guests choose a local time in the public desktop or phone page, book it, receive the real SMTP confirmation and cancel through their private link. Calendar owners can edit weekly hours, date adjustments, limits, formatted descriptions, booking questions and email reminders, publish a draft, share its link or withdraw it from Booking pages. The native mail test (`apps/api/src/workspace-mail-native.test.ts`) signs into the guest's own Inbox and verifies a single confirmation, the organizer's Meet and private cancellation through a repeated booking. |
| BP34 | Conference rooms, buildings and bookable equipment (`calendar.building.*`, `calendar.resource.*`, Admin › Apps › Calendar resources, conflict-preventing auto-accept/decline); repeating & per-day working location (`calendar.worklocation.*`) and out-of-office / focus-time auto-decline; personal Time Insights (`calendar.insights.get`); shared team calendars (`calendar.calendar.discover`, `subscribe`, `unsubscribe`, group sharing); automatic events from Mail (`calendar.mail.*` via capability registry with provenance & idempotency); smart AI scheduling assistant (`calendar.ai.schedule` for group scheduling, rooms and rescheduling) | done (migration 540 on SQLite and PostgreSQL; verified over HTTP and MCP in `apps/api/src/calendar-bp34.test.ts` and in Chrome in `tests/calendar-bp34.spec.ts`). |
| BP81 | Calendar providers for coexistence (Part CL — CL.1, CL.2, AC 17): four providers (`workspace`, `google`, `microsoft`, `caldav`) with declared abilities, sealed credentials, minimal busy-span cache (zero outside event copies, zero outside transcript/chat ingestion), Part K attention hold during outside meetings, leak-free two-way free/busy, org+user gated write-back, Admin › Apps › Calendar UI, and zero-model operation | done (migrations 710–711 on SQLite and PostgreSQL; verified in `modules/calendar/server/providers/providers.test.ts`, `apps/api/src/calendar-coexistence-bp81.test.ts`, and `tests/calendar-coexistence.spec.ts`). |
| BP81, BP83, BP88 | Calendar coexistence providers (Google Calendar, Microsoft 365, CalDAV; `BP81`), decision availability and cadence integration (`BP83`), and `calendarEvent` anchors (`BP88`) | planned |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

For Google sign-in, enable the Calendar API, register a Google web client with the redirect URI shown under **Admin → Apps → Calendar** and enter its client ID and secret there. The redirect uses the configured workspace origin (HTTPS, or HTTP on loopback). Leave the provider endpoint empty. Members choose **External calendars → Connect with Google**. Availability needs calendar list and free/busy access. Event access requires the member and organization to allow writing. Meeting sync still needs a separate calendar selection and opt-in.

Calendar renews Google access automatically. If Google rejects renewal, the owner receives a notification that opens sign-in for the same account. Reconnecting keeps the selected calendar and its private data. Signing in with a different Google account leaves the original connection paused. Existing manually supplied credentials still use manual replacement because they do not establish a verified Google identity.

Google coexistence reads availability on the configured calendar ID. With organization and personal write consent, creating an event can send a copy to that calendar, including its recurrence rule, all-day dates and an attached Open Meet link when the workspace has a public URL. Later edits, cancellations and guest replies are not reconciled between the two copies. Incoming Google events contribute busy spans only.

## Rules here

- An invitation gives no access to a file it links
- Read-only, free and busy only, and details visible are three different answers
- An event keeps its local time and its time zone; a person's time zone changes how it is shown, never when it is
- Tasks shows source links on the board and in the detail panel. The personal calendar shows owned space tasks and lets each reader opt into displaying followed tasks in the view menu.
- To-dos are the `todos` module's: the calendar reads them through its capabilities, never its tables, and dragging a block never moves a due date

### Suggest a time for two people

For a new timed event on a person’s primary calendar, adding one other member offers **Suggest a time**. An administrator first configures and enables the Calendar scheduling model. HTTP, MCP, CLI and flows can call `calendar.scheduling.suggest` with the guest, date, preferred start, zone and duration. The result names a joint opening, reports that no time fits, or reports unavailable access. Choosing the suggestion updates the open draft. **Save** writes the event and sends its invitations.

For personal follow-up, `calendar.scheduling.personal` finds the first free working-hour opening of a requested length on a date in the employee’s selected zone. It uses the same availability calculation as joint scheduling and needs no model. `calendar.scheduling.reserve` creates an exact private hold after checking the current clock and availability under the Calendar write fence. An occupied or past slot returns unavailable. Both operations are offered through HTTP, MCP, the CLI and Flows.

Members can separately enable ongoing Google meeting synchronization on one writable Google calendar under **External calendars**. The selected calendar appears as a private native calendar. Imported meeting details, conferencing and guest responses stay on it. The default availability connection continues to cache only busy spans.

A private Google calendar defers a meeting when both copies have changed. Its owner receives a Calendar notification naming the meeting. For two different times on the same recurring occurrence, the notification opens the event details, where the organizer can keep the OWS time or the Google time for that occurrence. Other meetings continue to sync in both directions.

An organizer can invite an extra guest to just one occurrence on the private Google calendar. The event details show the room, video link, guest list and replies for that date. **External calendars** shows the number of meetings still pending after a refresh and points to their notifications.
