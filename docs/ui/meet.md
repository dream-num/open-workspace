# Meet, compared with Google Meet

The meet module ([modules/meet](../../modules/meet/README.md)) follows Google Meet (R2, RTC-057). The home page's measures below were read from Google Meet; the green room, the call and its panels follow Google Meet as described under "Built, to be measured", and are checked by `tests/calls.spec.ts` where a value is asserted.

Read from Google Meet's home page on 2026-11-20 in a window 2560×1313 CSS pixels, light theme. Nothing was changed in the account and none of its content is recorded here.

## The home page

| Part | Google Meet |
| --- | --- |
| Top bar | 64px high. The logo and the product name at x=20. In the middle, a field "Enter a code or link" in 16px/24px and a Join button beside it, 64×40, radius 20px, greyed (`#1f1f1f` at 12%) until something is typed. Then "New meeting", 48px high, radius 24px, `#c4eed0`, and a second pill of the same shape in `#bbe2ff`. On the right: Support and Settings as 40px round buttons, the launcher and the account picture |
| Rail | 104px wide: Meetings and Calls, each 104×56 with a 24px icon above a 12px/16px/500 label. The current one is `#00639b` |
| The day | The date, "Fri, Nov 20", in 22px/28px/400. Beside it a week of days as pills 48×56, radius 28px, padding 16px 12px: the weekday in 11px/16px/500, the number in 16px/24px/500, `#444746`; today `#c2e7ff` with `#004a77`. Arrows for the previous and next week |
| Notice | A line about meetings being safe in 14px/20px `#444746`, with "Learn more" |
| Nothing scheduled | An illustration; "No meetings scheduled for today" in 32px/40px/400 `#1f1f1f`; a line in 16px/24px `#444746`; a "New" button with its label in 16px/24px/500 `#0f5223` on the green of "New meeting" |
| Notifications offer | A card at the bottom right in `#004a77` type with "Not now" and "Allow notifications" |

## Built, to be measured

The lobby before joining and the call itself need a meeting and a camera on Google's side, and are measured with the owner. Until then the page uses these values, taken from Google Meet's dark call screen as Google's help pages show it, and records here what to compare.

| Part | The page |
| --- | --- |
| Home bar | 64px; the code field 280×48, 1px `#747775`, radius 4px, its text 16px/24px; Join 64×40, radius 20px, `#0b57d0` text, greyed at 38% of `#1f1f1f` until something is typed; New meeting 48px, radius 24px, `#c4eed0` with `#0f5223` (asserted) |
| Rail | 104px; Meetings and Calls 104×56, a 24px icon in a 56×32 pill (`#c2e7ff` when current) above a 12px/16px/500 label, the current one `#00639b` (asserted) |
| The day | The date 22px/28px; a week of 48×56 pills, radius 28px, the weekday 11px/16px/500 and the number 16px/24px/500 in `#444746`, today `#c2e7ff` with `#004a77`; the arrows 40px round |
| Nothing scheduled | "No meetings scheduled for today" 32px/40px/400 `#1f1f1f`, a line 16px/24px `#444746` |
| New meeting's menu | 280px wide, items 48px with 20px icons: for later, now, Schedule in Calendar (disabled until the calendar module) |
| Green room | The preview 16:9, up to 740px wide, radius 8px on `#202124`, one's name at its top left in 14px/20px/500; microphone and camera as 56px circles with a 1px white ring, `#ea4335` filled when off; three device fields below, 40px high, radius 20px. At the right, 320px wide: "Ready to join?" 36px/44px/400, who is there, Join now or Ask to join 48px high, at least 220px, radius 24px, `#0b57d0` |
| The call | `#202124` (asserted). Tiles `#3c4043`, radius 8px, 8px apart, 16px from the edges, laid out 1, 2, 3 and 4 columns for 1, up to 4, up to 9 and more people; the name at the bottom left, 14px/20px/500 white; a 26px round mark for a microphone that is off, a 36px one for a raised hand |
| The bar | 80px high: at the left the time and the meeting's code, 16px/24px/500, a 1px divider between. Microphone and camera 56×40 pills, radius 20px, `#3c4043`, `#ea4335` when off; captions, raise hand, present and more options 40px circles; leave 72×40, radius 20px, `#ea4335` (asserted). At the right, meeting details, people with their count, in-call messages and host controls as 48px circles in `#e8eaed`, `#8ab4f8` when open |
| Panels | 360px wide, white, radius 8px, 16px from the edges; a 64px header with its title in 18px/24px and a 48px close button; section heads 12px/16px/500 in capitals, `#444746` |
| Someone asks to join | A white card above the bar at the left, with View |
| A call ringing | A 360px card at the bottom right, radius 16px, `#202124`; the caller's picture 64px, their name 18px/24px; decline and accept as 48px circles, `#ea4335` and `#1e8e3e` |
| A phone | One column; the code field below the bar and the rail at the bottom; the preview 3:4; the bar 88px with its controls 48px high and a switch between cameras; panels over the whole screen |

What the page does not do, it shows disabled with the reason: captions (live transcription is not built), presenting from the green room, Schedule in Calendar, and recording where it is not installed or one is not a host.
