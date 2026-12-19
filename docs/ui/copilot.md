# Copilot, compared with Gemini in Google Workspace

The copilot module ([modules/copilot](../../modules/copilot/README.md), [design/copilot.md](../design/copilot.md)) has its interface since C1: the panel beside every app and its own page. This page holds what Gemini looks like in Google Workspace, what Copilot takes from it and what differs.

Read from Google Drive on 2026-11-20 in a window 1440×747 CSS pixels, light theme, by opening Gemini from the header and asking nothing. Nothing was changed in the account.

## Private meeting previews

In the agent's meeting preparation settings, the employee can choose a short Chat preview. Each point links to its source. A single action creates the editable Smart Doc for this meeting. Reopening the card reads current permissions and the current calendar occurrence.

## Answers and private work cards

### Generated Office files (COP-09)

The preview follows [Chat's Drive cards](chat.md#a-space-and-its-threads-measured-on-2026-11-23). The private answer places the name and file type above the preview, with a separate row for downloading the file or starting a Mail or Chat draft. The title and cover share one link. The preview uses the width of the card and crops long pages at the bottom. Whiteboards, slides and PowerPoint exports fit in full. While a cover is unavailable, the editor draws a miniature from the saved preview if the reader can see it.

Chrome with the Google pack measured a 424px card in the 1440px conversation and a 350px card at 390px. Both have 16px corners and a 12px inset around the preview. A second line of title adds 20px. The three icon buttons fit on one line with a 4px gap. They measure 40px on desktop and 44px on narrow or touch screens. Each 20px symbol has a localized tooltip on hover and keyboard focus. The forward arrow matches Chat. The [private conversation scenario](../../tests/agent-secretary.spec.ts) checks a portable snapshot and follows the file into both composers without sending it. The [panel scenario](../../tests/copilot.spec.ts) compares the downloaded Excel copy with the bytes in Drive.

### Private mail follow-up

For COP-08, COP-11 and WSA-025, the renderer uses the 14px/24px answer text and 16px corners measured in Gemini in Docs below. [Google Chat interactive cards](https://developers.google.com/workspace/chat/design-interactive-card-dialog) inform the grouping of source, input and actions. Workspace adds a review step for outgoing mail. The following sizes were measured in Workspace Chrome with the Google pack on 2026-12-18. Google has no matching private approval workflow in the reference measurements.

| Private mail follow-up | Desktop, 1440px wide | Phone layout, 390px wide |
| --- | --- | --- |
| Conversation width | 680px | 358px |
| Card padding | 16px | 12px |
| Reply field, including border | 646px | 332px |
| Minimum reply height | 96px | 96px |
| Primary action height | 40px | 40px |

The original message is quoted above the recipient and draft. Editing clears an obsolete error or review link. On a narrow screen the actions wrap. Wide tables scroll inside the answer and code wraps without changing what is copied. [Browser coverage](../../tests/agent-secretary.spec.ts) checks the review and the interactive controls.

Wide conversation turns include 16px of space on both sides of the reading column and 12px above and below. The 712px outer width leaves a 680px column aligned with the composer. At 390px the column is 358px. Code has 16px horizontal padding, a 13px monospace face, a 22px line height and a separate language and copy bar. Token colors come from the active interface pack.

In the editor panel, the document, slide and Chat reply previews share the 16px card inset and corner radius, 12px vertical spacing, 20px title icon and 8px action gaps. Actions can wrap below the preview. Text for an editor keeps its paragraph breaks. Mail and PDF excerpts stay with the source that supplied them. The setup confirmation uses the same code treatment for parameters and separates them from the decision buttons. See [editor previews](../../tests/doc-inline-summary.spec.ts), [mail](../../tests/mail-conversation.spec.ts) and [setup approvals](../../tests/setup-conversation.spec.ts).

### Illustrated secretary answers

[Google Chat cards](https://developers.google.com/workspace/chat/design-interactive-card-dialog) guide the grouping of related content and the placement of actions below it. The secretary reuses the conversation measurements above. In Chrome the 1440px and 390px layouts leave 680px and 358px for a visualization. Its 16px padding and 1px border leave 646px and 324px for content. Header controls wrap. The space between related groups is 14px. The same visual can appear between paragraphs or beside a draft without adding a second message bubble.

Charts offer a data table below the plot. Line charts display all series on the same axis. The selected line is solid and the others are dashed. The readout wraps on narrow screens and includes each series at the selected point. Tables with up to five columns use 7px horizontal cell padding below 450px. Completed answers with more than two time references group the readings under a disclosure. A malformed preview keeps the source in a disclosure. Graphs fit the reading column, with an original-size view for large diagrams. The graph viewport is at most 520px or 60vh, whichever is smaller. Custom pages have their own scrolling viewport up to 440px or 58vh in a message. Expansion uses a dialog up to 1220px or 96vw. Flexible grid tracks with a fixed minimum shrink to their padded container. At 360px or less the preview uses 10px body padding. The edit and save actions remain outside the page. [Browser coverage](../../tests/agent-secretary.spec.ts) checks these controls in a private Chat.

Failed steps keep their status visible. The step disclosure places technical diagnostics below the capability name with 8px vertical and 12px horizontal padding. Long reports wrap and scroll within 14em or 35vh, whichever is smaller. Refusals, conflicts and recovery instructions for flows stay visible.

## Ask Gemini in Drive

In Drive, the Gemini button at the top right opens a page of its own (`drive.google.com/drive/ai`), not a side panel.

| Part | Google Drive |
| --- | --- |
| Frame | Drive's top bar stays; its side column folds to an 88px rail of icons. The page is a panel 1296×668 from (88, 63), radius 16px |
| Heading row | A menu button and "Ask Gemini" in 16px/24px/500 at the top left; "Save as a project" as a tonal button (14px/20px/500 `#004a77`) at the top right |
| Sources | A column 320px wide on the left, `#f8fafd`, border 1px `#dde3ea`, radius 16px. Two tabs, "Your sources" and "History", 14px/20px/500, the current one `#0b57d0` with a bar below. Empty: an illustration, "Add sources for deeper insights" in 16px/24px/500 and a filled "Add" button. At the bottom, an offer to let Gemini find sources in 14px/20px/500 `#444746` and "Suggested" |
| Conversation | A greeting in 24px/32px/500 in the middle; suggestions as chips in 16px/20px/500 `#444746` ("Plan trip", "Track finances", "Organize tasks"); the input, 646px wide, 16px/24px, at the bottom; under it a notice in 11px/16px/500 `#747775` that Gemini can make mistakes, with "Learn more" |

### Summarizing a document selected in Drive

In Workspace, select one Doc or Smart Doc in Drive, open the assistant, and choose **Summarize the selected document**. The panel names the selected file before reading it. The answer uses that document’s contents with the reader’s current access. Removing the selection also removes the shortcut. The existing panel leaves the file list visible while the reader reviews the answer.

On 2026-11-29, desktop Chrome at 1440×747 CSS pixels showed the Workspace panel at (1080, 0), 360×747. With the test document “Warehouse opening” selected, its source label at (1097, 64) measured 257.69×30. The summary suggestion at (1097, 450) measured 259.58×38. The [desktop scenario](../../tests/drive-selected-document.spec.ts) measures these controls while the selected file is visible in the list.

The Google Drive measurements above cover opening Ask Gemini from the header. Google also documents selecting files as sources for questions and summaries. The single-file shortcut summarizes the selected native text document. [Google Drive source and summary workflow](https://support.google.com/drive/answer/14217860?hl=en)

### Asking about several documents selected in Drive

Select two or more Docs or Smart Docs in the file list. In the panel, open the source count to review each filename, then enter a question or choose **Compare the selected documents**. Changing the selection changes the source list for the next question. Including a folder or selecting more than 20 files shows the supported range. The reader can adjust the selection before sending.

Desktop Chrome at 1440 × 747 CSS pixels on SQLite and PostgreSQL kept the file list visible alongside the 360 px panel. With two example documents, the source disclosure label at (1110, 71) measured 256.66 × 16 px. With the list expanded, the comparison suggestion at (1097, 488) measured 254.83 × 38 px. The desktop scenario attaches both the one-file and multiple-file screenshots. Google Drive also supports questions across a group of selected sources. [Google Drive Help](https://support.google.com/drive/answer/16963068?hl=en&co=GENIE.Platform%3DDesktop)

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

Desktop Workspace Docs uses the measured 412px card, 16px corners, 1px border and 8px side and bottom inset. The header buttons and send/stop button are 32px. Suggestions sit above the 378×94px composer, and the person's message uses 12px by 16px padding and a 4px top-right corner. The 60px editor header spans the full viewport above the panel (matching Google Docs, Sheets and Slides), while the toolbar and document canvas narrow beside it; when the header is collapsed (`menus-hidden`), the card rises to 8px from the top. Workspace keeps the active-document context, history, agent profile and its visible capability calls.

This card layout applies to all desktop editors (Docs, Smart Docs, Sheets, Slides, Smart Tables, Whiteboard, and PDF) at widths of at least 1024px.

In the Google pack, pages with a product bar also keep the bar full width when the assistant docks. At 1440×900 in Chrome, Chat, Drive, Mail, Calendar and the file home pages kept their 64px bar above the 360px panel. Only the content below the bar gives up space as the panel widens. At 950×844 the Mail and Calendar bars wrapped to 108px and the panel followed their lower edge. Below 600px and in expanded mode the assistant fills the window. Standalone Copilot keeps its own layout.

While the assistant panel loads, the star in the product bar rotates. A [progress bar](README.md#navigation-feedback) appears along the top of the panel if loading takes longer than 180 ms. With reduced motion both stay still. Repeated clicks leave the panel open. Escape cancels opening it.

## Gemini in Sheets and Slides, its conversations and its settings, measured on 2026-11-24

Read twice that day, in the light theme, in a new spreadsheet, a new presentation and a document; nothing was asked. First at a viewport of 1440×803 in the personal Google account signed in to the owner's Chrome, which has Gemini; then at 1440×900 in the Business Plus test organization, which replicating follows. The two agree in everything but Sheets' panel, and the table says where.

| Part | Gemini |
| --- | --- |
| Slides | The same panel as in Docs: 412px wide, white, radius 16px, 1px `#e1e3e1`; a head of 32px round buttons (≡, View, Close) and "Gemini"; "Redesign your presentation" over suggestion rows 378×40; the composer 378×94 with Add files, Tools, Match presentation and Submit, each 32×32 |
| Sheets | In the Plus test organization the same panel as in Docs and Slides: 412px wide, radius 16px, 1px `#e1e3e1`; "Generate a custom spreadsheet" over suggestion rows 378×40; the composer 378×94. In the personal account it was a wider panel marked "Beta": 576px at that window, suggestion rows 534×40 with text in 500 12px/16px `#444746`, the composer 534×94 with Add files (32×32), a chip for the sheet in context and a "Build" chip (60×32 on `#f0f4f9`, radius 16px), and Submit |
| Conversations (≡) | The head becomes Back, New conversation and Close, 32px each. Three groups, "Recents", "More suggestions" and "Gems", headed in 500 12px/16px `#1f1f1f` with a "View all" chip at the right (67×24, radius 12px, padding 0 12px); under them rows 40px high across the panel with padding 0 16px and 14px/20px text; then Settings, Send feedback and Report as rows of the same kind |
| Settings | Back, "Settings" in 500 16px/24px, and two rows of 40px: History, and Personalization with a "New" mark |

The workspace's panel is 412px wide in all three editors, as Gemini's is in the Plus edition. Against these it differs in two places, each on purpose. Its list of conversations has no suggestions and no Gems: a person's standing instructions are their agent.md, opened from the panel's head, where Gemini keeps Gems and Personalization under Settings. It has no Settings view of its own: what Gemini puts there, history and personalization, are the panel's Conversations and agent.md.

Narrow windows follow the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)); Google's editors have no page for a phone browser.

OWS uses the existing Slides suggestion list for **Summarize this slide**. The action reads the selected slide and its speaker notes. The presentation-wide option stays available alongside it. Google documents presentation summaries and suggested prompts in its desktop side panel. [Google Slides help](https://support.google.com/docs/answer/14355071?co=GENIE.Platform%3DDesktop)

In the collaborative Slides editor, **Suggest a clearer slide title** opens a plain-text proposal for the active slide’s saved title. **Replace slide title** applies it while the slide and revision match. A later edit requires a fresh suggestion. In desktop Chrome at 1440×747 the panel measured 412×687px and the replacement button measured 378×40px. The shortcut is available for an editable title placeholder containing plain text. With the private Qwen 2.5 0.5B model, the original “This is the plan for the reopening of the East Bridge on Friday” became “East Bridge Reopens on Friday” in one run.

With one native Slides text box selected, **Rewrite this text box for clarity** opens a plain-text preview of its proposed paragraphs. **Replace selected text** commits the words with the original styles. In Chrome at 1440×747, the panel measured 412×687px and the replacement button 378×40px. Google also starts from the selected text box and asks the writer to replace the content after review. [Google Slides desktop reference](https://support.google.com/docs/answer/16488002)

### A presentation from instructions

Gemini in Slides makes a presentation in three steps in its side panel ([Google Slides help](https://support.google.com/docs/answer/17111393)): the person describes it and may add sources from Drive, Gemini shows a plan with a content outline for each slide, whose titles and descriptions the person edits, adds to with **Add step**, deletes from, or has made again with **Update plan**, and **Approve** builds the deck. The workspace follows the steps and the names of the controls.

In an editable presentation open on the collaboration service, the panel's first suggestion is **Create a presentation**. It replaces the conversation with a form in the same 412px panel: a field for the description, the Drive source picker the Docs panel uses, and **Next**. The plan comes back as the presentation's title and a numbered list of slides, each a title field and its points, a line each, with **Move up**, **Move down** and **Delete** for the slide, **Add step** under the list, and **Update plan**, **Approve** and **Cancel** at the bottom. **Approve** is the filled button. Nothing is written before it: the slides are then added to the open presentation at its saved revision, each with speaker notes, and the panel says how many were added and that an earlier version restores the presentation. Where an administrator has not turned Generated presentations on, the suggestion is shown disabled with that reason under it.

It differs from Gemini in four places, each on purpose or for want of what the SDK and the measured panel give. Gemini may ask clarifying questions before the plan; the workspace goes to the plan at once, and the person's changes go into the description of **Update plan**. Gemini's plan lists an overview and its sources; the workspace shows the title, the slides and the notices of what was read in part. Gemini adds and deletes a step on hover; the workspace shows the controls on every step, since a hover control is not reachable by keyboard or on a touch screen. Gemini builds a deck with a design and images; the workspace adds slides on the presentation's own layouts, text only, until illustrations (BP19, step F). The controls use the panel's existing row style, 40px high in the desktop editors; the form's own sizes are not measured against Gemini's plan view, which was not open to the measuring account when this was written, and are recorded by the scenario `presentation-plan.spec.ts` as attachments (`desktop-controls`).

### One slide, and wording as bullets or below

Gemini in Slides drafts one slide from a prompt and shows a preview, which **Replace** puts in place of the selected slide and **Insert** adds as a new one ([Google Slides help](https://support.google.com/docs/answer/16961475)). In the panel, **Draft a slide** beside **Create a presentation** opens a form in the same 412px panel: what the slide should say, **Change the selected slide** where one is selected, the Drive source picker, and **Create**. The preview is a card with the title, the bullets and the speaker notes; **Replace** (the filled button where a slide is selected) and **Insert** follow, then **Try again** and **Cancel**. Gemini puts Insert under the arrow beside Replace; the workspace shows both, since a split button has no measured counterpart in the panel yet.

With one text box selected, the suggestions add **Turn this text box into bullet points** beside **Rewrite this text box for clarity**. Under a reworded text box, **Insert below** keeps the original and adds the new wording as a text box under it, beside **Replace selected text**. The help page on revising slide wording (support.google.com/docs/answer/16488002) was not readable when this was written; the two results follow the matrix row's remaining work. The scenario `slide-draft.spec.ts` attaches `slide-draft-preview` and `bullets-review`.

### A document from instructions and style

Gemini in Docs drafts a document from instructions and source files ([Google Docs help](https://support.google.com/docs/answer/15541387)) and can match the structure and tone of a sample document ([Match a document's style](https://support.google.com/docs/answer/15541879)). In an editable collaborative Doc or Smart Doc, the panel offers **Create a document** (`modules/copilot/client/DocDraft.tsx`) in the same 412px desktop panel: a description field, an optional tone or style field, **Match a document's style** to choose one readable Drive doc or smart doc as a sample, the existing **Sources** picker, and **Create**. The preview card renders the proposed headings and paragraphs before anything changes, with **Insert** (filled button), **Replace**, **Try again** and **Cancel**. Nothing is written until the author clicks **Insert** or **Replace**, which commits one collaborative change at the saved revision so Version History can restore the prior version. When the AI feature is turned off or unconfigured, or when the document is protected, read-only, unsaved or standalone, **Create a document** is shown disabled with the reason under it. The scenario `doc-draft.spec.ts` attaches `doc-draft-preview` and `doc-draft-sample`.

### Spoken documents and per-slide narration

In a collaborative Doc or Smart Doc, **Listen to this document** (`modules/copilot/client/SpokenDoc.tsx`) sits beside **Create a document** in the same 412px desktop panel ([Google Docs audio](https://support.google.com/docs/answer/16386234)). Clicking **Create audio** queues `office.doc.speak` on the worker, which reads the document section by section through the organization's `office.speech` model and saves a playable audio file beside the document in Drive. The panel shows a link to the Drive audio file, its revision and section count, an inline `<audio controls>` player and the list of sections read. When the document advances to a newer revision after an edit, the card flags the audio as **Out of date** and offers **Update audio**. In Slides, **Narrate slides** (`modules/copilot/client/SlideNarration.tsx`) calls `office.slide.narrate` and lists every slide's narration script (badged **Speaker notes** or **Written from slide**) with an inline `<audio controls>` player per slide. Both controls are shown disabled with the reason when **Spoken documents and slide narration** (`office.spoken`) is off or unconfigured, or when the file is protected, unsaved or standalone. The scenario `spoken-docs.spec.ts` attaches `spoken-doc-ready`, `spoken-doc-out-of-date` and `slide-narration-panel`.

### Illustrations in Slides and images in Docs

Gemini in Slides creates an illustration ([Google Slides help](https://support.google.com/docs/answer/13951829)) and Gemini in Docs creates an image ([Google Docs help](https://support.google.com/docs/answer/15559738)). In an editable collaborative presentation or document, the same 412px desktop panel offers **Create an illustration** in Slides and **Create an image** in Docs and Smart Docs (`modules/copilot/client/IllustrationDraft.tsx`): a description field, an optional style field, an aspect ratio selector (defaulting to Landscape 16:9 in Slides and Square 1:1 in Docs), an optional context checkbox for the selected slide or open document, and **Create**. The preview card displays the generated image and its sanitized alt text before anything changes, followed by **Insert** (filled button), **Try again** and **Cancel**. Clicking **Insert** commits one collaborative change at the saved revision backed by embedded file storage, restorable from Version History. When the `office.illustrations` AI feature is turned off or has no `image` model configured, or when the file is protected, read-only, unsaved or standalone, the button is shown disabled with the reason under it. The scenario `bp19-illustrations.spec.ts` attaches `slide-illustration-preview` and `doc-image-preview`.

### AI in Sheets, Docs proofreading and condensing, and image cutout (BP28)

In an editable collaborative spreadsheet, the same 412px panel offers four structured actions (`modules/copilot/client/SheetAiForms.tsx`): **Generate a table**, **Revise selection**, **`=AI()` cell formula**, and **Create a spreadsheet canvas**. Each shows an editable preview or summary inside the panel before applying to the workbook at its saved revision, and each shows a disabled reason when the `office.sheetAi` AI feature is turned off or unconfigured, or when the sheet is protected, read-only, unsaved or standalone. In Docs and Smart Docs, **Proofread document** (`modules/copilot/client/DocProofread.tsx`) lists checkable grammar, spelling, punctuation and clarity suggestions with inline diff previews before applying selected edits, and **Condense document** (`modules/copilot/client/DocCondense.tsx`) previews word counts before inserting or replacing. In Docs and Slides, **Isolate image subject** (`modules/copilot/client/ImageIsolate.tsx`) accepts a PNG, JPEG or WebP upload, previews the transparent PNG cutout on a checkerboard surface, and inserts it at the saved revision when `office.imageIsolation` is enabled. Covered end-to-end by `tests/sheets-docs-ai.spec.ts`.

## Shared Copilot layout (C1, measured on 2026-11-22)

At 1440×900, light theme. Where a value is Gemini's, it is the measure above; where Gemini's side panel is not measured, the value is chosen and says so.

| Part | Copilot | From |
| --- | --- | --- |
| Header button | A static 20 px four-point OWS star in a 40×40 target aligned with the launcher. A 40 px blue/aqua halo expands around the stationary star over 220 ms on hover or keyboard focus and fades over 120 ms on exit. Reduced motion shows the final state immediately. The accessible name follows the employee's agent. | Google's header buttons and decision 0061 |
| Secretary and AI actions | The same static star at the size of the action icon (12–24 px). In Admin, “Ask the secretary” uses a 16 px star with an 8 px gap in a 36 px button. Agent portraits identify people’s agents in conversations. | OWS extension using the header artwork and existing button sizes |
| Panel | 360 px wide, the full height on the right, `#ffffff`, a 1 px `#e0e3e7` border on its left; the page narrows by its width | Chosen for the shared layout before the desktop Docs comparison. Google publishes 300 px for add-on sidebars, and Gemini's is visibly wider |
| Panel header | 64 px high, the title 16px/24px/500 Google Sans, icon buttons 40 px | Gemini's page's heading row (16px/24px/500) |
| What Copilot sees | Read-only context appears in the notice below the composer. Pin, refresh and expandable document controls stay above it. | Chosen |
| Greeting | 24px/32px/500 Google Sans in `#0b57d0`, then "How can I help?" 16px/24px/500 `#444746` | Gemini's greeting (24px/32px/500) |
| Suggestions | Chips 14px/20px/500 Google Sans `#444746`, 1 px border, radius 8 px, stacked | Gemini's chips are 16px/20px/500 on its full page; 14px at the panel's width |
| A turn | The person's words in a bubble `#e9eef6`, radius 18 px with the top right corner 4 px; the answer as Markdown 14px/20px; each call a row `#f8fafd` with its title, its capability and how it ended | Chosen |
| A question | A card with a 1 px border, radius 12 px, "Don't allow" and "Allow" | Chosen |
| Composer | Pill `#f0f4f9`, radius 28 px, text 16px/24px; the send button turns into stop while Copilot works | Gemini's input (16px/24px) |
| Notice | One centred footer in muted 12px/16px regular text, 8px below the composer. When sources are selected, the notice combines search scope, access limits and the reminder to verify important details. | Shared by the panel, full page and private Chat |
| Page `#/copilot` | Chrome at 1440×900 measured a 288 px navigation column and a 1112 px conversation panel with 16 px corners, 14 px below the product bar. The 680 px composer sits below the greeting until the conversation starts. At 390×844 the column opens as a dialog and the composer measures 358 px. | Workspace measurements, 2026-12-18. The Drive reference above informs the layout. |

## Voice

Voice input in Copilot's composer (V2). There is no screen of Google's to measure it against: in the Plus edition Gemini's side panel in the editors has no microphone, and neither has Ask Gemini in Chat ([voice-input.md](voice-input.md), read on 2026-11-24); the Gemini web app's prompt box, which has one, was not read. The microphone, its settings and its listening states are the workspace's shared voice input, whose look is recorded in [voice-input.md](voice-input.md) and whose listening states follow the design standard by [decision 0063](../decisions/0063-voice-listening-states-follow-the-design-standard.md). This table says only where it stands in Copilot. Values are the interface pack's tokens and the measures above; none is a new measure of Google's.

| Part | Copilot | From |
| --- | --- | --- |
| Microphone, shared layout | In the pill's row after the field: the microphone 40×40, its settings 32×32, then Send 40×40. A prompt wider than the row takes the row, and the three move under it, at the end | The shared voice input's button ([voice-input.md](voice-input.md)); the pill is C1's |
| Microphone, the editors' card | 32×32 at the start of the row under the field, then its settings 32×32; Send stays at the end. The card stays 378×94 | Gemini's card has "+" and a tools icon, 32px each, at the start of that row and Send at its end (measured above); the microphone takes the place of tools Copilot does not have |
| When it cannot listen | The microphone stays, in the muted color, with the reason as its tooltip. The reason is not written under the field: it stays a status for screen readers | VOI-010; a line under the field would change the measured card for every deployment without a speech model |
| Listening | The field keeps its row. Under it the words as they come, 14px/20px in the variant color; then one row: the microphone pressed (primary on the primary container), the level, the time 14px/20px, and at the end Cancel, Stop and Send, Send filled in the primary color; then the state in 12px. The composer's own Send, and the stop button of a working run, are not shown meanwhile | [Decision 0063](../decisions/0063-voice-listening-states-follow-the-design-standard.md); the voice input's Send is the one Send while it listens |
| After Stop | What was said is in the field at the cursor, the cursor after it, and "Transcript ready to review" under the row until the text is sent or the microphone used again | VAT-02 |
| Settings | The voice input's menu opens above the composer, 8px from it, at most 280px wide, with the menu's elevation: from the end of the pill, from the start of the card | The composer is at the bottom of the panel, so a menu below it would leave the window |
| A spoken prompt | Material Symbols' `mic`, 16px, in the variant color, 6px before the words in the person's bubble; its name is "Spoken" | VOI-020. Gemini marks nothing, having no microphone here |

| A tidied transcript (V5) | The tidied words stand in the field. Above the composer, a row on the surface container, radius 12px, padding 8px 8px 8px 12px, 12px/16px in the variant color: "Tidied before sending. You said:" and the words as said, quoted, in the text color; at its end the text button "Use what I said", 32px high, 14px/20px medium in the primary color. While the model works the same row says "Tidying what you said…". The composer keeps its measured size | VOI-013 and this package's brief: a proposal the person sees and can undo before sending. Gemini does not tidy what is said; the row follows the workspace's own notes above the composer |
| An answer read aloud (V5) | Under the answer, where Gemini has the answer's actions (thumbs and ⋮, 24px, `#444746`, measured above): Material Symbols' `volume_up`, 20px in the variant color, in a round 32×32 button named "Read aloud". While it reads: `stop`, the primary color on the primary container, named "Stop reading" and pressed, and beside it in 12px/16px what reads: "Reading aloud", or "Reading aloud with this device's voice". Where nothing may read: the disabled color, with the reason as its tooltip | VOI-022. The size and color of Gemini's answer actions; the pressed state is the microphone's ([voice-input.md](voice-input.md)) |
| Reading every answer (V5) | A checkbox "Read answers aloud" at the end of the voice input's menu, under its language and endings; locked by the organization, it is disabled with "Set by your organization" | The person's voice choices are in that menu already |

Held by `tests/copilot.spec.ts`, "voice input in the composer" and "tidied transcripts and answers read aloud (V5)"; the second was written and not run in the batch that built it. Not compared on a screen with any Google product: Gemini's own "Listen" on an answer, in the Gemini web app, was not read.

What differs on purpose: Copilot shows every call it makes with how it ended, and asks before one that leaves the workspace or cannot be undone, where Gemini shows less; the person's agent.md is in the panel, where Gemini has Gems elsewhere.

## The agent

The desktop Chat entry and its private thread use the person's chosen name and Open Bot Avatar. The Chat entry shows a 24 px face, the private conversation and incoming call show a 32 px face, and the Meet microphone button shows a 22 px face. A body and eye color change reaches the same open surfaces. The system's reduced-motion setting keeps the matching still image. While Meet is listening, a rename discards the old wake-name window and continues with the new name.

The person's Workspace Agent (WA1): its face and label above the greeting, its settings, its rules and its memory, and Admin › Apps › Workspace Agent. **Not measured.** The brief asks for the Gemini app's settings ("Saved info", Gems) and the Admin console's Gemini settings, captured at 1440x900 and 390x844; the batch that built WA1 had no browser and no access to Google's products, so nothing below is a measure of Google's. Every value is the interface pack's token or one already measured above; a reviewer with access compares and records the measures here, with the date and the window width.

| Part | Copilot | From |
| --- | --- | --- |
| Above the greeting | The face 64×64, then the label "Mochi · Ada's agent" 16px/24px/500, a line 16px/24px/500 in the variant color, and the text button "Name and face" | The greeting's type above; the label always says whose agent it is (WSA-001) |
| The panel's header | The face 24×24 in place of the robot mark, its state following the run the conversation is in: thinking while the model is asked, working while it calls or writes, waiting on a question, blocked on a failure, done once it ends | Decision 0061, point 4 |
| Settings | The tab "Your agent" beside the conversations and agent.md on the page, and in the panel from "Name and face": the face 96×96 with the label; Name; Persona; a fieldset Face with Shape, the eleven colors as round swatches 28×28 with "Other color", the eyes dark or light with "Other eyes' color", "Draw at random", "Reset", and the line that no picture can be uploaded; Save | Decision 0060, point 3; Gemini's Gems name and instructions are not compared |
| Rules | "What your agent may do": each rule a group with its value to choose, "As set above" first, the values a level above leaves out disabled with the reason; under it "In effect: …, set by …", the lock with its reason, and "Your choice, …, is overridden" in the error color | WSA-063, WSA-064 |
| Memory | Each note with Remove, a field "Add a note", and "Clear all" | WSA-004; Gemini's "Saved info" is not compared |
| Admin › Apps › Workspace Agent | A table of the organization's agents: the face 32×32 still and the label, the persona, Active or Suspended; a link to the organization's settings of Copilot, where the rules are set with their locks | WSA-041 |
| The face | Open Bot Avatar 0.4.0 in a square box of the size above (24, 32, 40, 56, 64 or 96 px), named by the agent's label as one picture, carrying its shape, state and mood as data. The package's still SVG first; where it may move, its canvas takes the still's place once loaded, at the package's own depth (6) and flat finish, following the pointer, 30 frames a second under 128 px, stopped off screen. Still with less motion asked, for a suspended agent and in Admin's table. Body colors are the package's eleven: White `#f4f4f4`, Brown `#a8693f`, Red `#f2384b`, Orange `#ff6a1a`, Amber `#f8a01c`, Green `#1fbf68`, Teal `#14b3a5`, Blue `#1f7cf2`, Purple `#8b5cf6`, Pink `#ec4899`, Gray `#7a7a7a`, each swatch read by its name; the eyes `#202124` or `#ffffff` | Decision 0061; the colors are the swatches of the package's editor at 0.4.0, not measured from Google. The ribbons of `working` and `done` reach a little outside the box, as the package draws them; turning the face by dragging is not built, since the package has no such option of its own |

Held by `tests/workspace-agent.spec.ts`, written and not run in the batch that built it.

### The Agent page and the work on its own (WA2)

There is no Google page to follow for the Agent page; its lists follow Workspace Studio's Activity, as the brief says. **Not measured.** The batch that built WA2 had no browser and no access to Google's products, so neither Workspace Studio's Activity nor anything else was captured at 1440x900 or 390x844, and nothing below is a measure of Google's. Every value is the interface pack's token; a reviewer with access compares the lists with Workspace Studio's Activity and records the measures here, with the date and the window width.

| Part | Copilot | From |
| --- | --- | --- |
| Personal work | “Ask Mochi” opens `#/copilot`. With proactive work enabled, Autonomous tasks and Scheduled actions open in Copilot. The account shortcut “Autonomous tasks · Mochi” keeps the combined view at `#/agent`. | WSA-016, WAT-19 |
| Page navigation | The 320 px column uses 38 px rows with 18 px icons. Below 900 px the menu opens in a dialog with 44 px rows. | Workspace layout choice |
| Connected apps | A 16 px shield opens the organization access explanation. A policy that requires private models for selected data has its own explanation. | BP29 |
| My agents | Each of the person's organization cards shows its own 32×32 face. The card's accessible name includes the organization. A paused secretary shows the still waiting face. Reduced motion uses the still image. | AGP-040, WSA-001 |
| The page | Under the product bar, one column at most 840 px wide with 24 px around it (16 px and 12 px at 600 px and below) | The interface pack's spacing |
| Its head | The face 56×56, its state following the work; the label 22px/28px/400 in the display family; a chip 24 px high, radius 8 px, 12px/16px/500, filled with the secondary container while working and the error container while stopped, out of budget or not set up, outlined otherwise; the reason in 14px/20px; "Check now", "Stop" or "Resume", and the settings as a 40×40 icon button | Copilot's own chips above |
| Each section | A heading 16px/24px/500 over rows at least 48 px high, padding 8 px 12 px, radius 8 px, the hover color of the pack, a 1 px divider in the outline variant under the section: Now, Waiting for you (with the count as a 20 px pill in the primary color), Needs your attention, Activity, Made by your agent, Today's budget, Settings | Workspace Studio's Activity, not compared |
| A proposal | Its title in 14px/20px/500, to whom and why in 12px/16px, Accept (filled) and Decline (outlined) | WSA-012 |
| Activity | One sentence in 14px/20px, "Everything Mochi did for you, with undo where it can be undone, is in My agents.", and the link "Open its activity in My agents" to `#/agents/activity/<agent>`. The list itself, with its outcome chips and Undo, is the identity module's page since AP4 ([sign-in.md](sign-in.md), "My agents") | WSA-013, AGP-040 |
| A failure | In the error color with its icon, the sentence the person can act on ("Mochi can no longer read Sales 2026; ask for access"), how many times it failed and whether it is paused, and the button "Ask for access" where there is one | WSA-017, WAT-20 |
| The budget | "12 of 250 model calls used today" and a meter 8 px high, radius 4 px, the primary color on the surface container | WSA-015 |
| Above the conversation | While the agent works on its own: a line on the secondary container, radius 8 px, 16 px from the panel's sides, "Mochi is working on: …" 13px/20px/500 as a link to the Agent page, and a 40×40 Stop | WSA-003, WAT-02 |

Held by `tests/agent.spec.ts`, written and not run in the batch that built it.

### Weekly reports and mail follow-ups (WA3)

Mail follow-ups check conversations in `open-workspace-mail`, Gmail and Microsoft 365. The secretary skips individual IMAP messages and partial conversations because they cannot establish whether the employee already replied.

Both appear in the existing private Chat timeline, inside its 16 px rounded surface. The weekly report opens as an editable Doc. A mail follow-up shows the source thread and exact quotation, a link to its pending task, and the recipients above the editable reply. **Review before sending** opens the employee's approval request. The [desktop scenario](../../tests/agent-secretary.spec.ts) captures the report and mail follow-up together. The conversation uses the [existing Google Chat comparison](chat.md).

### Skills (WA6)

The reference is Workspace Studio's Skills page, as [flows.md](flows.md#what-studio-can-do-read-on-2026-11-23) records it from the owner's organization on 2026-11-23: template cards 247×218 with radius 12px, a title 22px/28px and a line 14px/20px `#444746`; a skill's editor with a "Skill builder" conversation that drafts it, the skill as a name, a one-line description and the instructions, with Share, Delete and "Turn on"; and the card "Turn on, then in Workspace apps enter @ and its name". **Not measured.** The batch that built WA6 had no browser and no access to Google's products: what follows takes the values flows.md recorded and the interface pack's tokens, and nothing else of Studio's was compared. Studio's skill builder is a conversation beside the skill; here describing a skill is one field and a draft to read, which is the part WSA-006 asks for.

| Part | Copilot | From |
| --- | --- | --- |
| Skills | **Personal settings** links to the Studio skill library when Studio is available. Otherwise the same settings dialog offers the skill editor. Enabled skills remain available through @ in the composer. | WSA-006 |
| Templates | Cards in a grid of columns at least 247 px wide, radius 12 px, a 1 px outline, the name 22px/28px/400 in the display family, the line in on-surface-variant, and Customize | flows.md, Studio's template cards |
| A skill | Its name 22px/28px; whose it is; a switch On or Off; the reason when it is not used; "In Copilot, type @name or ask for this kind of work" while on; the name, "When it applies" and the instructions as fields; Make a copy for one the person may not edit, Share with a people picker, Publish to the organization for administrators, Save | Studio's editor, WSA-006 |
| @ in the composer | A floating list groups skills, manual flows, individual projects, apps and connected accounts. Each row has an icon. Arrow keys move between choices, Enter or Tab selects one and Escape closes the list. | WSA-006, AGF-033 |
| Under an answer | "Skill used: …" or "Skills used: …" in 13 px on-surface-variant | WSA-006 |
| Admin › Apps › Skills | A table of the organization's published skills with their line, who published them and Unpublish, and a link to Copilot's settings, where `copilot.personalSkills` is | WSA-006 |

On 2026-12-18, the list in Open Workspace measured 680 × 320 px in Chrome at 1440 × 900 and 358 × 320 px at 390 × 844. It aligns with the composer and scrolls within the space above it. Opening the list leaves the greeting and composer in place. These are local measurements. Gemini's @ menu has not been compared.

Selecting a skill or a project inserts a chip at the caret. The draft and the sent message show its icon and name. The prompt keeps the @ prefix for the agent. Backspace and Delete remove it in one step. Undo and Redo act on the whole chip. The **Projects** group previews two accessible projects. Type part of the title or owner name to search, or choose **Browse all projects** for a scrolling list. Escape returns to all suggestions, then closes the menu. A delayed response keeps the current keyboard choice. The panel floats 8px above the composer and scrolls within 320px or the available room. A question can name multiple projects and a skill. Saved project links open the project only while the viewer retains access. Covered by `tests/project-context.spec.ts`.

**Add to prompt** has one entry point, the plus button. The menu opens above the draft. After the two attachment actions it lists **Projects**, **Skills** and **Apps and accounts**. Each opens in place. Its header stays visible with a back arrow and a search button. A check marks selected items. The desktop menu is 244 px wide at most, with up to six 37 px rows (44 px on touch screens) and a 9 px gap above the input. Project chips use primary blue and skill chips use tertiary purple in the default pack. Their different icons remain visible in history.

The project list asks for 20 results on entry and another page near the bottom. It sends up to six recently chosen ids stored for this person and workspace in the tab. The server verifies them before returning any names. Editing the query cancels the old request and restarts pagination. Search checks the full accessible set. Same-name results show the owner or archive state. The browser scenario opens 130 projects in seven requests.

App and account choices appear at the top of the composer as removable search sources for the current question. For a source-only search with a skill in the draft, the context strip explains that it will only run after the sources are removed. Covered by `tests/skills.spec.ts` and `tests/private-secretary-sources.spec.ts`.

With flows (WA4, 2026-11-25), on the same page and with the same tokens, **not measured** either:

| Part | Copilot | From |
| --- | --- | --- |
| A decision about a flow | A step of the agent's task in My agents since AP4, with the chip Decided when the flow does not run now, its reasons, and "It read 2 sources to decide." | WSA-027, WAT-14 |
| Work done in a flow's step | The source line says "In a flow" | WSA-028 |
| Approvals your agent gives for you | Under Settings, a group headed so in 14px/20px, its line in 12px/16px, then checkboxes 14px/20px with 8 px between box and words: "Every flow", then each flow that asked the person, by name | WSA-029 |

Held by `tests/agent-flows.spec.ts`, written and not run in the batch that built it.

In desktop Docs and Smart Docs, a saved editable selection offers three suggestions inside the existing side panel. A summary reads only that passage. When a model initially answers from the title, the panel withholds its guess and runs the selected-source read through the same authorization and audit checks as any other tool. A refused read ends the shortcut without an answer. A rewrite proposal shows plain text and a **Replace selected passage** button. The button applies the shown words to the range the author selected. If another edit moves the document on, the author must request a new suggestion. The [Google Docs writing workflow](https://support.google.com/docs/answer/13447609) offers review before insertion or replacement.

In desktop Sheets, **Explain the selected cells** reads the current range. **Summarize this sheet** reads the active tab. When Office returns only the first rows or the full result exceeds the assistant’s 16,000 UTF-16 unit input limit, the panel asks the reader to select a smaller range. The reader can then choose **Explain the selected cells**. At 1440 × 747 the panel measured 412 × 687 CSS pixels on both SQLite and PostgreSQL. The [desktop test](../../tests/sheet-summary.spec.ts) captures the notice, checks the same outcome over MCP and verifies that only the smaller range reaches the model.

**Proofread the selected passage** shows plain text for the author's review. **Apply corrections** requires the same saved selection and edit permission. **Dismiss corrections** keeps the original wording and hides the proposal when the panel is reopened. An unchanged result says **No corrections suggested.** Google Docs offers Change and Ignore controls in its spelling and grammar check. [Google Docs Editors Help](https://support.google.com/docs/answer/57859?hl=en)

At a 1440 × 747 desktop viewport, the Docs panel measured 412 × 687 px with a 378 × 40 px apply control. In Smart Docs the panel measured 360 × 747 px and the control 327 × 38 px. The desktop fixture attaches the cropped panels and measurements. [Proofreading scenario](../../tests/doc-proofreading.spec.ts)

On SQLite and PostgreSQL, the private Qwen2.5-0.5B-Instruct Q4_K_M model corrected one subject–verb disagreement, corrected a misspelling in a different sentence and returned no change for an already correct sentence. All three runs left the original text intact until the author chose to apply a correction. [Private model qualification](../../tests/verification/office/private-slide-title.mts)

## Sources in Docs

Google Docs offers Sources → Add from Drive and allows several files in a question. In Workspace the Sources disclosure sits above the existing composer. Searching and selecting documents uses the panel’s existing 14 px text, 20 px line height and 16 px side margins. Its labels remain keyboard accessible. The picker lists readable Docs and Smart Docs files. The open document is always included. A selection that exceeds the combined reading allowance is refused before a model call. [Google Docs source selection](https://support.google.com/docs/answer/14206696)

Desktop Chrome qualification used the production build at 1440 × 900 CSS pixels on SQLite and PostgreSQL. Both native editors selected a file of the other document kind, showed two completed Office reads and displayed the resulting answer.


## Sources for a private secretary question

In private Chat, on the full Copilot page and in the side panel, open **+ → Apps and accounts → Choose search sources** to select several sources or manage connections. Type `@` to add a source directly. Both paths update the same chips. The **+** stays in place when sources are selected. Remove search-only sources to enable file uploads and skills again. The workspace-wide **Project overviews** filter stays in **Choose search sources**. The panel closes and its header button disappears on the full Copilot page and in personal agent Chat. Ordinary Chat conversations keep the panel.

[Google Workspace search settings](https://support.google.com/mail/answer/16813283?hl=en) let people choose which apps Gemini searches. Workspace applies a selection to one question (AGF-033). The picker groups workspace sources and connected accounts, counts selections across searches and offers **Clear all**. Closing it returns focus to the question. Selected sources appear as removable chips. The composer tells the person when only those sources will be searched. Remove attachments and selected documents before switching to this mode.

The full page keeps Search, Assistant tasks (when proactive work is enabled), recent conversations and Personal settings in one column. Existing research notebook links still open their notebooks. The tools row shows the organization boundary and opens the connected app list. A narrow screen uses a tool picker.

In **Assistant tasks**, the overview prioritizes decisions and problems, followed by work in progress and recent results. **Scheduled actions** creates personal Studio flows and links to their editor and run history. The account page retains the full list of work settings (WAT-19, FLW-BP-AT-02).

The panel and full page share regular conversations. **Open full page** in the panel header opens `#/copilot` in the same tab. Use **Return to side panel** to reopen the conversation alongside the original app after switching tools. A direct visit without a host page returns to the workspace home. The app launcher and navigation rail omit this page. Existing links still work. Opening the full page carries over a draft and its source choices when there are no files attached or selected. Signing in to an account from the panel returns to the full page. Private Chat retains its own conversation and returns there after sign-in.

The private composer uses the same 32 px **+** button as Chat. On 2026-12-15, Chrome at the 1440 × 747 px viewport used for the [Google Drive comparison](#ask-gemini-in-drive) showed a 680 × 88 px private composer. The shared picker measured 440 × 640 px, its search field 392 × 42 px and a single-line choice 392 × 38 px. At 800 × 480 px the choices scroll while the search and action buttons stay in place.

The cited answer identifies the connection and record. For a connection that returns a record URL, the employee can open it from **Sources used**. The Chromium scenario attaches the picker, restored chips, and both forms of citation for SQLite and PostgreSQL. [Private secretary browser scenario](../../tests/private-secretary-sources.spec.ts)

## Chat and its attached documents

In the open conversation or thread, **Summarize with attached Docs** appears among the existing Chat suggestions. At a 1440 × 900 px viewport the desktop panel measured 360 × 900 px and the suggestion measured 234.5 × 38 px. The desktop test captures the suggestion and its answer. [Desktop Chat scenario](../../tests/chat-assistant.spec.ts)

Google Chat documents a conversation summary and a separate summary action under eligible shared files. Workspace offers a combined summary for native Docs and Smart Docs. Other attachment formats remain open in the Business Plus matrix. [Google Chat Help](https://support.google.com/chat/answer/15345722)

## Accepting a document summary

Google Docs lets a writer preview, accept, discard and refresh a summary block. Workspace offers these actions from the existing editor side panel and inserts the accepted paragraph into the native main body at the selected paragraph. A refreshed proposal leaves the accepted wording intact until the author accepts it. If an editor edits, removes or merges the accepted paragraph, refresh stops. [Google Docs desktop workflow](https://support.google.com/docs/answer/15628121)

At 1440 × 900 CSS pixels, the Docs panel measured 412 × 840 px and **Accept summary** measured 378 × 40 px. The Smart Docs panel measured 360 × 900 px and its button measured 327 × 38 px. The browser scenario captures the proposal and accepted body for both formats. [Desktop summary scenario](../../tests/doc-inline-summary.spec.ts)

## Personal Chat highlights

The private secretary conversation uses the Chat source link and sender as the reading entry for each relevant message. One rounded conversation card groups the selected thread excerpts with the existing 12 × 16 px card padding. The employee can dismiss the card or choose a reminder in one hour. Its output selector offers a personal task, document, spreadsheet or presentation and opens an existing output when the same source revision was already used. The **Chat highlights** disclosure beside call settings uses native checkboxes and a digest interval selector. The desktop scenario checks saving sources and frequency. [Private secretary interaction](../../tests/agent-due-reminder.spec.ts)

## Asking about earlier mail

Gmail's desktop assistant lets the reader ask about earlier messages and open the email supporting the answer. [Google's Gmail assistant guide](https://support.google.com/mail/answer/14355636)

In Mail, **Ask about earlier mail** opens inside the existing Copilot panel. The label names the selected mailbox. **Find an answer** searches its All Mail and displays an excerpt with a link that opens the cited conversation. The ordinary composer remains available below it. At 1440×900 the desktop check uses the shared 360 px panel, 16 px side margins and 14 px source-control text. The Mail control uses the existing source disclosure and suggestion button.

## Daily report delivery

The employee chooses a single directory member, a source, daily or Calendar-working-day delivery, a local send time, a time zone and a last delivery date on the Agent page. Review shows the recipient and every limit together before the employee confirms recurring delivery. Working-day delivery checks the employee’s current Calendar hours, holidays and exceptions in that calendar’s zone, including immediately before sending. With no personal hours it uses Monday to Friday in the delivery zone. The active rule can be reopened or stopped there. The recipient sees the secretary's configured face and its name alongside the employee's name in Chat.

The settings use the existing Agent page controls, with 10 px between fields and 4 px between a field and its label. The browser scenario checks the review at 1440 × 900 and 390 × 844 and attaches both views. [Daily report acceptance](../../tests/personal-daily-report.spec.ts) · [Existing Google Chat comparison](chat.md)

The Agent page shows the organization's check interval and next check in the employee's working time zone inside its existing settings section. Admin uses its existing 40px inputs for an interval count and unit with an 8px gap. These controls use the same frequency and interval model as Calendar.

In a private agent conversation the notification card sits above the composer, with a scrollable area up to 32% of the viewport height. While a conversation waits for approval the card moves into the conversation's scroll area above the confirmation. Send and Allow remain operable at 390 × 844 and 1440 × 900. Allow uses a 40px Material Web filled button and Deny an outlined button, with an 8px gap. The Google pack pairs white text with its primary blue (#0b57d0) on the filled button. [Notification behavior](notifications.md)

The approval names the action in the reader's language, with the proposed folder name where available. Open **Technical details** or expand a step to inspect the exact capability ID. The same workspace messages supply the labels in request previews, pending changes and notifications. An extension can use its public description while its translation is pending.

## Redesigned side panel, Personal settings modal, and 2-tier composer

The Copilot side panel uses the calm Option A layout across apps and desktop editors, replacing the inline mode quickbar and per-composer audio settings gear with a single-row header, a unified Personal settings modal, and a 2-tier composer card.

| Part | Copilot | Notes |
| --- | --- | --- |
| Panel header | 56px single row with 24px live agent face, agent name, **New conversation**, **Conversations**, **Tools** overflow menu, **Personal settings**, **Open full page**, **Dock to side** (when expanded), and **Close** (34×34px icon buttons; 32×32px in desktop editors) | **Tools** lists **Gems**, **Research**, **Daily briefing** (when models are configured), **Connectors**, and **Expand panel in place**; `.cp-bp-quickbar` pills are removed |
| Drag-to-resize & expand | Default 360px width with a 9px left-edge resize handle (`role="separator"`, 340–760px up to 72% viewport width, saved in session storage, double-click resets); **Tools → Expand panel in place** sets `data-panel-expanded="true"` (100vw with a centered 680px column) and `Escape` collapses back to docked without closing | In desktop editors (`>= 1024px`), the docked panel keeps its 8px side/bottom inset and 16px corners while narrowing the toolbar and canvas |
| Personal settings modal | 860×600 px dialog with a 224 px category column and horizontal tabs below 720 px. Open it from the side panel header or the bottom of the full page navigation. | **You** groups agent identity, instructions and style, and skill management. **Input & access** groups voice, connected apps and security. |
| Context and composer | A 24px-radius card with a single focus outline contains pending attachments, the auto-growing field and a 32px action bar with a tonal `+` (**Add to prompt** › **Upload from computer**, **Add from Drive**, **Projects**, **Skills**, **Apps and accounts**), 32×32px microphone (no inline `.ow-voice-settings` gear), and 32×32px round **Send** / **Stop** | Voice listening renders a compact capsule with a 5-bar waveform meter (3px bars in a 22px meter), elapsed timer, Cancel, Stop, and Send |

### Private Agent conversation polish (M3 / Ask Gemini alignment)

In Chat's private agent view (`#/chat/agent`, `modules/copilot/client/PrivateConversation.tsx`, `Conversation.tsx`, `ChatHighlights.tsx`, `AgentCallSettings.tsx`), the thread shares Chat's 28px outer panel radius (`0` below 900px) and 64px header rhythm:

| Part | Measured / specified size | Notes |
| --- | --- | --- |
| `.cp-agent-heading` | `min-height: 64px`, `24px 16px` inline padding, `12px` gap, `1px` subtle bottom divider | 32px live agent face, flex column title + optional muted agent label subtitle, and right-aligned action group; wraps below 600px without horizontal overflow |
| `.cp-call-settings` pill triggers & popover | `32px`-high outlined pill `<summary>` (`12px` inline padding, `6px` gap, 16px `Bell` / `Phone` icons, hidden native marker); `280–320px` floating 16px-radius menu card (`8px` below trigger, menu elevation) | Open state switches trigger to secondary container; submit uses a 32px filled primary pill button; popovers span full header action width below 600px |
| `.cp-composer` | `24px` radius, hairline outline-variant border, subtle single-layer shadow on `:focus-within`, `88px` default height in the side panel | Explicitly resets textarea `:focus-visible` outline inside `.cp-conversation` so Chat's shell focus ring never doubles inside the card; `+` trigger uses a 32px tonal circle (`surface-container` → `secondary-container`) |
| Turn bubbles & unified action bar | User `.cp-prompt` uses `primary-container` with `20px` corners (`4px` end-end corner) and `10px 16px` padding; `.cp-answer` uses `1.6` line-height and `8px` gap | `.cp-turn-actions` places **Read aloud**, **Copy**, a `16px` hairline divider, and **Good** / **Bad** feedback controls on one baseline (`0.78` opacity rising to `1` on turn hover/focus, always clickable) |
| Wide welcome screen | `56px` live agent mark above `28px/36px` regular greeting (`44px 20px` block padding) and centered flex-wrap row of pill suggestion chips (`10px 18px` padding, `surface-container-low`) | Non-wide side panels keep full-width stacked suggestion rows |

### Drive-backed attachments in the composer and turns

Attachment previews follow Google Workspace's compact thumbnail and file-card patterns inside the 2-tier composer and above sent user prompt bubbles (`modules/copilot/client/AttachmentCards.tsx`, `modules/copilot/client/copilot.css`). Add from Drive opens the workspace's one picker ([drive.md](drive.md#the-shared-picker-od3)).

| Part | Measured / specified size | Notes |
| --- | --- | --- |
| `.cp-attachments-tray` | Flex-wrap row above the textarea, `8px` gap, `0 2px` block padding | Holds up to 10 staged uploads and Drive references before sending |
| `.cp-att-thumb` | `56×56px`, `10px` radius, `1px` outline-variant border, `object-fit: cover` image | Pending raster image preview with centered upload/error overlay and `20×20px` circular remove button at top-end (`3px` inset) |
| `.cp-att-card` | `max-width: 224px`, `6px` block / `10px 6px` inline padding, `12px` radius, `8px` gap | Pending non-image file card with `24×24px` icon slot, `13px/18px` medium filename, `11px/16px` type/size line, and `22×22px` remove button |
| `.cp-turn-attachments` & `.cp-turn-att-image` | Right-aligned tray (`max-width: 85%`, `8px` gap); clickable image link capped at `max-width: 220px`, `max-height: 156px`, `12px` radius, `1px` border | Rendered above `.cp-prompt`; links to `#/file/<id>` and falls back to `.cp-turn-att-card` (`max-width: 260px`, `8px` block / `10px 14px` inline padding, `10px` gap, dashed border when trashed/deleted/restricted) |
| `.cp-drop-overlay` | Full-conversation overlay with `8px` inset, `2px` dashed primary border, `16px` radius, `blur(2px)` translucent surface | Centers `.cp-drop-card` (`16px 24px` padding, `28px` upload icon, `15px/22px` title, `12px/16px` hint that the files are saved to Copilot in the person's Drive) during file drag |

Covered by [copilot.spec.ts](../../tests/copilot.spec.ts), [workspace-agent.spec.ts](../../tests/workspace-agent.spec.ts), and [place-memory.spec.ts](../../tests/place-memory.spec.ts).

### Saving a proposed flow

On the Agent page, **Waiting for you** contains inline proposals. In Chrome at 1440 × 900 a flow proposal now measures 440 px across, down from the full 792 px content row. At 390 × 844 it measures 366 px with a 12 px margin on either side. The evidence disclosure reads its source only when opened. A 36 px summary target and 40 px actions keep the request link and **Decline** available alongside **Save as draft**. The link moves above the buttons at narrow widths. Other requests keep their existing layout and wording. See [the browser test](../../tests/agent-flows.spec.ts).
