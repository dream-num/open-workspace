# Calendar, compared with Google Calendar

The calendar module ([modules/calendar](../../modules/calendar/README.md)) draws its page from these measures since L1 (`modules/calendar/client/calendar.css`); what it follows and what it does not is under [In the workspace](#in-the-workspace).

Read from Google Calendar on 2026-11-20, week view, in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account: the event dialog was opened on an empty slot and closed with Esc, which saves nothing. None of the account's content is recorded here.

## The week

| Part | Google Calendar |
| --- | --- |
| Top bar | 64px high. Main drawer button 48px at x=12; the logo and the product name from x=64. "Today": outlined, 90×40 at x=254, radius 20px, border `#747775`, 14px/500 `#1f1f1f`, padding 0 24px. Previous and next week: 32px round at x=364 and x=396. The title, "November 2026", in 22px/28px/400 at x=448. On the right: Search, Support and Settings as 40px round buttons; the view menu, outlined like "Today", 100×40 with "Week" and an arrow; a segmented switch between Calendar and Tasks, 54 and 53 by 40; the launcher and the account picture |
| Create | At (16, 76), 136×56, radius 16px, white with a shadow, "+ Create" and an arrow: the same button as Drive's New |
| Small month | 215px wide at (19, 193). Today is a 24px circle in `#0b57d0` with a white number |
| Side column | A "Search for people" field; the headings "Booking pages", "My calendars" and "Other calendars" in 14px/500 `#1f1f1f` at x=28. A calendar is a row 221×32 at x=12, radius 40px, with a checkbox (32px target) in the calendar's color and its name in 14px |
| Grid panel | White from x=256 to the side panel, radius 28px, 8px padding on the left |
| Day headings | 84px high. The weekday in 11px/32px/500 `#444746`, the date in 26px/46px/400 `#444746`. Today's date sits in a 46px circle of `#0b57d0`, white |
| Hours | 48px an hour. Labels in 11px/16px/500 `#444746` in a 48px column from x=264. Lines 1px `#dde3ea` |
| Now | A 2px line of `#db372d` across today's column, with a 12px dot at its left end |
| Side panel | 56px wide at the right edge, as in Gmail |

## The event dialog

| Part | Google Calendar |
| --- | --- |
| Dialog | 448px wide, radius 28px, shadow `0 3px 4px rgba(0,0,0,.14), 0 3px 3px -2px rgba(0,0,0,.12), 0 1px 8px rgba(0,0,0,.2)`, next to the slot that was clicked. Close as a 28px round button at the top right |
| Title | A field in 22px/28px `#1f1f1f`, 364px wide |
| Kind | Event, Task, Appointment schedule as chips 36px high, radius 8px, 14px/500; the chosen one `#c2e7ff` with `#004a77` |
| Rows | 40px high (52px for two lines), a 20px icon at +24, text in 14px/20px `#1f1f1f`: the date and times, Add guests, Add Google Meet video conferencing, Add location, Add description or a Google Drive attachment, the calendar with busy and visibility |
| Buttons | "More options" as a text button, Save filled in `#0b57d0`, white 14px/500, 40px high, radius 20px, padding 0 24px, at the bottom right |

## Measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) in a wider window (1868×1041 CSS pixels), light theme. One event ("Measure event") and one task ("Measure task") were created to see them drawn; nothing else in the account is recorded.

### Views

| Part | Google Calendar |
| --- | --- |
| First visit | An alert dialog 650×409 on `#e9eef6`, radius 8px, a shadow, over a 50% black scrim: "Set your working location to help with hybrid work" 400 22px/28px `#1f1f1f`, a line of 14px, then three option cards 194×142, white, radius 12px, 1px `#c4c7c5` (Office, Home, Multiple locations, each with a radio and a line); "Not now" (500 14px/36px `#444746`) and "Done" (disabled at 38%). A popover by the side column introduces booking pages: 448×440, white, radius 28px, a light blue illustration, a 400 24px/32px title, "Edit" as a text button 64×40 and "Preview & share" filled 153×40 `#0b57d0`, radius 20px |
| Side column | Under the small month: "Meet with…" and "Search for people"; "Booking pages" with a + and the page with a "New" chip; "Time insights" with the range, the hours in meetings and "More insights"; My calendars (the person's, Birthdays, Tasks); Other calendars (a holiday calendar) |
| Month | Weekday heads in a 28px row, 500 11px/20px `#444746`, uppercase. Five rows of cells (219×187 at this width) with 1px lines; the date at the top centre of each, 500 12px/16px, `#1f1f1f` in the month and `#444746` outside it, the first of a month written "Nov 1"; today is a 24px `#0b57d0` circle with a white 500 12px/24px number |
| Day | One column. The head: the weekday 500 11px/32px `#0b57d0` over the date in a 46px `#0b57d0` circle, 400 25px/46px white; "GMT+09" 500 11px/16px `#444746` in the 48px hour column; hours as in the week. At this window height an hour is 60px (48px in the 2026-11-20 reading); the grid panel is white, radius 28px, on `#f8fafd` |
| Year | Twelve small months in four columns, each 289×250 (padding 6px 14px 16px 19px): the month 500 15px/20px `#444746`, weekday initials 400 12px, days as 24px round buttons with 500 10px numbers; today a `#0b57d0` circle |
| Schedule | One row per event, 41px to 43px with a 1px `#dde3ea` line: on a day's first row the date 26px and "DEC, FRI" 500 11px (today in a `#0b57d0` circle); a 12px dot in the calendar's color (`#039be5` for the person's events, `#0b8043` for holidays); the time in a 160px column ("3:30 – 4:30pm", "All day"); the title 500 14px. A hovered row is a pill at 12% `#5f6368`. The title reads "Nov 2026 – Nov 2027"; with nothing in the range only "Showing events until <date>." |
| Create menu | Create ▾ opens a menu 175px wide, padding 8px 0, rows 40px with 8px 16px padding: Event, Task, Out of office, Focus time, Working location, Appointment schedule |
| Snackbar | 288×48 at the bottom centre, dark, 14px `#f2f2f2` ("Event saved", "Task created"), "Undo" as a text button 60×40 in 500 14px `#a8c7fa`, and × |

### Events and tasks

| Part | Google Calendar |
| --- | --- |
| Full event page | Behind "More options" or the key C (`/r/eventedit`), on `#f8fafd`. At the top × and the title as an underlined input 692×30 in 24px ("Add title"), "Save" filled 80×40 `#0b57d0`, radius 20px. A row of chips 40px high on `#e9eef6`, radius 4px, padding 0 16px, 14px/16px: the start date, start time, "to", end time, end date, then "Time zone" as a text button; "All day" and "Does not repeat ▾" (166×40) under it. A card 734×630, white, radius 28px, a shadow: tabs 48px "Event details" (500 14px/20px `#0b57d0` with a bar) and "Find a time" (`#444746`); rows with a 20px icon on the left and fields from 80px: "Add Google Meet video conferencing" (a 268×40 text button), "Add location" (654×40 on `#e9eef6`), the notification as "Notification ▾" 138×40, a number 64×40 and "minutes ▾" with × and "Add notification"; the calendar with a colour button 82×40; "Busy ▾" 94×40 and "Default visibility ▾" with a help icon; the description as a 654×248 box on `#e9eef6`, radius 4px, with a toolbar (attach, bold, italic, underline, numbered and bulleted lists, link, remove formatting) and a "Create meeting notes" chip 183×26 outlined in `#747775`. On the right tabs "Guests" and "Suggested times", "Add guests" 336×40, and "Guest permissions" as checkboxes: Modify event (off), Invite others (on), See guest list (on) |
| Event in the week | A chip in the calendar's colour (`#039be5`), radius 6px, padding 4px 8px: the title 500 12px/15px white, the time 400 12px/15px white; 58px high for an hour at 60px an hour |
| Event popover | A dialog 496×257 on `#f0f4f9`, radius 28px, a shadow, beside the event when space permits, or centered over the calendar panel for a full-width day event: 40px round icon buttons `#444746` at the top right (Edit, Delete, Email guests, Options, Close); a 14px square in the event's colour and the title 400 22px/28px; "Monday, November 23 · 3:30 – 4:30pm" 14px `#444746`; rows from 92px with 20px icons: "Take meeting notes" 500 14px/20px `#0b57d0` with "Start a new document to capture notes" 12px/18px `#444746`, the reminder, the calendar. The first click on an event first asks "Want to get better notifications?" in a 540×223 dialog on `#e9eef6`, radius 8px (Dismiss, Ask me later, Continue) |
| Creating a task | The quick dialog with the "Task" chip chosen (chips 36px, radius 8px; chosen `#c2e7ff` with 500 14px `#004a77`). A task takes time on the grid like an event: a date and a time range, "Does not repeat", "Add deadline", a description, the list as a tonal select ("My Tasks ▾"), and the calendar with "Busy · Default visibility · Do not disturb is OFF". After saving, a one-time tip "Mark tasks complete from the grid" (white, radius 24px, an illustration, "Got it") |
| Task in the week | A chip 28px high in its own span (30 minutes here) on `#4285f4`, radius 6px, with a 1px white edge where it overlaps an event, placed to its right: a 14px white ring at the start that completes the task, then the title 14px white. Dragging the chip to another day and hour moves the task; its due time follows |
| Task popover | The event popover's frame: Edit, Delete, Options, Close; a blue square and the title; the date and time; the list ("My Tasks" as a `#0b57d0` link), the owner, "Free", "Private"; "Mark completed" as a tonal button 154×40 `#c2e7ff`, radius 20px, 500 14px `#004a77` at the bottom right |

### Tasks

| Part | Google Calendar |
| --- | --- |
| The switch | Calendar's Tasks switch shows Google Tasks itself in a frame (`tasks.google.com/…/embed/fullscreen/`), the same page as tasks.google.com with Calendar's bar. Page `#f8fafd`; a 256px column (padding 12px 8px 0) with "Create" 116×56, white, radius 16px, a shadow; "All tasks" chosen (240×32, `#c2e7ff`, radius 100px, 500 14px/20px `#001d35`) and "Starred"; "Lists" 500 14px/20px with a collapse button; each list with a checkbox (shown on the board or not) and its count; "+ Create new list" |
| The board | One card per shown list, 680px wide, white, radius 16px, 1px `#f1f3f4`: the list's name 400 18px/24px `#1f1f1f` and ⋮; "Add a task" as a 662×32 text button (500 14px `#0b57d0` with an icon); each task an 18px ring, the title 14px/20px and under it a date chip 126×24, white, radius 15px, 1px `#c4c7c5`, with a clock and "Today, 4:30 PM" 500 12px/16px `#0b57d0`; on hover a drag handle, ⋮ and a star. A click opens the task in place: the row turns `#f0f4f9`, the title becomes editable, a "Details" field (12px/16px `#444746`) appears, the date chip gets ×, and a repeat button sits at the end |
| Side panel | From Calendar's right rail, Tasks opens as a panel 320px wide, white, radius 28px, and the grid narrows: "TASKS" over the list chosen ("My Tasks ▾"), open in a new window, close; "Add a task" and ⋮; the tasks as on the board |

### Task sources and the personal calendar (CAL-013, AGH-231)

**Carry out.** The source sits first beneath the title and optional note. Its icon and name are one link to the original message, email, file or meeting action. A space task without an anchor links to its space. A personal task without a source has no label. A restricted reference shows a lock and no link. The same component appears in the task panel opened from the calendar.

The Google date chip above sets the 24px height and 500 12px/16px type. The workspace source link uses a 16px Material Symbol, a 5px gap and an 8px radius on a tonal surface. The name truncates within the row, with its full text available on hover and to assistive technology. At 340px column and 390px phone widths, other chips wrap onto a new line. A flag identifies a deadline and a clock identifies scheduled time.

Calendar's view menu includes **Tasks I follow**, initially off for each person. Turning it on shows followed space tasks and tasks shared with the person through @ when they have dates or planned times. Access stays unchanged, and only the owner's free/busy can include a planned block. A project calendar keeps its project scope.

## Private reminders and repeat intervals

In the event editor, choose a repeat pattern and an interval. Timed events offer minutes and hours. Choosing an all-day event resets a sub-day repeat so the user can pick a date-based rule. Monthly events can follow either their date or their weekday. The reminder row follows the notification and number controls measured above. Choose one of the usual leads or enter a number of minutes up to one week. An invited reader can change their own reminder in the event popover. Calendar delivers through the workspace notification inbox, including while the Calendar page is closed. The interaction is exercised in `tests/calendar-reminders.spec.ts`.

## Measured on 2026-12-09

Live read-only inspection in desktop Chrome (`calendar.google.com` and `tasks.google.com`) verified every interactive menu, drag-selection affordance, popover, and Tasks interaction:

| Part | Google Calendar / Google Tasks |
| --- | --- |
| View switcher menu | Trigger pill 100×40, radius 20px; dropdown menu 202.4×393, 6 views with right-aligned single-letter shortcuts (`Day D`, `Week W`, `Month M`, `Year Y`, `Schedule A`, `4 days X`), separator, and checkboxes (`Show weekends`, `Show completed tasks`) |
| Drag-to-select (Week & Month) | Vertical pointer drag in Week/Day snaps to 15-minute increments with a live `#039be5` ghost event card showing `(No title)` and time span; horizontal drag in Month or All-day row renders a continuous spanning `#039be5` ghost bar across the selected date range; releasing opens the 448px anchored Quick-Create popover beside the selection |
| Event move & resize | Editable timed events drag to move across days/15-min slots and resize from their bottom edge |
| Google Tasks card & composer | 680px centered white card when one list is checked; horizontal multi-column board when 2+ lists are checked; `⋮` List options menu (244px wide: `Sort by` My order / Date / Starred recently / Title, `Rename list`, `Delete list`, `Delete all completed tasks`); clicking `+ Add a task` opens a 96px `#f0f4f9` inline composer (`Title`, `Details`, `Today` / `Tomorrow` / date-time pills); hovering a task reveals drag handle, `⋮` Task options, and Star |

## In the workspace

Guest suggestions follow the width of the Add guests field. In Chrome at 1280 × 840 on 2026-12-16, the workspace event editor had a 250px field at x=878. The default 533px people picker extended beyond the viewport. The list now ends at the field edge and keeps the active pack's row spacing.

Updated on 2026-12-09 from the live measurements above:

| Part | The workspace | Against Google Calendar |
| --- | --- | --- |
| Bar | The bar of every app (64px) with the main menu, Today 40px high, radius 20px, border `#747775`, 500 14px; 32px round arrows; the period in 400 22px/28px; the Material 3 View menu (`Day D`, `Week W`, `Month M`, `Year Y`, `Schedule A`, `4 days X`, `Show weekends`, `Show completed tasks`) with keyboard shortcuts (`D/W/M/Y/A/X`, `T`, `J/N`, `K/P`, `C`) | Matches Google Calendar's 6 views, shortcuts and toggles. The Calendar/Tasks switch changes the full view, and Tasks also opens directly from the launcher at `#/tasks` (no right-side Tasks panel) |
| Side column | 256px; Create 136×56, radius 16px, white with a shadow (`+ Create ▾` 6-item menu); the small month 215px with 24px days and active-week highlight; rounded "Meet with…" search box; collapsible Booking pages, Time Insights summary card ("More insights"), My calendars and Other calendars with hover-revealed options | Matches Google Calendar's sidebar structure and collapsible groups |
| Week, Day & 4 days | White 28px-radius grid panel; 84px day headings (46px today circle); 48px/hr rows; vertical 15-min drag-to-select with live ghost block; horizontal all-day drag-to-select; drag-to-move and bottom-edge resize for editable timed events; hatched busy blocks for other people | Matches Google Calendar's grid geometry and drag interactions |
| Month, Year & Schedule | Month grid supports multi-day drag-to-select across cells and week rows with a continuous spanning ghost bar; Year renders a 4×3 grid of 12 mini-months with event indicators; Schedule renders dense chronological agenda rows with date badges, colored dots and hover pill highlight | Matches Google Calendar's Month, Year and Schedule views |
| Quick-create & Event dialog | Click or drag on the grid to open the form. Click an empty slot again to dismiss the form and its selection. Month offers Event, Task, Out of office and Focus time. Day, Week and 4 days also offer Working location and Appointment schedule, including in the all-day row. | The last two choices open the existing editors on the selected date. Task availability and appointment permissions follow the Create menu. |
| Calendar sharing | Reuses the [Drive sharing dialog](drive.md) measured at 512px wide, with 24px padding, an 8px radius and 32px avatars. Search opens after typing, with a scrollable list aligned to the field. Selecting a person or group opens a separate permission step. | The layout follows the workspace permission panel. Calendar keeps its own four levels and organization visibility. |
| Event details | Floating anchored 496px popover on `#f0f4f9`, radius 28px, 40px round Edit, Delete and Close at the top right, a 14px square in the event's color, title 400 22px/28px, RSVP ("Going?") and private reminder | Matches Google Calendar's anchored details popover. The workspace keeps a 16px viewport margin when a meeting link or private brief loads so the guest can reach the RSVP controls. "Email guests" and "Take meeting notes" remain separate |
| Snackbar | At the bottom centre, dark, at least 288×48, 14px `#f2f2f2`, with Undo (on Tasks completion/reopen) and a close button | Matches Google Calendar and Google Tasks snackbar |
| Create (L2) | A menu 175px wide, rows 40px with padding 8px 16px: Event, Task, Out of office, Focus time, Working location, Appointment schedule | Matches all 6 items of Google Calendar's Create menu |
| Planned block & Due mark (L2) | `#4285f4`, radius 6px, 14px white ring, draggable and resizable; Due mark chip (22px) in the all-day row or on a 2px line at its due time (red `#b3261e` when overdue) | Planned block matches Google Calendar's task chip; Due mark extends it per CAL-020/CAL-021 |
| Tasks page (L2) | Page `#f8fafd`; 256px sidebar with Create 116×56, primary filters ("All tasks", "Starred") + smart filters, collapsible Lists with checkboxes/counts and "+ Create new list"; single 680px card or 340px columns when two or more lists are checked, starting at the first list even when the board overflows; `⋮` List options menu (Sort by, Rename, Delete list, Delete completed); 96px `#f0f4f9` inline composer & inline task editor with Today/Tomorrow/date-time chips; hover drag handle, `⋮` Task options, and Star; Undo snackbar; dedicated Tasks app tile in the launcher (`#/tasks`) with no right-side Tasks panel | Matches Google Tasks' layout, inline composer/editor, list options and multi-column board while keeping the full Task details dialog (steps, scheduling, sharing, agent work) one click away |
| To-do panel (L2) | The task popover's frame, 496px on `#f0f4f9`, radius 28px; fields as the event dialog's rows; "Mark completed" tonal, 40px, `#c2e7ff`, radius 20px, 500 14px `#004a77` | Holds full scheduling, steps, people, assigning, source link and agent delivery |

## Day event details

On December 15, 2026, in Google Calendar's desktop day view at 2560 × 1197, a timed event occupied x=334–2458 and y=364–398. Clicking at (700, 380) and (2100, 380) produced the same 496 × 367 details card at (1124, 364). Its horizontal center was x=1372 and its top aligned with the event.

Calendar still places a card beside an event when either side fits. Otherwise it centers the card over the calendar panel, excluding the drawers. A 16 px viewport inset keeps the actions visible near the bottom. The [booking scenario](../../tests/calendar-booking.spec.ts) checks both ends of a day event, keyboard activation, resizing and scrolling. The [layout tests](../../modules/calendar/client/layout.test.ts) cover the measured Google case, a growing card and narrow events.

## Public appointment booking

The public page shows the published host label, title, description, duration and visitor time zone. A guest selects a start from a rolling week and enters first name, last name, email and the workspace verification answer in a dialog. The confirmation email includes the Meet address when enabled, a private guest link and a separate link for a verified workspace account. The signed-in view shows a reference the recipient can give their assistant. Choosing Cancel appointment opens a confirmation with keyboard focus on Dismiss. An account without the matching verified address sees instructions to use the guest link in its email. The real recipient test (`apps/api/src/workspace-mail-native.test.ts`) checks the guest's delivered links in a separate native `open-workspace-mail` Inbox. In the organizer's event details, the meeting attachment opens the same room's prejoin screen. The cancellation page asks for confirmation. Choosing another available time is required after an organizer changes the offer. Google documents the [public booking flow](https://support.google.com/calendar/answer/11608416?hl=en) and the [schedule and form fields](https://support.google.com/calendar/answer/10729749?hl=en).

The Google Calendar public appointment page measured on December 15, 2026 has a 24 px desktop gutter, a 40 px host initial, a six-row picker and a rolling grid. At 1280 px the seven columns have 112 × 40 px start buttons with 20 px corners, a 1 px #747775 border and 8 px vertical gaps. At 1024, 768 and 390 px the grid shows five, three and two dates respectively. Phone gutters are 8 px and the picker moves above the columns. Month navigation goes to the first day, and previous and next move by one visible set of days. A blank range can jump forward to another opening within one year. The contact dialog is about 382 px wide, with 28 px corners, 40 px fields and first-name focus.

The Google confirmation, upcoming appointment and cancellation dialogs measured 400 px across with 28 px corners and a date column beside the time range. The confirmation and cancellation marks sit inside a 68 px circle. The cancellation prompt opens on a second layer. Calendar keeps the private cancellation control behind the guest’s email link or verified account. It shows the visitor’s zone, the guest details on the private page and a struck-through title after cancellation. The meeting link appears only when a meeting exists.

The [browser test](../../tests/calendar-booking.spec.ts) measures a 1392 px panel at 1440 × 900 and 374 px at 390 × 844, with 40 px starts. Calendar uses its own tokens and product credit. A published host name is opt-in, with a generated initial. The time zone remains selectable, repeated wall times retain offsets, and the workspace verification challenge stays in the dialog. The workspace does not reproduce Google's policy and feedback links.

On November 29, 2026, the public Google Calendar guest page and the workspace visitor page were compared in light Chrome at 1440 × 900. Google used a 1392 px availability panel with 24 px outer margins, an 8 px corner radius and a `#c4c7c5` border. The schedule title used 22 px type with a 28 px line height. The availability heading used 18 px type with a 24 px line height. A 230 × 196 px month grid sat beside seven day columns. An available time measured 133.7 × 40 px, with a 20 px radius and a `#747775` border. The earlier workspace version showed one day at a time. Its 864 px panel used the date and time-zone controls above the 44 px time buttons. The comparison covered the public list of available times. The public reference was linked from the [library service page](https://coffeyvillepl.org/services/).

## Appointment schedules in Calendar

Calendar’s **Create → Appointment schedule** and **Booking pages → +** open the schedule editor. Booking pages lists drafts and published schedules for a chosen calendar the organizer owns. A published schedule provides a selectable public address, an Open booking page link, an explicit public update and a withdrawal confirmation. Google documents the [same two entry points and the four-hour default minimum notice](https://support.google.com/calendar/answer/10729749?hl=en). The sidebar and Create menu use the Google Calendar measurements above.

On December 15, 2026, the Google Calendar create flow in desktop Chrome showed a 448 px panel inset 8 px from the left, alongside a week preview with 48 px hours. The first step showed a 364 × 28 title input at 22 px, a 103 × 40 duration selector on #e9eef6 with a 4 px radius, 48 px weekly rows and 32 px actions. Scheduling window, booked appointment settings and calendars were collapsed with summaries. Next opened the booking page identity, conferencing, description, booking form and confirmation options. Back and Save were pinned to the lower edge. Closing a changed schedule prompted for confirmation. The reference draft was discarded.

The [organizer browser case](../../tests/calendar-booking-owner.spec.ts) exercises the 448 px workspace editor and linked preview, returning between steps, midnight, and the phone preview. The booking page list and withdrawal confirmation remain a separate dialog. The workspace keeps an explicit publication step and the existing visitor verification challenge.

### Appointment options

Measured again in a new, unsaved Google Calendar appointment schedule on December 15, 2026 at 2560 × 1197 in Chrome. Under Adjusted availability, the 230 × 40 outlined date action opened a 250 × 250 month picker. Choosing a weekday copied its current hours into a row with controls to close an interval, add another and remove the adjustment. The second step had a 370 × 148 description editor with bold, italic, underline, numbered list, bulleted list, link and remove formatting. The booking form showed three required 32 px chips. Add an item opened a 280 px phone dialog that widened to 340 px for a custom question, with a 40 px field and a Required checkbox initially off.

Email reminder was enabled at one day. Add reminder started the next row at ten minutes. The menu offered the start time, 5, 10, 15 and 30 minutes, one hour, one day and a custom dialog. [Google's appointment guide](https://support.google.com/calendar/answer/10729749?hl=en) specifies five reminders at most. The reference draft was discarded. The [Chrome interaction case](../../tests/calendar-booking-options.spec.ts) captures the new workspace controls on desktop and phone, the visitor view and the private event. Previously only weekly hours, plain text, fixed contact fields and confirmation choices were available. Calendar invitations still require explicit consent to share the organizer's email.

On November 29, 2026, the unsaved Google Calendar appointment editor in desktop Chrome at 2328 × 1139 showed a one-hour duration, weekday availability from 9 am to 5 pm, a 60-day booking horizon, four hours’ notice, no buffer and no daily cap. New workspace drafts start with those editable values. The Google title input measured 356 × 28 CSS px with 22 px text. Its duration selector measured 102.8 × 40 px with 14 px text, a 4 px radius and a #e9eef6 fill. A weekday start field measured 50 × 24 px with 14 px text. The Next button measured 78.5 × 40 px with a 20 px radius and a #0b57d0 fill. The reference editor was inspected without saving a schedule.

## Not measured

The drag measurement covers moving an existing task chip within the calendar grid. Dragging a task from the Tasks list onto the grid to schedule it still needs a live comparison for L2. L2 was built from the measures above on 2026-11-25 without opening Google Calendar or Google Tasks again, and without putting the two side by side at the same size: that comparison, the Tasks page at 390×844, the Tasks side panel and the hover states of a task row (drag handle, ⋮, star) are still to be made.

The desktop General controls for language, region and time zone are recorded in [Settings](settings.md). Their signed-in phone comparison, the other Calendar settings pages, the narrow layout, and the phone view of Google's appointment editor remain unmeasured.

## Personal task rules

The Tasks sidebar holds a collapsed **My task rules** control with two employee-owned checkboxes. The existing task detail panel offers a preview for dated tasks and shows which agent made a planning or confirmation change, with an undo button for each rule. The sidebar and task panel retain the dimensions recorded above.

## Confirming a meeting action

Meeting actions appear in the existing Pending list. Its task panel uses the same title, due date, list and assignment controls as other proposed tasks. **Open where it came from** opens the cited words in the recording reader. The same task returns to the existing Calendar grid after confirmation. The [desktop scenario](../../tests/meeting-action-todos.spec.ts) attaches the pending row and its cited passage at 1440 × 900. The shared row and panel use the Google Tasks measurements above.

The task details panel uses its existing 496 px layout for an employee's private agent delivery. It shows the employee's chosen agent, progress, the editable document and separate controls for revision, acceptance and completion. The [desktop scenario](../../tests/todo-agent-work.spec.ts) captures the revised weekly report awaiting Bob's decision at 1440 × 900.

## Private meeting preparation

The occurrence details use an ordinary document link alongside the agenda and attachments. The employee can open their own editable preparation there. The existing event-dialog dimensions above apply. [The desktop scenario](../../tests/meeting-prep.spec.ts) opens the private link and follows it to the document.

## Suggested times for two people

Adding one guest to an unsaved timed event on the organizer’s primary calendar exposes **Suggest a time** under the guest list. In production Chrome at 1440 × 900, the expanded event dialog is 1040 px wide. The proposed start and end each include their time zone. **Use this time** fills the draft; **Save** sends the invitation. A change to the guest, duration, date or zone discards a pending answer. The [two-account browser scenario](../../tests/calendar-scheduling.spec.ts) attaches the current desktop capture and the measured control bounds.

Google shows suggested times after guests are added to an event and lets the organizer select one before saving. It also documents editing existing events and asking for more suggestions. The two-person Workspace scenario covers one suggested start on the selected date. A live measurement of Google’s suggested-times panel remains open. [Google Calendar guide](https://support.google.com/calendar/answer/16690875)

### Linked meetings and invitation responses

An organizer opens the event from Meet to reschedule or cancel it. An invitee opens the same event to respond. A series split keeps earlier calls with their original room and gives the later event its own room and join link. Removing the linked meeting retires that room. A shared card then loses its join action.

The guest list uses a 32 px avatar and a 16 px response badge with a 2 px surface border. Accepted and declined invitations use a check and a cross. A pending invitation keeps the avatar clear. Text accompanies each state, including tentative responses and delegated attendance. The meeting action is shown near the time and guests, following the Google Calendar event surface.

On a public booking page the host's avatar and name card use only published details. Loading the page or inspecting the host must never request a workspace session or query the directory.

The [workspace people standard](README.md#people) applies to the quick editor, the full editor and event details, including project stakeholders. In Chrome at 1440 × 1060 and 390 × 844, selected guests in the editors have a 28 px avatar and a separate removal control in a 40 px row. The list scrolls independently when it exceeds the smaller of 240 px and 32% of the viewport height. Person cards can extend beyond the editor and stay within the viewport. In the embedded project toolbar, the link to Calendar shares the vertical center of the view selector.

![Chat controls and invitation responses before and after, and meeting actions in Google Calendar and Open Calendar](screens/meeting-controls.png)

## External calendar connection

At 1360 × 960 the previous Done footer started at y=607 and overlapped the write-consent checkbox at y=634. The form now scrolls independently between the header and the footer. The account and token inputs, write consent and Done were exercised at 1360 × 960, 1024 × 620 and 390 × 690.

![External calendar connection before and after the footer fix](screens/calendar-external-dialog.png)

A Google-originated meeting contributes availability. Google displays the event and attendee responses in its details. When a person opts to create a Google copy of an Open Calendar meeting, Google displays the Open Meet URL in the event description.

### Calendar controls and expanded editing

Event color uses the same 56 × 36 px control in the project editor, docked draft and expanded Calendar form. An 18 × 18 px circular preview and a 16 px chevron sit 4 px apart. The native color picker covers the whole control, with a visible focus ring. Its internal padding cannot change the preview's proportions.

In the Google skin, the external-calendar account, token and provider fields measured 56 px high. The shared checkbox measured 18 × 18 px in the form and the sidebar. The previous external-calendar checkbox measured 22 × 16 px because a text-input padding rule also applied to checkboxes. The whole label toggles the checkbox and Space toggles it with keyboard focus.

The grid composer shows a date and time summary followed by time zone and recurrence. Activating the summary opens the editable fields. The guest picker carries people into the full editor, including the organization's default conferencing choice.

In Google Calendar on December 15, 2026 the two lines at the left of the header were labeled **Dock to sidebar**. At desktop width, docking puts the draft in a 448 px panel with an 8 px outer inset. The day or week preview next to it shows busy times. Selecting a time changes the draft. **Undock sidebar** returns to the floating form at its last position.

**More options** fills the viewport. The title and Save stay at the top. Event details and Find a time share the main column. Guests and Suggested times share the second column. The columns stack below 900 px. Ordinary editing from an existing event stays in the dialog up to 1040 px wide. The draft checks the signed-in user's available actions before offering video calls, Drive attachments, meeting notes and scheduling suggestions. Find a time still works without a scheduling model. Each attendee can set a personal reminder independently. For an absence or focus time, an optional decline message appears with the reply for the organizer and the person who declined. [Browser checks](../../tests/calendar.spec.ts) follow one draft across all three modes, including guest permissions, formatted text, color and visibility.

The December 15, 2026 Google Calendar week reference shows six choices in one row. In Open Calendar at 1440 × 900 in Chrome, the week form measured 700 px wide and the month form 448 px. At 884 × 658 the week form beside Wednesday narrowed to 384 px and wrapped the choices. At 390 × 844 the mobile dialog measured 358 px wide.

In Google Calendar at 2560 × 1253 in Chrome on December 15, 2026, the 42 px header spanned the floating form. Hovering changed the header from the form's `#f0f4f9` to `#dde3ea` and showed the move cursor. Dragging the blank area 180 px right and 110 px down moved the form by exactly those distances. Open Calendar keeps the close button separate from the drag area, limits movement to the viewport and remembers the position until the draft closes. The phone dialog stays centered.

Selecting Task in a time slot creates a planned block. Selecting Task with All day checked sets a due date. A separately set deadline keeps its own draggable label even when it coincides with the block. The grid reserves horizontal space for the label without adding busy time (CAL-020, CAL-021).

The earlier comparison below shows the title, event-type choices and schedule summary at the same scale in Chrome. The available event types depend on the enabled applications and account.

![Google Calendar and Open Workspace quick event controls](screens/calendar-quick-controls.png)

### Toolbar, Tasks and search

The drawer precedes the calendar mark. On desktop the date navigation starts beside the 256 px sidebar. Search, Calendar settings, the current view and the Calendar/Tasks switch sit at the other end of the flexible title. Both views share the same header and switch. The sidebars omit duplicate navigation. Calendar settings provides access to Working location, Events from Mail and External calendars on desktop and phone. The switch stays at the end of its row on narrow screens. Returning from Tasks restores the calendar view, date and time-grid scroll position. The Tasks board remembers the selected filter, with 4px between the 32px filter buttons. A deployment without the to-do service shows the unavailable choice disabled.

With an active project, the date controls and switch use a second row below 1400 px so the project and language buttons cannot cover the switch. At 460 px and below the project name takes a separate line above the account controls. In Chrome at 320 px the header measured 320 px across and the 72 px Calendar/Tasks switch ended 8 px from the right edge in both views. Both links accepted clicks at 320, 1160 and 1400 px.

Opening Search focuses the 720 px search field and keeps the current grid visible. Submitting replaces the grid with chronological occurrence rows. The date, color, time and title lead each row. A result opens the existing event detail view. Back returns to the original date and view. Search options cover calendar, participant or organizer, location, excluded words and inclusive dates. By default the selected calendar year and five years on either side are searched. Read access and occurrence-specific invitations apply to results.

Quick create fades and scales into place from the side of the selected time slot over 180 ms. Closing the anchored card with its close button or Escape takes 100 ms. Reduced-motion preferences bypass both effects.

![Google Calendar and Open Workspace search results in Chrome](screens/calendar-search-results.png)

The sidebar directory uses the shared people result list. The avatar and name identify the suggestion, a single focus ring surrounds the entire input, and selecting a person overlays their permitted availability. The advanced event search uses aligned filled fields and keeps the filters inside the narrow viewport.

![Advanced search in Calendar with the location field focused](screens/calendar-advanced-search.png)

The browser comparison used a 1440 px desktop viewport. At 390 px the advanced search panel measured 374 px wide with an 8 px margin on each side. The directory input uses the enclosing search control's focus outline. Selecting a suggestion adds the member's permitted availability to the calendar grid.

**External calendars → Private meeting sync** lets a member choose a writable Google calendar. The new native calendar holds meeting details and supports invitation responses. In the event editor, select that calendar to invite an external Google guest by email. An imported Google Meet link opens from the event details. The connection dialog also offers a manual refresh. If the Google access token expires, replace it on the existing account to keep the selected calendar and its meeting history.

The private Google mirror uses Calendar’s existing 496 px event detail popover for an occurrence-time conflict. Its two outlined Material buttons sit beside the proposed intervals, each labeled in the viewer’s time zone. The group uses 16 px padding and wraps at narrow widths. The Google reference is the recurring event detail popover reached from a Calendar event link.

**External calendars → Connect with Google** keeps the existing 560 px dialog, 24 px side insets and 40 px filled action. The Google reference is the signed-in Calendar account chooser and permissions page, which Google hosts. The workspace displays the account and renewal status together, with the selected calendar still visible during a pause. Clicking a reconnect notification goes directly to Google consent. Cancel returns to the same dialog. Manual connections keep their credential fields.

## Narrow week grids

Both packs keep the 48px time gutter. Below the measured 46px date diameter, each date button shrinks to its day column. The weekday, working location, all-day and hourly rows share the same track sizing and scrollbar allowance. At 320, 360 and 390 CSS pixels, the center of each date lines up with the matching timed column. The drawer starts below the navigation even when the month range needs a separate line. See [the compact browser checks](../../tests/compact-actions.spec.ts).
