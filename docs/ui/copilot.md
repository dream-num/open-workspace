# Copilot, compared with Gemini in Google Workspace

The copilot module ([modules/copilot](../../modules/copilot/README.md), [design/copilot.md](../design/copilot.md)) has its interface since C1: the panel beside every app and its own page. This page holds what Gemini looks like in Google Workspace, what Copilot takes from it and what differs.

Read from Google Drive on 2026-11-20 in a window 1440×747 CSS pixels, light theme, by opening Gemini from the header and asking nothing. Nothing was changed in the account.

## Ask Gemini in Drive

In Drive, the Gemini button at the top right opens a page of its own (`drive.google.com/drive/ai`), not a side panel.

| Part | Google Drive |
| --- | --- |
| Frame | Drive's top bar stays; its side column folds to an 88px rail of icons. The page is a panel 1296×668 from (88, 63), radius 16px |
| Heading row | A menu button and "Ask Gemini" in 16px/24px/500 at the top left; "Save as a project" as a tonal button (14px/20px/500 `#004a77`) at the top right |
| Sources | A column 320px wide on the left, `#f8fafd`, border 1px `#dde3ea`, radius 16px. Two tabs, "Your sources" and "History", 14px/20px/500, the current one `#0b57d0` with a bar below. Empty: an illustration, "Add sources for deeper insights" in 16px/24px/500 and a filled "Add" button. At the bottom, an offer to let Gemini find sources in 14px/20px/500 `#444746` and "Suggested" |
| Conversation | A greeting in 24px/32px/500 in the middle; suggestions as chips in 16px/20px/500 `#444746` ("Plan trip", "Track finances", "Organize tasks"); the input, 646px wide, 16px/24px, at the bottom; under it a notice in 11px/16px/500 `#747775` that Gemini can make mistakes, with "Learn more" |

## Gemini in Docs, measured on 2026-11-23

Read in the owner's Business Plus test organization ([references.md](references.md), rule 7) at 1868×1041 CSS pixels, light theme, in a new document holding one test paragraph; Gemini was asked two questions.

| Part | Gemini in Google Docs |
| --- | --- |
| In the page | A new, empty document shows "Write with Gemini" at the bottom centre of the page area: suggestion chips (165×32 on `#f0f4f9`, radius 9999px, padding 9px 16px, 14px/20px `#444746`, an icon each: Match doc format, Templates, Meeting notes, Email draft, More) over a composer 672×60, white, radius 32px, a shadow: "+" and a settings icon (32px, `#444746`) at the start, a prompt that cycles ("Write an email about…", "Create an outline for…"), ⋮ and a 32px round send button. The menu bar has a "Gemini" menu between Tools and Extensions |
| Side panel | The spark at the top right ("Ask Gemini") opens a panel 412px wide, white, radius 16px, 1px `#e1e3e1`, from under the toolbar to the bottom, 8px from the side rail; the document narrows. Its head: ≡ for past conversations, "Gemini" 500 16px/24px `#1f1f1f`, and two 32px round icon buttons at the end (a new conversation, close) |
| Empty | At the bottom: "Spark fresh ideas" 500 24px/32px in a blue-to-violet gradient; suggestions as rows 378×40, radius 8px, 14px/20px `#1f1f1f` with an arrow icon ("What can Gemini do in Google Docs", "Create an outline for a pitch", "Brainstorm a list of ideas") |
| Composer | A card 378×94, white, radius 16px, 1px `#dde3ea`, padding 8px 12px 12px: "Ask Gemini" 16px/24px, then a row with + (files) and a settings icon at the start and the send button at the end (32px round; disabled at 12% `#1f1f1f`). Under it "Gemini in Workspace can make mistakes. Learn more" 500 11px/16px `#747775`, centred |
| A turn | The head's title becomes the first question, cut with "…". The person's words in a bubble at the right, 244px wide, `#f0f4f9`, radius 16px with the top right corner 4px, padding 12px 16px, 14px/24px. While Gemini works, a spark with "Collecting info…" 700 12px/16px `#444746`, and the send button becomes stop |
| Steps shown | Each answer starts with "Model thoughts ▾" (the spark, 700 12px/16px `#444746`, a 24px chevron). Opened, it lists the steps: a heading 700 12px/16px `#1f1f1f` ("Analyzing document and planning steps") and a paragraph 12px/16px `#444746` each |
| The answer | 14px/24px `#1f1f1f`, bullets with bold lead-ins, often a closing question; under it thumbs up, thumbs down and ⋮ (24px, `#444746`). A source is cited as a file chip in the text: `#e9eef6`, radius 8px, padding 0 8px, the file's icon and name in 14px/16.8px |

Desktop Workspace Docs uses the measured 412px card, 16px corners, 1px border and 8px side inset. The header buttons and send/stop button are 32px. Suggestions sit above the 378×94px composer, and the person's message uses 12px by 16px padding and a 4px top-right corner. The panel starts below Workspace’s 60px editor header. Workspace keeps the active-document context, history, agent profile and its visible capability calls.

