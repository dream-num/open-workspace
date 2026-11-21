# Calendar, compared with Google Calendar

The calendar module ([modules/calendar](../../modules/calendar/README.md)) has no interface yet. This page holds Google Calendar's measures for whoever builds it.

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

## Not measured

The month, day, year and schedule views, the full event page behind "More options", and a narrow window. The Tasks view behind the switch, a task's chip in the grid and its panel, and dragging a task onto the grid, which [the to-dos' requirements](../requirements-calendar-todos.md) need (L2): to be measured, without saving anything in the account, when that package starts.
