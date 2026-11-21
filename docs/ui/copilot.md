# Copilot, compared with Gemini in Google Workspace

The copilot module ([modules/copilot](../../modules/copilot/README.md), [design/copilot.md](../design/copilot.md)) has no interface yet. This page holds what Gemini looks like in Google Workspace for whoever builds it.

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
