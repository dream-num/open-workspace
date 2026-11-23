# Chat, compared with Google Chat

These measurements guide the Workspace [Chat module](../../modules/chat/README.md). The M1 conversation interface and its acceptance are tracked in [#138](https://github.com/dream-num/open-workspace/pull/138).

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

## A space and its threads, measured on 2026-11-23

Read in the owner's Business Plus test organization at a viewport of 1440×747 (window 1440×900), light theme, with the drawer open, in a test space holding two messages and a thread reply.

| Part | Google Chat |
| --- | --- |
| Drawer | 250px wide. "New chat" 130×56, white, radius 16px, a shadow; it opens a 296px panel on `#f0f4f9` with a people field 272×52 on `#dde3ea` and 52px rows Create a space, Browse spaces, Find apps, Message requests, and "Start chat" at the bottom. Sections Shortcuts, Agents, Direct messages, Spaces and Apps, each a 500 12px/24px heading with a fold arrow; entries 206×28, radius 16px, 14px/16px; the current one on `#c2e7ff` in `#004a77`. An empty section says what to do in 14px/20px `#5e5e5e` with a `#0b57d0` link ("Start a chat", "Create or find a space"); "Browse spaces" follows the spaces |
| Home list | A white panel 559px wide, radius 28px, at x 250; "Home" 24px/32px with an "Unread" switch and a "Thread" filter chip 86×28 (radius 36px); a dismissible banner card; rows 60px with a 1px `#e1e3e1` line, the name 700 14px/20px when unread, an "App" badge 500 12px/12px `#444746`, the time 700 12px/16px when unread and a dot |
| Split pane | Without a conversation, the right panel (559px, white, radius 28px) shows an illustration, "Select a conversation to view" and where to turn the split pane off |
| Create a space | A dialog 554×589 on `#e9eef6`, radius 28px, a shadow: title 24px/32px; a 56px emoji button (radius 8px) beside the name field 438×56 with a "0/128" counter in 12px/16px `#444746`; "What is this space for?" in 500 16px/24px with the radios Collaboration and Announcements, each with a 12px/16px `#444746` line; "Access settings" with the organization as a 700 16px `#0b57d0` dropdown and who can find and join; "Allow external members to join", which cannot be changed afterwards; Cancel and Create |
| A space | The conversation takes the whole content area (1134px) on white. Header 65px with a 1px `#f2f2f2` line: back, a 32px letter tile on `#f0f4f9` (radius 8px), the name 22px with ▾, search in this chat, open in a pop-up; on the right Meet ▾, Members with its count, Shared, Tasks, Thread, Board, full screen and close, 40px round buttons in `#444746` |
| First visit | A welcome card ("welcome to your new collaboration space") with tonal pills 40px, radius 20px, on `#c2e7ff`: Add members, Share a file, Assign tasks; a strip of suggested apps |
| Timeline | Day labels and system lines ("You created this space today", access changes with "Copy link") centred in 12px/16px `#444746` |
| Own messages | Right-aligned; the time ("Now") in 500 11px/16px `#5e5e5e` above; bubbles 16px/20px `#1f1f1f` on `#d3e3fd`, radius 20px with the corner towards the sender squared to 4px (20 20 4 20 for the first of a run, 20 4 20 20 after it). Double asterisks are not formatting |
| Hover actions | A 244×28 bar above the message, radius 20px: three quick reactions, Add reaction, Edit, Reply in thread and More, 28px round buttons in `#444746` |
| More | A 183px menu, radius 16px, padding 8px 0, 32px rows (padding 6px 12px, 14.4px/20px): Quote in reply, Forward message; Mark as unread, Star, Pin to board, Forward to inbox, Create space task, Copy message link; See message views; Delete. There is no Translate on one's own message in the account's language |
| Replies | Under a message with replies, "1 reply · Now" in 500 12px/16px `#5e5e5e`. Reply in thread splits the content into two white panes on a `#f0f4f9` frame (radius 28px): the conversation (555px) and the thread, whose header is "Thread" 22px/24px, a "Following ▾" chip 107×24 (radius 12px, `#c2e7ff`), the same tools, full screen and close; the root message, "1 reply", the replies and its own "Reply" composer |
| Composer | A 32×48 "+" pill on `#c2e7ff` in `#004a77` (Google Workspace tools), then a pill 740×64, radius 28px, holding a 14px/20px field ("History is on") and Formatting, Emoji, GIF or sticker, Upload file and Recording; at the end Schedule send ▾ and Send, grey until there is text |

Not measured yet: a direct message, mentions and the unread marks in the drawer from another person, search results, Translate on a message in another language, the pop-up window and the narrow layout.

## Translate

In a workspace with both Chat and Translation enabled, focus or hover over a text message to reveal **Message actions**, then choose **Translate message**. The result appears beneath that message for the requesting reader. **Hide translation** dismisses it. An edit clears the earlier result, and a failed provider request offers a retry while keeping the original message visible.

The signed-in Google Chat measurement on 2026-11-20 covered the home page. The translate action on a message still needs a read-only comparison in the owner's authorized Chrome at 1440×900 and 390×844. Record the toolbar and menu geometry, type, spacing, colors and focus state at both sizes.

## Notifications

The shared inbox, bell and desktop preferences are documented in [Notifications](notifications.md). The signed-in Google Chat and Gmail measurements requested by #60 are pending.
