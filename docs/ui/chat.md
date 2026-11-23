# Chat, compared with Google Chat

The chat module ([modules/chat](../../modules/chat/README.md)) follows these measures in `modules/chat/client/chat.css`: the bar, the search field, the drawer's pills, the white panels and the list's rows and title take the values below. What was not measured is said at the end.

Read from Google Chat on 2026-11-20 at chat.google.com, in a window 2560×1313 CSS pixels, light theme, with the drawer folded to its rail. Nothing was changed in the account and none of its content is recorded here.

## The home page

| Part | Google Chat |
| --- | --- |
| Page | `#f8fafd`, as Gmail |
| Top bar | 64px high. Main menu 48px at x=20; the logo and the product name from x=72. Search field 722×48 at x=320, radius 28px, `#e9eef6`. On the right: the status, a pill 102×48 with radius 24px on `#e9eef6` holding a colored dot and "Active" with an arrow; Support and Settings as 40px round buttons; the launcher and the account picture |
| Rail | 88px wide. New chat at the top. The shortcuts Home, Mentions and Starred as pills 44×28 at x=20, radius 16px, one every 28px; the current one `#c2e7ff`. Then the sections Chat, Spaces and Apps, each a 58×80 cell with the icon above its label |
| Panels | Two white panels with radius 28px from x=88, 16px apart, reaching the side panel: the list on the left (1200px wide at this width) and the conversation on the right |
| List | The title "Home" in 24px/32px/400 at +24, with an "Unread" switch (14px/16px/500) and a filter button at the right of its row. Rows 60px high with radius 8px: a 40px round picture at +24, the name in 14px/20px `#444746` (bold when unread), a small chip in 12px/12px/500 after it, the time in 12px/16px at the right |
| No conversation open | An illustration and two lines centered in the right panel |
| Side panel | 56px wide at the right edge |

## Search

Google Chat documents a global search field and a search action scoped to the current conversation. Desktop users can refine results by sender, conversation and date. Opening a result goes to its conversation and browser Back returns to the results. [Google Chat search](https://support.google.com/chat/answer/7655805?hl=en) · [Keyboard and screen-reader navigation](https://support.google.com/chat/answer/7652236?hl=en)

For M1.4, the current conversation action preselects that conversation in the shared search view. The view keeps the query and filters when the reader follows a result to its message or thread and then goes Back. Workspace applies the conversation and history permissions in CHAT-004 and CHAT-070 for every result, and checks them again when a link is opened. A revoked result uses the normal unavailable state. [Search requirements](../requirements-chat.md#37-after-the-first-release-search-retention-admin-meetings) · [Search decision](../decisions/0039-controlled-chat-search.md)

These behaviors come from the published help. Search layout, focus treatment and spacing still need a live comparison at the desktop and narrow widths.

## Built from these measures

| Part | Built |
| --- | --- |
| Page and bar | `#f8fafd` page; the bar 64px high with the main menu and the launcher as 48px round buttons; the search field up to 722px wide, 48px high, radius 28px on the surface container color |
| Drawer | Unfolded at 900px and wider, 256px: New chat, then Home, Mentions and Starred as pills with the current one `#c2e7ff`, then Direct messages, Spaces and Apps. Narrower, it opens over the page with a scrim. Google Chat's folded 88px rail is not built: the drawer folds away instead |
| Panels | White, radius 28px, 16px apart; the list's title 24px/32px/400 with the Unread switch on its row; rows 60px high with radius 8px and a 40px picture |
| Open conversation | Its name and people at the top with search, threads, files, add people, star, notifications and more; the timeline grouped by day with an Unread line; the composer at the bottom; a thread in a panel beside the timeline, over it below 900px |

## Not measured

An open conversation, its threads and the composer: opening one marks its messages read. The unfolded drawer and a narrow window. They follow the scale above and Material 3, and are measured with the owner against Google Chat; until then their sizes are the workspace's tokens, not Google's.

### An open conversation

The 2026-11-23 handoff still needs read-only measurements in the owner's signed-in Google Chat at **1440 × 900** and **390 × 844**, in the light theme. Capture the populated conversation, thread, composer, Drive chip, upload control, unread marker, members and search. Record the viewport, typography, spacing, color and control dimensions, then compare the matching workspace views. The current session could not reach the originating Chrome context. No account content or screenshots were collected.

## Translate

In a workspace with both Chat and Translation enabled, focus or hover over a text message to reveal **Message actions**, then choose **Translate message**. The result appears beneath that message for the requesting reader. **Hide translation** dismisses it. An edit clears the earlier result, and a failed provider request offers a retry while keeping the original message visible.

The signed-in Google Chat measurement on 2026-11-20 covered the home page. The translate action on a message still needs a read-only comparison in the owner's authorized Chrome at 1440×900 and 390×844. Record the toolbar and menu geometry, type, spacing, colors and focus state at both sizes.

## Notifications

The shared inbox, bell and desktop preferences are documented in [Notifications](notifications.md). The signed-in Google Chat and Gmail measurements requested by #60 are pending.
