# Mail, compared with Gmail

The mail module ([modules/mail](../../modules/mail/README.md)) draws Web Mail from E2 on, from the measures below; "Web Mail as built" at the end says which it uses and what was not compared.

Read from Gmail on 2026-11-20 in a window 2560×1313 CSS pixels, light theme, default density. Nothing was changed in the account, and none of its content is recorded here. Positions are from the window's left edge; the list, the conversation and the composer keep their sizes at other widths, and what stretches is said.

## Group mail

Google Groups shows an address and membership subscription in My groups. The Mail composer keeps the group address in From, separate from the personal mailbox where Sent is stored. Group conversations offer explicit reply targets. The administration panel uses the existing settings row, selection control, source labels and effective permissions table in both interface packs. In the supplied 4288 × 2361 Google Groups reference the two-line group entry runs from y=424 to y=514 (90 image pixels), with a 56 image-pixel avatar and a separate subscription selector. These are screenshot pixels, without an assumed CSS scale.

The source table and the administrator assistant are specific to Open Workspace. At 1440 × 900 in Chrome both packs use a 16 CSS px gap between form sections and a 12 CSS px inset for the selected-scope request. Opening the help text shows a read-only prompt with the exact target. Copying it never executes an action. The address can be paused while keeping internal discussions.

BP25 review, 2026-12-18. In the default pack at 1440 × 900, examples sit below the description in the left column. The saved rules, member review and pending changes share the right column. The preview has a 3 px start border and 12 px inset. At 390 × 844 the setting stacks, the rule source sits under its value and the four member columns fit within the permissions panel. The browser scenario in `tests/mail-native.spec.ts` checks English and Simplified Chinese, including invalid domains and reloading after a concurrent edit.

## The inbox

In the workspace header at 1280px a long account name left 192–214px for search. The options panel needs space for a 120px label and a date field. Above 960px it uses at least 416px. At narrower widths it leaves 8px on either side of the screen. Escape closes an open folder picker first, then returns focus to the options button. New and renamed labels use the workspace dialog with a 480px maximum width, 24px padding and 16px minimum side margins.

Add another mailbox (MAIL-007, MAIL-025) uses the same native modal as personal imports. Its maximum width is 560px with 16px viewport margins. Opening focuses Close. Escape dismisses it.

| Part | Gmail |
| --- | --- |
| Page | `#f8fafd` behind everything |
| Top bar | 64px high on the page color. Main menu button 48px round at x=12 (12px padding); the logo and the product name from x=64. Search field from x=256, 720×48, radius 24px, `#e9eef6`, 16px type; a 48px search button at its left and a 56px options button at its right. On the right, 40px round buttons: Support at x=2314, Settings at x=2362, the launcher at x=2458 and the account picture at x=2506 |
| Compose | At (8, 72), 142×56, radius 16px, `#c2e7ff`, text 14px/500 `#001d35`, a 56px icon area and 24px padding on the right |
| Navigation | 256px wide. Entries 240×32 from x=0, rounded on the right only (radius 0 16px 16px 0), one every 32px. 20px icon at x=26, label 14px/20px at x=64, count right-aligned in 12px/20px bold. The current entry is `#d3e3fd` with its label 700 in `#001d35`. Labels follow under a heading, with a create button |
| List panel | White from x=256 to the side panel, radius 16px, 16px from the bottom |
| Toolbar | 48px high with 16px padding: select box with its menu, refresh, more. On the right "1–50 of n" in 12px `#5e5e5e` and older and newer, 20px icons 40px apart |
| Category tabs | 56px high, 253px wide each: 20px icon at +16, label 14px/16px/500. The current tab's label is `#0b57d0` with a 3px `#0b57d0` bar along the bottom, radius 3px 3px 0 0. A count of new mail is a chip in 12px/16px/500, white on `#0b57d0`, radius 8px, padding 0 4px |
| Rows | 40px high with 10px vertical padding, separated by an inset line `0 -1px rgba(100,121,143,.12)`. Cells from x=256: a 3px handle, checkbox 20px at x=272, star 20px at x=302, importance 30px, sender 200px wide with 32px padding on the right, then subject and snippet filling the row, then attachments and the hover actions, and the date in a 72px cell. Type 14px/20px, the date 12px/20px |
| Unread and read | Unread: white, sender and subject 700, date `#202124`. Read: `#f2f6fc`, everything 400, snippet and date `#5f6368` |
| Side panel | 56px wide at the right edge on the page color, with 56×56 cells for Calendar, Keep, Tasks, Contacts and add-ons |

In Open Workspace, the Mail AI button uses a 20px star and a 6px gap to its label to distinguish it from the workspace assistant. The selected button uses the primary container color. At 720px and below, the workspace assistant leaves the bar and the 40px Mail AI button shows just the star.

## A conversation

