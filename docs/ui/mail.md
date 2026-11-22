# Mail, compared with Gmail

The mail module ([modules/mail](../../modules/mail/README.md)) draws Web Mail from these measures (`modules/mail/client/mail.css`): the bar, the side column, the list and its rows, the conversation and the composer take the values below. What the reference did not give, and Web Mail sets of its own, is said under "Not measured".

Read from Gmail on 2026-11-20 in a window 2560×1313 CSS pixels, light theme, default density. Nothing was changed in the account, and none of its content is recorded here. Positions are from the window's left edge; the list, the conversation and the composer keep their sizes at other widths, and what stretches is said.

## The inbox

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

## Not measured

The reading pane beside the list, the settings, search results and a narrow window. Opening an unread conversation would have marked it read, so only a read one was opened.

Web Mail sets these of its own until they are measured: the menu of mailboxes (360px wide, radius 16px, on `#e9eef6`, entries on white with radius 12px, the current one `#d3e3fd`), the advanced search panel under the search box, the search chips (32px, radius 8px, `#d3e3fd` when set), a file card (240px wide with a 135px cover), and the composer when minimized (280×40). Gmail's category tabs and the side panel of other apps are not drawn. A conversation opens in place of the list, as Gmail does by default.
