# Notifications

What the bell, its panel and the Notifications page do and what they follow. Built with K3 ([modules/notifications](../../modules/notifications/README.md)); checked by `tests/notifications.spec.ts`.

## What it follows

| Part | Follows | State |
| --- | --- | --- |
| The bell in the header | The round icon buttons of Google's header, where the launcher and the account picture stand: 40px across, a 24px glyph, the hover and pressed tints of the launcher ([home.md](home.md)) | Built on the launcher's measured values. Google Workspace's own products have no bell in this header to measure: Drive, Docs and Calendar tell by mail and by the browser, and Chat counts on its launcher tile |
| The panel under the bell | The notification panels Google does have, in the Admin console and in the Cloud console: a title row with an action, entries with a mark, two lines of text and a time, a link to everything | Not measured. The Admin console asks for the password again before it opens, which only the owner types ([references.md](references.md)); the measures below are the workspace's menu and list values |
| Desktop notifications | Gmail › Settings › General › Desktop notifications: the browser asks once, and a switch turns them on and off | Follows its behavior: off until the person allows it, blocked said with the reason |
| Settings per app | The notification settings each Google product keeps for itself (Drive's Settings › Notifications, Chat's, Calendar's), brought into one table | Not measured: they are separate pages at Google |
| Phones | Google Account › Security › Your devices: each device with what it is, when it was last used, and a way to remove it | Not measured |

## Measures

Taken from the workspace's tokens, which hold Google's measured values for the header and menus (`interfaces/google/tokens`).

| What | Value |
| --- | --- |
| Bell button | 40 × 40, round, glyph 24, color on-surface-variant; hover and open as the launcher |
| Unread count | 16 high, at least 16 wide, radius 8, 11/16 medium, on the error color, at the button's upper right; "99+" beyond 99 |
| Panel | 380 wide, at most the window less 16; radius 16; the popup's elevation; at most 560 high, the list scrolling |
| Title row | 56 high, title 16/24, a text button "Mark all as read", a 40px settings button |
| Entry | At least 72 high, padding 12 × 20, a 40px mark (the person's picture or initial, else the app's mark), 16 between mark and text |
| Entry text | Title 14/20, medium while unread; text and "app · time" 12/16 in on-surface-variant; an 8px dot in the primary color while unread |
| Entry actions | Two 36px round buttons at the entry's right, shown on hover and on focus, always on a phone |
| Page | A column 760 wide; tabs 48 high with a 3px underline; cards with radius 16 and a 1px outline; table rows 48, device rows at least 56 |

## Behavior

- The bell stands before the launcher in every header that has one: Drive's, the products' home pages, and every app's bar. It shows only where the workspace server answers and the organization has notifications on.
- The count follows the live channel: a new notification raises it without a reload, and reading on another device lowers it.
- Opening an entry marks it read and goes where it leads. Marking read or unread and removing keep the panel open.
- "See all notifications" and the account menu lead to the page, `#/notifications`, with All and Unread; its settings are at `#/notifications/settings`.
- A desktop notification is shown for each new notification while the workspace is open in the browser and the person turned them on there; choosing it brings the window forward, marks it read and opens it.
- An app turned off for the list cannot be on for phones, and its box says so. Where the organization turned push off, the phones' boxes are off with that reason.
- A removed phone stays in the list with who removed it: the person, the app's access, its push service, or leaving the organization.

## Differences from Google, and why

| Difference | Why |
| --- | --- |
| One bell and one list for every app | The workspace has one notifications module that every app tells through (K3, PEO-006: told once); Google's products each tell on their own |
| Settings of all apps in one table | The same module keeps every app's choice |
| Phones listed with notifications, not with the account | A device here is a push registration, removed without signing the app out; signing an app out is under "Apps with access" in the account menu |
| Desktop notifications also while the window has the focus | As Gmail; Google Chat holds them back while its window is in front. Written under "Open" in the module's design |

## Pending reference measurements

Issue #60 requests signed-in Google Chat and Gmail notification settings and browser notifications at 1440 × 900 and 390 × 844. Those measurements and the side-by-side comparisons remain open. The measurements above describe the existing workspace controls or previously documented layouts.