| Part | Gmail |
| --- | --- |
| Toolbar | From x=272, 20px icons 40px apart: Back; Archive, Report spam, Delete; Mark as unread, Move to, More. Groups are separated by a short line. Newer and older at the right |
| Subject | At x=328, 22px/28px/400 `#1f1f1f`, followed by the label chips |
| Message header | Picture 40px round at x=272. Sender 14px/20px/700 `#1f1f1f` at x=328, the address in 12px `#5e5e5e` after it, "to me" with a details arrow in 12px `#5e5e5e` below. Date 12px `#5e5e5e` at the right, then star, reply and more |
| Body | From x=328. The message's own styles; without them 13px/19.5px Arial `#222` |
| Reply, Forward | Outlined buttons 36px high, radius 18px, border `#747775`, 14px/20px/500 `#444746`, padding 0 16px 0 12px, 8px apart, under the last message |

## The composer

| Part | Gmail |
| --- | --- |
| Window | 600×616, flush with the bottom of the window and 15px left of the side panel, radius 20px, shadow `0 8px 10px 1px rgba(0,0,0,.14), 0 3px 14px 2px rgba(0,0,0,.12), 0 5px 5px -3px rgba(0,0,0,.2)` |
| Title bar | 40px high, "New Message" 14px/20px/500 `#041e49` at +16; Minimize, Full screen and Save & close as 24px buttons 4px apart at the right. The white body below has radius 0 0 20px 20px |
| Fields | To: a row with the recipients field (14px/20px), Cc and Bcc at its right. Subject: 14px/20px. Body: from +16, 568px wide |
| Bottom bar | Send 72×36 on `#0b57d0`, white 14px/500, radius 18px 0 0 18px, joined to a 33px arrow for send options. Then 20px icons 32px apart: formatting, Help me write, attach, link, emoji, Drive, photo, confidential mode, signature, more. Discard at the right |

In Open Workspace, the Mail merge action uses a 20px Material group symbol with a 6px gap to its label. Mail merge and the separate Bcc button share an 8px trailing inset inside their buttons, while Cc and Bcc open and focus their own recipient rows independently. In English and Simplified Chinese at 320, 390 and 1440 CSS px, the sender address can wrap while these actions stay on one line. In To, Cc and Bcc, Enter accepts the highlighted address when one is available. Enter in a text field keeps the composer open. Enter on the Send button sends the message.

At 320 × 844 CSS px, the address takes its own row above the recipient's name and company. The preview selector wraps within its panel. The message fields scroll between the title and the bottom toolbar, so Send and Discard stay visible when a draft contains several recipients, a file preview and attachments. On compact screens the saved status has its own line above the buttons.

Opening the Drive picker focuses its search field. Tab and Shift+Tab move among the picker controls. Escape closes it and returns focus to Insert files using Drive. In the mailbox, choosing a folder clears the previous search text. Using the browser's Back button restores the query and its results.