This layout applies to the Docs, Sheets and Slides desktop editors at widths of at least 1024px. Smaller windows, other apps and standalone Copilot use their existing layouts.

## Gemini in Sheets and Slides, its conversations and its settings, measured on 2026-11-24

Read at a viewport of 1440×803, light theme, in a new spreadsheet, a new presentation and a document; nothing was asked. The account was the personal Google account signed in to the owner's Chrome that day, which has Gemini, and not the Business Plus test organization, whose session was not open there. Slides' panel agrees with the one measured in Docs in the test organization the day before. Since replicating follows the Plus edition, these measures are to be read once more in the test organization before C1 is closed.

| Part | Gemini |
| --- | --- |
| Slides | The same panel as in Docs: 412px wide, white, radius 16px, 1px `#e1e3e1`; a head of 32px round buttons (≡, View, Close) and "Gemini"; "Redesign your presentation" over suggestion rows 378×40; the composer 378×94 with Add files, Tools, Match presentation and Submit, each 32×32 |
| Sheets | The same parts in a wider panel: 576px at this window, radius 16px, 1px `#e1e3e1`; a "Beta" mark after "Gemini" in 500 12px/16px `#0b57d0`; "Generate a custom spreadsheet"; suggestion rows 534×40, radius 8px, their text 500 12px/16px `#444746`; the composer 534×94 with Add files (32×32), a chip for the sheet in context and a "Build" chip (60×32 on `#f0f4f9`, radius 16px), and Submit |
| Conversations (≡) | The head becomes Back, New conversation and Close, 32px each. Three groups, "Recents", "More suggestions" and "Gems", headed in 500 12px/16px `#1f1f1f` with a "View all" chip at the right (67×24, radius 12px, padding 0 12px); under them rows 40px high across the panel with padding 0 16px and 14px/20px text; then Settings, Send feedback and Report as rows of the same kind |
| Settings | Back, "Settings" in 500 16px/24px, and two rows of 40px: History, and Personalization with a "New" mark |

Against these the workspace differs in three places, each on purpose. Its panel is 412px wide in all three editors, where Gemini's is wider in Sheets, so that a conversation does not reflow when a person moves between files. Its list of conversations has no suggestions and no Gems: a person's standing instructions are their agent.md, opened from the panel's head, where Gemini keeps Gems and Personalization under Settings. It has no Settings view of its own: what Gemini puts there, history and personalization, are the panel's Conversations and agent.md.

Narrow windows follow the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)); Google's editors have no page for a phone browser.

## Shared Copilot layout (C1, measured on 2026-11-22)

At 1440×900, light theme. Where a value is Gemini's, it is the measure above; where Gemini's side panel is not measured, the value is chosen and says so.

| Part | Copilot | From |
| --- | --- | --- |
| Header button | 40×40 round icon button before the apps launcher, in every app's header and the editor's; `#444746` on hover `rgb(68 71 70 / 8%)`, pressed `#c2e7ff` with `#004a77` | Google's header buttons; the glyph is Material Symbols' `smart_toy`, not Gemini's spark, which is Google's mark |
| Panel | 360 px wide, the full height on the right, `#ffffff`, a 1 px `#e0e3e7` border on its left; the page narrows by its width | Chosen for the shared layout before the desktop Docs comparison. Google publishes 300 px for add-on sidebars, and Gemini's is visibly wider |
| Panel header | 64 px high, the title 16px/24px/500 Google Sans, icon buttons 40 px | Gemini's page's heading row (16px/24px/500) |
| What Copilot sees | A chip 12px/16px, 1 px border, radius 8 px, dashed where the app gives no context | Chosen |
| Greeting | 24px/32px/500 Google Sans in `#0b57d0`, then "How can I help?" 16px/24px/500 `#444746` | Gemini's greeting (24px/32px/500) |
| Suggestions | Chips 14px/20px/500 Google Sans `#444746`, 1 px border, radius 8 px, stacked | Gemini's chips are 16px/20px/500 on its full page; 14px at the panel's width |
| A turn | The person's words in a bubble `#e9eef6`, radius 18 px with the top right corner 4 px; the answer as Markdown 14px/20px; each call a row `#f8fafd` with its title, its capability and how it ended | Chosen |
| A question | A card with a 1 px border, radius 12 px, "Don't allow" and "Allow" | Chosen |
| Composer | Pill `#f0f4f9`, radius 28 px, text 16px/24px; the send button turns into stop while Copilot works | Gemini's input (16px/24px) |
| Notice | 11px/16px/500 `#747775`, centred | Gemini's notice (11px/16px/500 `#747775`) |
| Page `#/copilot` | The product bar, then a column 320 px `#f8fafd` with a 1 px `#dde3ea` border, radius 16 px, with "New conversation", the tabs Conversations and Your agent.md (14px/20px/500, the current one `#0b57d0` with a bar below), and the conversation in a panel with radius 16 px whose input is 646 px wide | Drive's "Ask Gemini" page, measured above |

What differs on purpose: Copilot shows every call it makes with how it ended, and asks before one that leaves the workspace or cannot be undone, where Gemini shows less; the person's agent.md is in the panel, where Gemini has Gems elsewhere.
