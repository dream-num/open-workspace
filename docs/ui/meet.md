# Meet, compared with Google Meet

The [Meet client](../../modules/meet/README.md) implements the home, lobby and call pages.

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

## Workspace comparison

On 2026-11-23, the workspace Meet component in Chromium at the same 2560×1313 viewport measured 64px for the top bar, x=20 for the logo, 104×56 for each rail entry, 64×40 for Join and 48×56 for a day. The green New meeting button measured 48px high with a 24px radius and an RGB background of (196, 238, 208). The empty-state heading used a 40px line height. At 390×844 the home fit the viewport horizontally.

Using the installed Meet and RTC services with a test session, the browser created a shareable link, entered its lobby, joined without granting camera or microphone access and left the call. The secondary blue action, support/settings and notification offer from Google's home remain outside this slice. The empty-state illustration uses the workspace video glyph.

## Not measured

The lobby before joining and the call itself: the grid of people, the control bar and the side panels. They need a meeting and the camera, and are measured with the owner when the module is built.
