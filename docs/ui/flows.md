# Flows, compared with Google Workspace Studio

The Flows app ([modules/automation](../../modules/automation/README.md), [requirements-flows.md](../requirements-flows.md), [decision 0034](../decisions/0034-flows.md)) follows Google Workspace Studio, formerly Workspace Flows.

## Measured on 2026-11-23

Read in the owner's Business Plus test organization at a viewport of 1440×747 (window 1440×900), light theme, on Discover, Flows, a new flow built in the editor (an email starter, Summarize, Check if) and its Activity. Studio's navigation now says Flows, Skills and Approvals where it used to say My agents.

### The app

| Part | Studio |
| --- | --- |
| Bar | 64px, white: a 44px rail toggle (radius 12px), the product mark and "Studio" in 22px/28px `#1f1f1f`, a 32px "close the rail" button; on the right "Send Feedback" as a 125×40 text button, Help, the launcher and the account at 40px |
| Rail | 256px: a 56×56 "+" button on `#0b57d0`, radius 16px, at (12, 88), which opens a menu of Skill ("Create custom AI instructions") and Flow ("Automate a routine task"); then entries 216×44: Discover, Flows, Skills, Approvals; the current one on `#c2e7ff`, radius 22px, 500 14px/20px `#004a77`. In the editor the rail collapses to its icons |
| Discover | A lilac gradient panel with the title in 500 45px/52px `#303030` ("Gemini" in a gradient), a 24px/32px subtitle, a white prompt box with a 16px/24px text area and a "✦ Create" button 116×48, radius 24px, `#0b57d0`; a carousel of starter cards (the featured one white with a category label, a 24px title, the apps' icons and a "Turn on" button 98×40, radius 20px, `#7438d2`; the others lilac, about 180px wide); category chips in an 800×64 bar; then a section per category, a 500 14px/20px heading over cards 254×200 with 24px padding |
| Flows | The heading, then tabs Flows and Activity 35px high, 500 14px/20px, padding 0 16px, a `#0b57d0` underline; empty, an illustration, "No flows created" in 500 22px/28px, a 16px/24px line and "See templates" as a tonal button 141×40 on `#c2e7ff` |

### The editor

| Part | Studio |
| --- | --- |
| Layout | One surface 1336×659 on `#e9eef6`, radius 16px, padding 8px, at (80, 64): the canvas on the left (730px) and a white panel on the right (576×643, radius 16px) |
| Canvas bar | A back arrow; the flow's name as a white pill with a pencil (500 16px/24px); a white pill of 40px icon buttons in `#444746`: Undo, Redo, Activity, a link to copy, More |
| Steps | Under "Starter" and "Actions" (500 14px/20px), cards 600×64, radius 12px, stacked with a 2px grey line between them. Empty: "Choose a starter" or "Choose a step" on `#f8fafd` with a 500 16px `#0b57d0` label and an add icon. Filled: a 40×40 icon tile on `#f8fafd`, radius 8px, "Step N:" in 500 and the step's name, a ⋮ "Manage step" at the end. Selected: `#c2e7ff` with `#004a77` text. Incomplete: a pink card with a red dot on the icon and a 14px/20px `#b3261e` line ("Missing a required field", "Requires at least one substep"). "+ Add step" is a white pill 124×40, radius 20px, under the last card |
| Check if | A container card (padding 12px, `#c2e7ff` when selected) holding its own substeps and an inner white "Add substep" card 576×64. There is no other path beside it: the substeps run only when the condition holds |
| Test run and Turn on | A white pill 245×52 at the bottom centre: "Test run" outlined 118×40 and "Turn on" filled 116×40 on `#0b57d0`, both radius 20px; disabled, each says in a tooltip what is missing ("the flow needs a starter, an action, and values for all required fields") |
| Step panel | "Step N" in 14px with a "Saved" cloud mark (500 12px/16px `#444746`) and "About variables" (500 14px `#0b57d0`) on the right; a 40px icon tile and the step's name in 500 22px/28px `#1f1f1f`; a 14px/20px description; fields with a 500 14px/20px `#1f1f1f` label over a 526×48 outlined select or input, radius 8px, red when required and empty; hints in 500 11px/16px `#444746`; "Show more ▾"; choices as 32px chips with radius 8px, the chosen one on `#c2e7ff` with a check. Gemini's steps add "Additional instructions for Gemini", a 526px text area already holding a goal and its requirements |
| Variables | A tonal chip "+ <name>" 32px high, radius 12px, on `#c2e7ff` with a 500 14px `#004a77` label. It opens a 320px popover on `#f8fafd`: a 272×32 pill search, "From previous steps" in 12px `#444746`, one 32px row per earlier step with its app icon and a ›, then that step's outputs |
| Check if's panel | "If", a variable select 286×44 and an operator select 200×44 on a light box, then "Enter text or select a variable" with "+ Variables"; AND and OR as 24px outlined chips to add a condition |
| Choose a starter | A 500 22px/28px heading and a line, then tiles 258×72, radius 12px, in two columns, a 16px icon and a 500 14px/20px `#1f1f1f` label: On a schedule, Start manually, When I get an email, When someone joins a space, When I get a chat message, When I'm mentioned, When an emoji reaction is added, When a sheet changes, When an item is added to a folder, When a file is edited, When an item in a folder is edited, Based on a meeting, When meeting outputs are ready, When a form response comes in |
| Add step | The same tiles under headings: AI (Ask Gemini with skills, featured on `#0b57d0` at 16%), AI actions (Create with Gemini, Deep Research, Recap unread emails, Extract, Decide, Summarize), Tools (Check if, Filter, Repeat for each, Wait until), NotebookLM, Gmail (thirteen actions from notifying by email to forwarding), Chat (Post in a space, Send a message, Notify me in Chat, Reply to a chat), Sheets, Drive, Calendar, Docs, Tasks, then outside connectors (Asana, Jira, HubSpot, Salesforce, Slack) locked by the administrator |
| Activity | The panel shows "Activity" with when it was last updated and that data is kept for 40 days, an "All types ▾" filter and Refresh; empty, an illustration, "No activity" and "See templates" |

The app is still compared only on the light theme at 1440px: the window cannot be narrowed to 390px ([README.md](README.md#drive-and-docs-measured-on-2026-11-23)).

## How it is built today

| Part | Built as | From |
| --- | --- | --- |
| The page | The product bar of every app (64 px), a column of 256 px with New flow, Discover, My flows and Activity, the page on a white sheet with 16 px corners on the tonal surface | Drive's measured shell ([drive.md](drive.md)) |
| New flow | A 56 px button with 16 px corners and the control elevation, as Drive's New | Drive's measured New button |
| Discover | A button that starts a blank flow | The shared product shell and controls |
| My flows and Activity | Tables of 14 px text with a divider under each row; state badges of 20 px; switches of 36 × 20 px | Studio's My agents and Activity lists |
| The flowchart | In the desktop editor, a top-level action measures 600 × 64 px, with 12 px corners and a 40 px icon tile. Inside a branch, cards use up to 320 px each. Run history uses its own 320 px chart cards and 32 px icon tiles. The editor keeps its 24 px insertion points, parallel paths and framed loops | Studio's steps as cards, drawn as a flowchart as the owner asked (decision 0034) |
| The step's panel | A 576 px sheet beside the desktop editor with 16 px corners and 48 px fields. On a narrow phone the sheet is below the canvas. The run details sheet uses the separate 380 px desktop layout | Studio's panel to configure the selected step |
| The panel in every app | A 40 px round button by the apps launcher; a sheet 400 px wide from 64 px below the top to 8 px above the bottom, 16 px corners, the menu elevation | Gemini's and Studio's panels beside an app |

The desktop Workspace navigation rail measures 256px at 1440×747. Its New flow button is 56×56 at (12, 88), and the active page link is 216×44 on `#c2e7ff`. My flows shows a 500 22px/28px empty-state heading and an action to start a draft. Studio offers templates there. Workspace keeps Discover, My flows and Activity as separate links. Activity refreshes the available flows and run list while preserving the selected filters. When filters match no runs, Clear filters returns to the full history.

At 390×844 and 320×640 in touch Chromium, the Workspace navigation scrolls horizontally within its row. Selecting Activity, refreshing with a filter and clearing the filter stayed within the viewport. The Google references above cover the light desktop.

The Workspace editor opens its existing typed variable choices in a searchable popover. It groups outputs by starter, earlier step or loop variable. Search can match an output's display name or reference, and choosing it inserts the same document expression used by the editor and verifier.

At 1440×747 in light mode, the Workspace popover measured 320 px wide on `#f8fafd`, with a 272×32 px search field and 32 px output rows. The inserted chip measured 32 px high with a 12 px radius, `#c2e7ff` background and `#004a77` text. In Workspace touch Chromium it stayed 320 px wide at 390×844 and narrowed to 256 px at 320×640. Searching, selecting and loading the saved variable worked at the smaller sizes.

## Differences

- Studio's editor is a vertical list of cards; Flows draws the same cards as a flowchart, with paths side by side and joining (decision 0034).
- Studio's Check if holds substeps that run only when its condition holds; it has no path for the other case. Flows draws Check if with paths side by side, each with its label, so "otherwise" is a path of its own.
- At 1440×747 in light mode, the Workspace editor's step panel measured 576px wide. A selected top-level action measured 600×64 with a 40×40 icon tile on the card and a 528×48 text field in the panel. Studio measured 600×64, 40×40 and 526×48 respectively. Workspace keeps its commands in a separate editor bar, so its panel starts at y=124. An empty flow has a manual starter and a “Choose a step” card carrying the server's missing-action finding.
- At 390×844 on a touch device, the Workspace canvas and panel stacked at 358px wide, the card measured 318×64 and the field measured 326×48. At 320px the title wrapped and the card grew to 80px high. Touch landscape at 844×390 kept both panes side by side. These Workspace measurements leave the corresponding Google phone states open.
- Studio's starters and actions are the ones Google's apps offer; Flows' are every capability the registry offers to flows, so its picker groups them by module rather than by Google app.
- Test runs, versions and the checks before turning on are Flows' own: Studio disables Test run and Turn on with a tooltip and marks the incomplete card, and Flows does the same on its cards, then adds the checks' findings.
