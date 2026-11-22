# Calendar, compared with Google Calendar

Open Calendar ([modules/calendar](../../modules/calendar/README.md), L1) is built on these measures; its stylesheet, `modules/calendar/client/calendar.css`, names them. This page holds Google Calendar's measures and what the default client does with them.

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

## What the default client does

| Part | Open Calendar |
| --- | --- |
| Bar | As measured: the main menu, the mark and name, Today, the arrows, the title of the month or months shown, Search, Support, Settings, the view menu with Day, Week, Month and Schedule and their keys (D, W, M, A), and the Calendar and Tasks switch. Tasks is in place and disabled with its reason until to-dos (L2) |
| Side column | Create with its menu (Event; Task and Appointment schedule disabled with their reasons), the small month, Search for people (a colleague's calendar added under Other calendars, shown as busy spans when only free and busy is shared), My calendars and Other calendars with a checkbox in each one's color and their options: Display this only, Settings and sharing, the eleven colors |
| Grid | As measured: headings with today in its circle, the all-day row with bars across the days, 48px an hour, the now line, the offset of the person's zone above the hours (`GMT-05`). An event shows its title and time; one not answered yet is outlined, one declined struck through. Dragging on the grid makes an event in 15-minute steps; dragging an event moves it, its lower edge stretches it; a repeating one asks whether this, this and following, or all change |
| Event dialog | As measured: 448px, the title, the kinds, the time line that opens into dates, times, All day and Repeat, guests with their free or busy time, conferencing disabled until Meet, place, description, the calendar, More options and Save. A start the clocks skip or pass twice is asked about before Save |
| Event card | Not measured: the color, title and time in the person's zone, the event's own zone named when it differs, how it repeats, guests and their answers, place, description, files with the note that each guest opens them with their own access, the calendar; Edit and Delete for those who may; Going? Yes, No, Maybe for guests |
| More options | Not measured: the title, time, zone and repetition with a custom RRULE, Event details (place, calendar, color, busy or free, visibility, description) and Find a time (the day of the organizer and each guest side by side), guests on the right |
| Settings and sharing | Not measured: name, description, zone; what the organization sees; people and groups with their level; importing and exporting iCalendar; deleting a calendar that is not the first |
| Admin › Apps › Business calendars | Not measured, on the console's cards: the organization's business calendars with their versions, a form for the working days of the week, the hours, holidays and shifted working days, and a deadline worked out on a version with what the next version would make of it |

## Not measured

The month, day, year and schedule views, the event card, the full event page behind "More options", Settings and sharing, and a narrow window: the default client draws them with the measured values above. The year view is not built. The Tasks view behind the switch, a task's chip in the grid and its panel, and dragging a task onto the grid, which [the to-dos' requirements](../requirements-calendar-todos.md) need (L2): to be measured, without saving anything in the account, when that package starts.