At 1440×900 in desktop Chrome, Open Workspace places Help me write between Send and Attach. The 20px symbol sits in the same 40×40px button as Attach. The review panel measured 568px wide inside the 600px composer. Its height follows the proposed text. Gmail’s toolbar measurements above and its [documented draft and insert interaction](https://support.google.com/mail/answer/13955415) are the comparison.

**Proofreading an outgoing draft.** In Help me write, the writer can ask for a review of the current body. On 2026-11-29 at 1440×900 in desktop Chrome, the panel measured 568×240px inside the 600px composer for the one-sentence fixture. It shows underlined words and a live preview of the selected corrections. Clicking an underline or pressing Space on its focused button includes or skips that change. Gmail offers a separate suggestion card on click. OWS applies the chosen set when the writer selects Apply corrections. With native `open-workspace-mail` and the installed Qwen model, the SQLite and PostgreSQL desktop cases corrected “recieved” to “received” while preserving the named place and weekday. Dismissing kept the original; applying and closing saved the correction in Drafts and left Sent unchanged. Gmail offers individual underlined grammar and style suggestions in the editor. [Gmail proofreading](https://support.google.com/mail/answer/16887555?hl=en)

## Measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) at 1868×1041 CSS pixels, light theme. The reading pane was turned on to measure it and turned off again; Google's own welcome messages were opened. None of the account's content is recorded.

### What Workspace adds

| Part | Gmail in Google Workspace |
| --- | --- |
| App rail | A column 68px wide on `#e9eef6` at the far left, before Gmail's own navigation: Mail, Chat and Meet, each a 44×30 pill (radius 22px; the current one `#d3e3fd`) with an unread badge and a 500 12px/16px label under it, one every 64px |
| Bar | After the search field: a status pill "● Active ▾", Help, Settings, a "Studio" button (Workspace Studio's flows), Ask Gemini, the launcher and the account |
| Setup card | A new account sees a card at the top of the list: a 48px head on `#f0f4f9`, radius 16px 16px 0 0, "Gmail setup 25% complete" 500 14px/20px `#444746` with a progress ring and "Snooze"; then rows 64px high on `#f0f4f9`, radius 4px, 2px apart: a 40px tinted icon tile, the title 500 14px/20px `#1f1f1f` (with a "Required" chip, 500 12px/16px white on red, where it applies), a 14px/20px `#444746` line, the action as a 500 14px `#0b57d0` text button and ⋮; "Show less" at the end |
| Share in chat | Under a conversation, after Reply and Forward: an emoji reaction button and "Share in chat" (144×36, outlined like Reply). The first time a blue tip points at it: 290×156 on `#1a73e8`, radius 8px, padding 16px 16px 8px, a 500 16px/24px white title, 14px/20px white text, "Got it" |

### Quick settings, the reading pane, search and settings

| Part | Gmail |
| --- | --- |
| Quick settings | The gear opens a panel 320px wide, white, radius 16px, a shadow, docked at the right under the bar; the list narrows. "Quick settings" and ×; "See all settings" as an outlined pill 288×36 (500 14px `#1a73e8`); "Manage this organization" 268×36; sections divided by 1px `#e5e5e5` with 500 12px `#444746` headings: Apps in Gmail (Chat and Meet, Customize), Density (Default, Comfortable, Compact as radios with 60×40 thumbnails, the chosen one outlined 2px `#1a73e8`), Theme, Inbox type (Default, Important first, Unread first, Starred first, Priority Inbox, Multiple Inboxes, some with "Customize"), Reading pane (No split, Right of inbox, Below inbox), Email threading (Conversation view) |
| Turning the pane on | "To turn on reading pane, Dream Mail needs to reload" with Cancel and Reload; the reload goes through the loading screen: the M mark, a thin red progress line under it and "Google Workspace" |
| Right of inbox | The list keeps 742px on the left with its 40px rows (sender and subject narrower, the snippet cut, the date kept); a 5px handle to drag the split; the conversation on the right, or "No conversations selected" centred in 14px with the footer links at the bottom. The selected row is `#d2e3fc`. The toolbar over the list carries the conversation's actions once one is selected (archive, report, delete, mark unread, snooze, add to Tasks, move, label, more), and a split toggle "▥ ▾" after the pager switches between no split, vertical and horizontal. In the pane the subject is 22px/28px with its label chip, print and open in a new window at the right; the header and body are as in the full view |
| Row hover | The date gives way to quick actions as 20px icons: archive, delete, mark as read or unread, snooze |
| Search, typing | The field turns white (720px, radius 24px, a shadow) with a panel under it, radius 0 0 8px 8px: a row of refinement chips (white, radius 8px, 1px `#444746`, 500 14px/18px `#444746`: Has attachment, Last 7 days, From me) above a 1px `#d9d9d9` line; a note that search history is on, with "Learn more"; as one types, matching messages (an envelope, the subject 14px/22px with the match in bold, sender and recipient in 12px, the time 12px `#5f6368`) and "All search results for "…"" with "Press ENTER" |
| Search results | The query stays in the field with ×. Above the list a segmented control 265×32, white, radius 8px: Mail (chosen, 500 14px/18px `#041e49` on the tonal fill), Conversations, Spaces, since Workspace search also finds Chat; at the right "Showing most relevant ▾" (166×28 on `#f0f4f9`, radius 14px, 500 12px `#444746`), the pager and the split toggle. Each row shows its label chip ("Inbox", 12px/18px `#444746`, radius 4px) before the subject, and the matched words 700 on `#fde293` |
| Settings | "See all settings" (`#settings/general`) inside the white panel: "Settings" 400 22px `#202124`; tabs 40px high with a shadow below: General, Labels, Inbox, Accounts, Filters and Blocked Addresses, Forwarding and POP/IMAP, Add-ons, Chat and Meet, Advanced, Offline, Themes (500 14px/40px `#202124`, the current one `#1a73e8`). Then the older form style: each setting's name 700 14px/20px `#202124` in a 285px column, padding 10px 0, a 1px `#e5e5e5` line below, "Learn more" in `#1155cc`, the controls at the right (selects, radios, checkboxes, 14px/20px). General: Language, Maximum page size, Undo Send, Default reply behavior, Hover actions, Send and Archive, Default text style, Images, Dynamic email, Grammar, Spelling, Autocorrect, Smart Compose, Smart Compose personalization, Conversation View, Nudges, Smart Reply, Preview Pane, Smart features, Google Workspace smart features, Desktop notifications, Stars, Keyboard shortcuts, Button labels, My picture, Create contacts for auto-complete, Signature, Personal level indicators, Snippets, Vacation responder |

## Not measured

A narrow window, and the settings tabs other than General. Not captured for E2 either: the account switcher with several accounts and a delegated mailbox, which the work package asked for; the machine E2 was built on had no access to Google's products.

## Web Mail as built (E2)

Built on 2026-11-25 from the measures above, at default density, without a new capture of Gmail ([modules/mail/client/mail.css](../../modules/mail/client/mail.css)).

### Communication rail and message actions (MAIL-020, MAIL-023)

On 2026-12-14 the owner supplied a folded Gmail inbox capture at 5120 × 2700 device pixels. At 2×, the rail ends at 68 CSS px, the folded message panel begins at 84 px and the search field begins at 324 px. The toolbar occupies 48 px below the 64 px header. Normal rows occupy 40 px and the row with a single line of attachment chips occupies 80 px. These agree with the earlier Workspace measurements above. The signed-in browser was unavailable for a new measurement of the open menus.

In Open Workspace at 1440 × 900 in Chrome, the Google pack places the search field and expanded panel at 324 px. The main menu hides the 256 px folder column and leaves 16 px between the rail and panel. Hovering Mail reveals the same folders over the list. Chat offers its home, mentions and starred messages. In the Google pack, opening Chat or a recent conversation from the Mail rail keeps that rail beside the Chat drawer at desktop widths. The tab remembers the layout in browser history, including when returning from Mail or Meet. The rail stays visible while Chat or Mail loads. Opening Chat directly, from the app launcher or in a new tab shows only the Chat drawer. At 1440 × 900, the rail starts below the 64 px header and occupies 68 × 836 px. The 40 px menu button sits 14 px from the left edge, centered over the rail. The Chat logo starts at 86 px and the drawer at 68 px. Hovering Chat or pressing Down Arrow shows up to three direct conversations and three recent group conversations or spaces, with Chat giving pinned conversations priority when choosing the shortlist. Direct messages retain Chat's order. The combined group and space list sorts the candidates by activity. These are local preview limits. The menu reads only on demand. Each 36 px row opens the conversation itself. Chat supplies the same 24 px avatars as its drawer. Groups and spaces use up to four member portraits in stable order, or their custom cover. Clearing a cover restores the collage on the next hover. The Mail folder column remembers its folded state in the tab. Slack keeps its existing shell and recent-item menu. Down Arrow or Space opens shortcuts from the keyboard. Escape returns focus to the trigger. The Slack pack retains its workspace rail, and at 720 px or below Mail uses the existing phone drawer.

[Gmail navigation](https://support.google.com/mail/answer/11555490?hl=en) and [Meet in Gmail](https://support.google.com/mail/answer/9822902?hl=en) describe the interactions. The work-account variant uses New meeting, Join a meeting and My meetings. Hovering Meet only reads the list. Clicking the icon opens Meet within Mail and keeps the two sidebar preferences separate. Only current and upcoming Calendar appointments with a linked room appear. Hovering a meeting offers Join now. Selecting it opens its details. Clicking Meet with appointments available opens the earliest active or upcoming meeting. The Mail route keeps the selection so browser history can return to the same appointment. At 1440 × 900, the details use a centered 840 px column with a 64 px date tile. The meeting time, duration, time zone, link and admission settings sit beside the organizer and guests. Calendar supplies the location, description and names visible to the reader. The invitation is optional and the join link remains available if that read fails. The two columns stack when the available content width is at most 640 px. These local choices support the prepare and discuss stages. The standalone Meet page retains its own Meetings and Calls navigation.

New meeting creates one link on demand. Send invite prepares an editable Mail draft. Joining accepts workspace links and meeting codes, including codes without hyphens. Workspace has no meeting nickname lookup. Joining opens the existing pre-call page. The 256 px shortcut panel, 40 px actions and 460 px maximum dialog width are local choices using the Mail layout and controls. The [Chrome test](../../tests/mail.spec.ts) exercises these states with test accounts and stops before a call.

The desktop toolbar stays above the scrolling list. On hover the date gives way to a separate column of 36 px round controls on 40 px centers. The message and its attachment chips keep their vertical positions. The [browser scenario](../../tests/mail.spec.ts) uses synthetic mail. The rail follows the apps the workspace offers and shows the selected mailbox's unread count. The project keeps its own product marks, mailbox switcher and account controls.

### Other inbox controls

| Part | Web Mail | Against Gmail |
| --- | --- | --- |
| Page and bar | `#f8fafd`; the bar 64px; the search field 720×48, radius 24px, `#e9eef6`, 16px type, a search button at its left and the options button at its right; white with a shadow when focused | As measured. The language, panels and launcher keep the workspace's places |
| Menu of mailboxes | Before the account at the top right: the current mailbox's 32px picture and its address, then a menu 340px wide, radius 16px, rows 56px with the picture, name, address and, for a shared one, what the person may do there; the current row `#d3e3fd` with a check | Not measured: Gmail's account switcher was not captured. Gmail switches accounts from the account picture; here the workspace's account stays the account, and mailboxes switch in a menu of their own beside it (MAIL-022) |
| Compose | 142×56 at (8, 72), radius 16px, `#c2e7ff`, 14px/500 `#001d35` | As measured |
| Navigation | 256px; entries 240×32, radius 0 16px 16px 0, icon at 26px, current `#d3e3fd` and 700 `#001d35`; Inbox, Sent, Drafts, All Mail, Trash. Counts right-aligned in 700 12px/20px: the inbox's unread mail (the entry then 700), the number of drafts; then "Labels" (500 16px/24px) with a 32px create button, each label an entry with its unread count, and Edit and Remove as 32px buttons on hover | As measured, from the measures of 2026-11-20 (E2's second part, without a new capture). Gmail counts unread conversations; here messages are counted, as the providers count them. Label colours, nesting, "More" and Gmail's other system folders (Starred, Snoozed, Spam, Important) are not built |
| Label chips and drafts | In a row, each label as a chip before the subject: 12px/18px `#444746` on `#ddd`, radius 4px, padding 0 4px, as the measured "Inbox" chip; in Drafts, "Draft" in `#b3261e` before the recipients, and a click opens the composer, as Gmail does. The composer's bottom bar says "Saving…" and "Draft saved" in 12px `#444746` before Discard. After another tab sends the saved draft, Compose opens the usual new-message window | Gmail's label chip colours and its "Draft saved" placement were not measured |
| List | White panel, radius 16px, 16px from the bottom; toolbar 48px with refresh, "1–50 of n" in 12px `#5e5e5e`, newer and older; rows 40px, unread white and 700, read `#f2f6fc`, the inset line `rgba(100,121,143,.12)`; sender 200px with 32px after it; the date in 72px, 12px | The message star uses a 32px round button preceding the sender. Its 20px outlined icon fills when starred, matching the measured Gmail icon and 40px row. The selection checkbox and row actions are implemented below. Importance and category tabs remain open. |
| Conversation | Toolbar with back and mark as unread; subject 22px/28px `#1f1f1f` at 72px; picture 40px; sender 14px/20px/700; "to" and the date in 12px `#5e5e5e`; text 13px/19.5px Arial `#222`; files as 48px chips; Reply, Reply all and Forward outlined, 36px high, radius 18px, border `#747775`, 14px/500 `#444746`, 8px apart | Archive, Delete (or Move to Inbox in the Trash and for archived mail) and Labels after Back, 20px icons in 40px round buttons; Labels opens a 240px menu "Label as:" with a checkbox per label and Create new label, each disabled with the provider's reason where it does not do it. No report spam, snooze, move or more. The row actions use the Material Symbols for Archive and Move to Inbox. Reply is disabled with the reason in a shared mailbox one may only read |
| Star in a conversation | Each message has its own star beside its date. The button exposes its state to keyboard and screen-reader users. Returning to the list shows the same state. | Gmail also places its message star beside the date. |
| Composer | 600×620 floating window at 24px from the right and 16px from the bottom (matching the list panel), radius 16px, Gmail's shadow; title bar 40px, 14px/500 `#041e49` on `#f2f6fc` with Minimize, Full screen (centered up to 1040×820) and Save & close; From, To with independent Cc and Bcc triggers, Subject, the body (textarea promoted seamlessly to sanitized HTML on formatting); toggleable floating formatting bar above the footer (Undo, Redo, Size, Bold, Italic, Underline, Strikethrough, Text & Background color, Align, Numbered/Bulleted lists, Indent, Quote, Clear formatting); bottom bar with Send 36px high on `#0b57d0`, radius 18px, `Aa` Formatting toggle, Attach, Insert link, Insert emoji, Insert files using Drive (shared OD3 `FilePicker`), Insert image, Help me write, and Discard at the right | Matches Gmail's elevated compose geometry, full-screen toggle, independent Cc/Bcc buttons, floating formatting bar and compact 32px footer tools. From is always shown, as MAIL-023 asks. Send options, confidential mode and signature switcher are not offered rather than faked |
| Search options | A panel under the field, radius 0 0 8px 8px: From, To, Subject, Has the words, a date after and a date until, where to search, Has attachment; a condition the mailbox's provider cannot answer is disabled with the reason | Gmail's panel has "Doesn't have", size and "Date within"; here the two dates stand for "Date within" and the others are not offered. Results have no relevance order or highlighted words |
| A phone | At 960px and below, search occupies its own 48px row under the mailbox actions. At 390×844 the empty input measured 286px wide in Chrome and 246px with the clear button visible. At 720px and below, the menu opens navigation over the list and the composer takes the screen’s width. | The compact layout follows the workspace file-home header. Gmail’s narrow window was not measured. |

The pages were not put side by side with Gmail: that comparison, with the screenshots, is left to the review of the pull request.

## Web Mail as built (E4)

Built on 2026-11-25 without a capture of Gmail: the screens the work package names (a message with a Google Sheets chip, Show original, Download message, images blocked from an unknown sender) were not captured, since the machine E4 was built on had no access to Google's products. The parts below follow the measures above and the workspace's tokens ([modules/mail/client/mail.css](../../modules/mail/client/mail.css)); their comparison side by side is left to the review of the pull request.

| Part | Web Mail | Against Gmail |
| --- | --- | --- |
| A message's HTML | Drawn at 56px, as the text is, in a frame without scripts whose height follows its content; 14px/20px Arial `#1f1f1f`, pictures no wider than the pane | Not measured. Gmail draws HTML in the page itself; here it is a sandboxed frame, so that what the cleaning missed still runs nothing |
| Pictures not displayed | A bar above the body on `#f2f6fc`, radius 8px, 13px `#444746`: "Images are not displayed." and "Display images below" as a text button | Gmail's wording; its look, and "Always display images from …" (MAIL-060's P1), not measured or built |
| Message actions | Download message, Show original and Forward as attachment as 32px round buttons at the right of the message's header. The actions wrap below the addresses when there is less than 160px for the sender. Long addresses wrap within their column | Gmail has them in the message's ⋮ menu; the menu was not measured, so they stand as buttons |
| Plain-text web address | A standalone HTTP or HTTPS address uses the message’s 13px/19.5px text, the interface primary link color and an underline. In the first-day welcome, Chrome activates each address directly from the delivered message at desktop and phone widths. | Uses the measured Gmail conversation text above. |
| Colleague link in a member's welcome | The signed-in member searches their own organization with the shared people picker and opens the selected person's card. At 390×844 CSS px the search field is 40 px high and the page fits the viewport. An administrator follows the same link into the invitation directory. | Uses the existing [people picker and person card measurements](README.md#people). |
| Show original | A dialog, radius 28px, up to 880px wide: Download original, then the message in 12px/18px monospace on `#f8fafd` | Gmail opens a page of its own with a summary table above the source; not measured |
| What protects a message | Under the header, 12px `#5e5e5e` with a shield: "Ordinary mail: encrypted between servers only where both support it, and not end-to-end encrypted." | Gmail says "security: Standard encryption (TLS)" in the header's details, which needs the receiving server's record; this says what always holds (MAIL-064) |
| Sheet card | 200px wide, 1px `#c4c7c5`, radius 8px: the sheet's cover 120px high on `#f8fafd`, then a 40px line with the sheet's icon in `#188038` and its name in 500 14px/20px; the border `#0b57d0` on hover. Restricted: a lock instead of the cover and "You don't have access to this file". Opens in a new tab | Gmail's Drive chip was not measured |
| Composer | Insert files using Drive beside Attach (Gmail's label; a drive icon of Material Symbols, not Google Drive's mark); the workspace's one Drive picker ([drive.md](drive.md#the-shared-picker-od3)), several files at once, with Upload into Mail/<mailbox> (OD3); 36px chips show a 20px file type icon and a delivery label. A downloadable, unprotected upload offers **Drive link** and **Attach a copy**. Attachments show their size. Link warnings appear below the chip with "… can't open this file." and "… is outside your organization" in 12px `#8a5a00` and Share in Drive; a message forwarded as an attachment as a chip "<subject>.eml" | Gmail's Insert files using Drive dialog and its sharing prompt at sending were not measured; here the check is shown while writing, and again at Send in the platform's dialog of who cannot open a file (OD3), as Gmail asks at sending |
| Delivery | Under a sent message, "Delivery" in 500 12px `#444746`, then each recipient in 12px with its state (bounced in the error color, queued and retrying in `#8a5a00`), the time and the server's answer | Gmail shows no delivery per recipient; this is the workspace's own (MAIL-030) |
| Admin › Apps › Mail › Delivery | The console's filters (sender, recipient, Message-ID, two dates) and table (sent, sender, recipient, state, the server's answer, last change) | The console's own pattern, as the audit log's |
| A phone | Under 720px the body, cards and delivery lose their 56px indent and dialogs their large radius | Not compared |

In the [native mail scenario](../../apps/api/src/testing-mail-shared.ts), production Chrome at 1440 × 900 displayed the three recipients of one shared submission in Admin › Apps › Mail. One row showed local delivery, another showed a retry with the SMTP peer’s 451, and the third showed the unknown recipient’s 550. This was observed with both SQLite and PostgreSQL.

## Bring mail in

Admin › Apps › Mail lets an administrator test a connected IMAP source and its existing `open-workspace-mail` destination, review both full addresses, and then choose **Start import**. For an old mailbox with a separate login, **Use a sign-in for this import only** asks for the member and server, then opens the private password or OAuth token field. A successful check removes the credential field from the page. The migration keeps its folder counts and failure coordinates after a refresh. Ending a job opens a separate confirmation to erase its private working copy. The source and target mailboxes remain available.

In either Admin or Web Mail's **Import old mail**, **Source mail service** offers Gmail, Microsoft 365 and a custom IMAP server. Choosing Gmail or Microsoft 365 fixes the TLS endpoint and shows the provider's required IMAP scope and authorization guide at sign-in. The person can continue to the provider's consent screen from OWS. On returning they see the checked import and choose when to start. OWS renews that authorization during a long copy. Revocation brings the authorization button back on the same import. [Import credentials and provider endpoints](../../services/mail-import/README.md#import-only-credentials)

The published [Google Admin guide to importing IMAP email](https://knowledge.workspace.google.com/admin/migrate/import-email-from-an-imap-account) describes mapping a source account to a destination, starting the import, and running a later delta. A signed-in Google Admin screen was unavailable for a visual comparison. The figures below are measurements of Open Workspace in production Chrome on 2026-11-28 with real mail import, SQLite and PostgreSQL.

| Viewport | Measured controls and report |
| --- | --- |
| 1280 × 850 CSS px | Start import measured 108.84 × 36 px. The folder report shows source, target, copied, already copied and failed counts in separate columns. |
| 390 × 844 CSS px | End import measured 102.25 × 36 px. Each folder spans the row above a two-column list of labeled counts; the action fits within the viewport. |

The [browser qualification](../../tests/support/mail-import-browser.ts) checks the mailbox pair using the keyboard, starts the copy, reads its results, cancels erasure, then ends the same import. The native test reads back the target mail after erasure.

**Switch incoming mail to this server** opens a six-step [MX cutover checklist](../guides/mail-cutover.md). The disclosure uses the native keyboard interaction, with a 20 px line height and 12 px vertical padding. In the 390 × 844 px production Chrome viewport it measured 324 × 44 px on both SQLite and PostgreSQL; all six steps wrapped within the viewport. The browser test also opens and closes the checklist with Enter at 1280 × 850 px.

### A member imports their own old mail

The gear in Web Mail opens **Mail settings › Import old mail** for the selected personal `open-workspace-mail` mailbox. The dialog names that destination and asks for the old mailbox login when personal imports are enabled. An existing import stays visible when the administrator disables new copies. Escape returns focus to the settings control.

Gmail also starts the transfer of old messages from the destination account's settings. Its documented path passes through the Accounts and import tab. The personal mail import form uses the IMAP host and transport the organization permits. [Gmail Help](https://support.google.com/mail/answer/21289?hl=en)

The [member browser qualification](../../tests/support/personal-mail-import-browser.ts) measured the dialog at 560 CSS px wide in a 1440 × 900 viewport and 356 CSS px wide at 390 × 844. At that phone width the Start import control measured 102.89 × 36 CSS px. Production Chrome opened the settings by keyboard, performed the private login, started and ended the actual worker, and returned focus to the gear on SQLite and PostgreSQL.

## Vacation responder (MAIL-028)

Open a bound personal `open-workspace-mail` inbox and choose **Mail settings → Vacation responder**. An empty start applies immediately. The last day is inclusive in the reader’s workspace time zone. Leaving it empty keeps replies enabled until the reader turns them off. A program-supplied time within a day stays exact during a text edit. A concurrent change in another client requires reloading. A custom active delivery filter takes precedence, and rich-text replies can be switched on or off without replacing their content.

| Control | Gmail General settings, signed-in Chrome, 2026-11-29 | Open Workspace, production Chrome |
| --- | --- | --- |
| On/off | Two radios. The on control measured 13 × 15 CSS px. | Labeled radios open from the mailbox settings menu. Keyboard focus returns to that menu on Save or Escape. |
| Date and text | First and optional last day each 138 × 24 px, 14 px text. The message editor measured 600 × 92 px with 13 px text. | Both date inputs fit side by side at 390 px. The textarea measured 94 px high. Dates use the displayed zone, including its changes of offset. |
| Save and layout | The General settings Save Changes button measured 106 × 24 px. Gmail also offers a contacts-only reply. | A 640 px dialog at 1440 × 900 and a 356 px dialog at 390 × 844. The phone Save changes button measured 137 × 36 px. `open-workspace-mail` supplies the eligibility rules for senders. This version offers plain text and no contacts-only selector. |

The desktop Gmail controls were measured without changing the account. The production Chrome screenshots and the independently received automatic reply used disposable mailboxes. The browser opens the form again after saving and checks that 7 November 2027 in New York runs from 04:00 UTC to 05:00 UTC on the following day. See the [browser scenario](../../tests/support/vacation-page.ts), the [native mail qualification](../../tests/support/mail-vacation-native.ts), and [Google’s vacation settings](https://support.google.com/mail/answer/25922?hl=en).

## Sender signature (MAIL-029)

The owner of a bound personal `open-workspace-mail` mailbox can open **Mail settings → Signature**, enter plain text, or clear it. Web Mail adds the saved text to a new message, reply or forward before the writer begins editing. Reopening an existing draft restores its actual body. A concurrent mailbox settings edit requires reloading; the independent rich signature configured by another mail client is preserved.

Google’s [Gmail signature guide](https://support.google.com/mail/answer/8395?hl=en) puts signature management in Settings and supports rich text, multiple named signatures and defaults for new messages and replies. This version operates on one plain-text `open-workspace-mail` sender identity per bound address. The production Chrome form measured 640 CSS px at 1440 × 900 and 356 px at 390 × 844. The native check opens both the phone settings and the ordinary desktop composer, then reads the sent text in an independently authenticated recipient mailbox. A signed-in Gmail signature editor was unavailable for direct measurement during this check. The [browser test](../../tests/support/signature-page.ts) and [native mail drill](../../tests/support/mail-vacation-native.ts) retain the steps.

## Assistant for the selected mail conversation (COP-03, COP-04)

From an open conversation, **Ask Copilot** offers a summary. A mailbox with permission and provider support for drafts also offers a reply for review. The panel on the right measures 360 CSS px in a 1440 × 900 production Chrome window. In personal and shared mailboxes the status says when the assistant can read the conversation. The reply reopens in the mailbox's normal Drafts composer.

On SQLite and PostgreSQL the [private-model desktop scenario](../../tests/verification/mail/README.md) measured the selected summary at x 1080, y 0, width 360 and height 900 CSS pixels. A read-only shared recipient approved a two-message thread. Private Qwen retained the solar-lantern cargo and the new Friday pickup at Cedar Dock. The initial Monday plan and latest change appeared in one paragraph. The ordinary read had no draft or send effect. For a longer conversation, the assistant reads successive parts in message order. Each part holds up to 16,000 UTF-16 code units for the subject, authors and text. The final answer is a chronological excerpt digest. It includes each part’s opening and closing source passages and the model’s selected evidence, checked against the original wording. An ellipsis marks a passage shortened at a complete character boundary. A model can overlook details between those excerpts. If the remaining model calls cannot cover the entire thread, the panel asks the person to open a shorter conversation. Withdrawing the reader’s access during a summary prevents the next part and the answer.

Gmail places its assistant in the upper-right side panel and also offers drafting inside Compose. The Workspace test followed the entry and selected-thread interaction described by Google. A paid Gmail assistant account was unavailable for a pixel comparison. [Gmail side panel](https://support.google.com/mail/answer/14355636) · [Gmail draft help](https://support.google.com/mail/answer/13955415) · [Production browser scenario and screen captures](../../tests/mail-conversation.spec.ts)

## Retained mailbox on desktop

A retained `open-workspace-mail` mailbox uses the existing Web Mail avatar menu and adds **Retained mailbox · Read only** to its row. On 2026-11-30 at 1440 × 900 in desktop Chrome the row measured 340 × 76 CSS pixels. The **Retain a mailbox** button in Admin › Apps › Mail measured 137.3 × 36 pixels. The [desktop qualification](../../tests/verification/mail/retained.pw.ts) attaches both surfaces using synthetic accounts. Native `open-workspace-mail` folder rights and suspended organization members are specific to the deployment. The Gmail delegated-mailbox switcher reference still awaits the multi-account capture listed above.

## Organization sending addresses on desktop

Admin › Apps › Mail lists the service account beside each designated address. An administrator selects an active service account, enters its existing `open-workspace-mail` mailbox and chooses **Give mailbox**. Each assignment has a **Take away** action. At 1440 × 900 in desktop Chrome, the populated section measured 1040 × 115 CSS pixels. The [desktop qualification](../../tests/support/organization-mail-browser.ts) assigns and removes the address through the same page used for employee mailboxes. This is a workspace-specific control for governed Flows.


## Undo Send

The supplied Gmail reference places the sent confirmation at the lower left, with a text Undo action and a close icon. Web Mail positions the snackbar 24 CSS pixels from the desktop edges, or 16 pixels plus the bottom safe area on a phone. The dark surface is at least 48 pixels high, with a light action and 44-pixel mobile touch targets. The status is announced without moving focus. Tab reaches Undo or Dismiss. Undo returns focus to the editable body. Navigating, clicking another control, typing elsewhere or pressing Escape dismisses the prompt and leaves the original worker deadline in place.

Mail settings › Undo Send opens a compact dialog using the same header, actions and native select styling as the other Mail preferences. The selector starts with “Follow organization” and shows its current seconds. Selecting a number overrides it for this member. The dialog is at most 440 CSS pixels wide, with at least 12 pixels of space on either side on narrow screens. The organization default lives in Admin › Apps › Mail, in its standard setting row. [Gmail's selection of 5, 10, 20 or 30 seconds](https://support.google.com/mail/answer/2819488) provides the reference. Workspace keeps its existing 15-second default as a fifth choice.


## Files and actions in the message list

In the Gmail reference the file chips start at the subject’s left edge on a second line. The date gives way to a horizontal set of round buttons on hover. Web Mail uses the same subject column for the chips. A plain desktop row is 40 CSS px high. A file chip is 30 px high with a 20 px type icon, 8 px between the icon and the name and between adjacent chips. Long names use an ellipsis. Two files are initially visible. A count reveals the rest in place.

Hover or keyboard focus reveals a cover when one is available. Activating an attachment opens a preview and returns focus to the file on close. A workspace file opens its editor in a new tab. Archive, Delete, and the appropriate read or unread action use 20 px Material Symbols at 40 px intervals. Trash offers Move to Inbox. On a phone the sender and date sit above the subject, file chips wrap, and a 44 px overflow button opens a touch menu with 44 px actions. Snooze requires a mailbox scheduling capability.
