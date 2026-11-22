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

## Not measured

The side panel Gemini opens inside Docs, Sheets and Slides, which [design/copilot.md](../design/copilot.md) follows: opening a document records a visit in the account, so it waits for the owner. A conversation with answers, sources cited and steps shown.

## What Copilot draws (C1, 2026-11-22)

At 1440×900, light theme. Where a value is Gemini's, it is the measure above; where Gemini's side panel is not measured, the value is chosen and says so.

| Part | Copilot | From |
| --- | --- | --- |
| Header button | 40×40 round icon button before the apps launcher, in every app's header and the editor's; `#444746` on hover `rgb(68 71 70 / 8%)`, pressed `#c2e7ff` with `#004a77` | Google's header buttons; the glyph is Material Symbols' `smart_toy`, not Gemini's spark, which is Google's mark |
| Panel | 360 px wide, the full height on the right, `#ffffff`, a 1 px `#e0e3e7` border on its left; the page narrows by its width | Chosen: Gemini's side panel in the editors is not measured. Google publishes 300 px for add-on sidebars, and Gemini's is visibly wider |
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
