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

### Search, measured on 2026-11-23

| Part | Google Chat |
| --- | --- |
| Search | Typing in "Search chat" offers one row under the field ("<words> · Search all results", Enter). The results page (`/app/search?q=…`) has filter chips 32px high, white, radius 8px, 1px `#c4c7c5`, 500 14px/18px `#444746`: From ▾, Said in ▾, Date ▾, Has file ▾, Has link, Mentions me, and "✓ Only conversations I'm in" chosen (`#d3e3fd`, `#0842a0`); a banner 68px high on `#d3e3fd`, radius 16px, "Get answers from Gemini" with "Try it out" filled `#0b57d0` and ×; "Conversations" 400 24px/32px with "Most relevant ▾" at the right; each result a row 59px high (hover `#e2ebf9`, radius 8px): the space's tile, its name 500 14px/20px, the message 14px/20px with the match highlighted in yellow, the time at the right |

### With a second person, measured on 2026-11-23

Read once the second test account had signed in and written, at 1440×747 CSS pixels. What the two test accounts wrote is not recorded.

| Part | Google Chat |
| --- | --- |
| Incoming messages | A 32px round picture at the left of the first message of a run; above it the name 500 12px/16px `#1f1f1f` and the age ("1 min") 500 11px/16px `#5e5e5e`; bubbles 14px/20px `#1f1f1f` on `#f2f2f2`, padding 8px 12px, radius 20px with the corners towards the sender squared to 4px (20 20 20 4 for the first, 4 20 20 4 after it). Under the last one a "Reply" text chip, 500 12px/16px `#5e5e5e` |
| Unread | A blue wavy line across the conversation with "Unread" 500 12px/16px `#0b57d0` in its middle, above the first message not yet seen |
| Rich text | Messages carry formatting: bold, italic, underline, strikethrough, colour, bulleted and numbered lists, quotes, links, inline code (a white chip in 12.8px monospace, padding 1px 4px, inside the bubble) and code blocks. The "A" button in the composer opens the toolbar: the composer grows to 740×112 with a row 476×44 of 32px buttons, radius 12px, `#444746`: Bold, Italic, Underline, Text color, Strikethrough; Bulleted list, Numbered list; Block quote, Insert link; Code, Code block; and "Refine", Gemini's rewrite, grey until there is text. An active button, and "A" while the toolbar is open, is `#fdd7fa` with `#2a122c`. The usual shortcuts apply while typing |
| Mention picker | Typing @ opens a panel 533×392 above the composer, white, radius 28px, a 2px `#f0f4f9` border and a shadow: groups headed in 500 14px/20px `#444746` (People, Apps, Files, Spaces) with rows 529×44, padding 0 12px 0 16px, the current one `#e1e3e1`. People starts with "all — Everyone in this space", then people with a 32px picture, the name 14px/20px and the address in 12px; Apps offers Chat apps; Files the person's recent Drive files; Spaces other spaces. Typing narrows it from the first letter, by the start of the name and of app names, and ends with "No more results" in `#747775` |
| Finding a new colleague | The owner found the same day that a colleague whose account had just been created, and who had not signed in yet, was only offered once the whole address was typed. After that person signed in and joined a conversation, one letter was enough, in a space they were not in as well. What this application does instead is in [requirements-people-and-mentions.md](../requirements-people-and-mentions.md), PEO-003 |
| Mentioning someone outside the space | Sending asks "Add to conversation?" in a dialog on `#e9eef6`, radius 28px: new members can read everything posted before; the address as a bullet; "Send message only" as a text button and "Add member & send" filled. Adding leaves a line "<name> added <name>" 12px/16px `#5e5e5e` in the conversation |
| A mention and reactions | A sent mention is a white pill inside the bubble, 18px high, radius 9999px, 500 14px/20px `#0b57d0`. Reactions sit under a message as chips 48×32, white, radius 8px, 1px `#d3e3fd`, the emoji and its count |
| Actions on another's message | The hover bar offers three quick reactions, Add reaction, Reply in thread and More; More has Forward message; Mark as unread, Star, Pin to board, Forward to inbox, Create space task, Copy message link; See message views; and Delete for a space manager. A message in the account's own language offers no Translate |
| A direct message | The header shows the person's 32px picture with a presence dot (green, 8px) and the name 400 22px/28px with ▾; at the right a call button with a ▾ (Call <name>, Send a Meet link, Start a huddle, in a menu 164px wide, radius 20px, rows 36px), members, files, a summary button and the pinned board. The first screen shows the picture large, the name, the address, the person's local time and "You created this chat today"; then "HISTORY IS ON — Messages sent with history on are saved". A picture or GIF is a tile 500px wide with a 2px `#f2f2f2` border and the bubble's corners; a 14px picture of the reader under the last message they have seen marks it read |
| A conversation's menu | From the name: Open chat in a pop-up, Search in this chat; View members, Apps & integrations, Start a new chat (with these people and more); Mark as unread, Pin, Mute, Notifications (All), Turn off history ("Deletes new messages in 24 hours"); Block, Hide conversation, Delete conversation. A menu 272px wide, radius 4px, two-line rows where there is an explanation |
| Drawer | Direct messages list people by their name once they have signed in, by address before; the current row is `#b2dcf7`; hovering a section head shows an "Unread" switch and ⋮, and a row shows "Open in a pop-up" and ⋮. A conversation with an unsent draft shows a pencil, and a "Drafts" shortcut appears with its count |
| Mentions | The Mentions shortcut is a page titled "Mentions" 400 24px/32px; empty, an illustration and "You don't have any mentions" |
| Ask Gemini | An entry under "Agents", pinned. Its page: the spark and "Ask Gemini" 22px with a "Beta" chip (500 12px/16px `#0842a0` on `#d3e3fd`, radius 4px); a greeting 400 36px/44px in a blue-to-violet gradient ("Good evening, <name>") and a 14px/20px line; chips 30px high on `#e9eef6`, radius 9999px, 500 14px/20px (Learn about Ask Gemini, Set preferences, Check my schedule); "Recent" 500 12px/16px `#444746` over rows 658×58 on `#f8fafd`, radius 16px, each a past conversation with a 40px white icon tile, its first question in 14px/20px `#444746` and its age; the composer "Ask Gemini…" with + and upload; and "Gemini in Workspace can make mistakes, including about people". A conversation is a thread: its first question becomes the title (18px/24px over "Ask Gemini · Beta"), with a new-conversation button at the right; the person's words in the blue bubble at the right; the answer at the left under "Ask Gemini" and its age, in a bubble on `#f2f2f2`, radius 20px, 640px wide, starting with "Show thinking ›" 500 12px/16px `#444746`; the composer reads "Reply" |

Not measured yet: Translate on a message in another language (the second account wrote in the account's language), a mention of oneself in the Mentions list, the pop-up window (it opens a separate browser window) and the narrow layout.

## Translate

In a workspace with both Chat and Translation enabled, focus or hover over a text message to reveal **Message actions**, then choose **Translate message**. The result appears beneath that message for the requesting reader. **Hide translation** dismisses it. An edit clears the earlier result, and a failed provider request offers a retry while keeping the original message visible.

The signed-in Google Chat measurement on 2026-11-20 covered the home page. The translate action on a message still needs a read-only comparison in the owner's authorized Chrome at 1440×900 and 390×844. Record the toolbar and menu geometry, type, spacing, colors and focus state at both sizes.

## Notifications

The shared inbox, bell and desktop preferences are documented in [Notifications](notifications.md). The signed-in Google Chat and Gmail measurements requested by #60 are pending.
