# Flows, compared with Google Workspace Studio

Studio, the app for flows ([modules/automation](../../modules/automation/README.md), [requirements-flows.md](../requirements-flows.md), [decision 0034](../decisions/0034-flows.md)) follows Google Workspace Studio, formerly Workspace Flows.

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

### What Studio can do, read on 2026-11-23

A second pass the same evening went through everything Studio offers rather than how it looks: every template, starter and step with its settings and what it hands to later steps, a flow made by description, a run, the activity, sharing, Skills and Approvals. The window was 1770×977 by then. In the test organization this left three drafts, one flow that ran once and notified its owner in Chat, one template flow turned on and off again, and an unnamed skill draft.

**Templates on Discover.** Each is a heading over the template's name, in six groups:

| Group | Templates |
| --- | --- |
| Email boosters | Get a daily summary of unread emails; Notify me about emails from key people; Label emails with action items; Notify me about urgent emails; Auto-add email attachments to Drive; Star emails for follow-up; Notify me about messages with a keyword |
| Better meetings | Send me summaries & action items after meetings; Auto-create tasks for me from meeting output; Get pre-meeting briefs in Chat; Send guests summaries & action items after meetings; Get meeting reminders in Chat; Draft client meeting follow-up emails |
| Connect your team | Auto-request agenda updates before a meeting; Auto-request team updates weekly; Welcome new team members to a space; Notify the team about new form responses |
| Tasks and action items | Auto-create tasks when I'm sent action items; Create tasks when customers send requests; Auto-create tasks when files are added to a folder; Notify me when I'm mentioned in spaces; Notify me about emails with action items; Notify me when a file is added to a folder |
| Customer connections | Share sales emails with the team; Draft email replies to questions using a doc & Gemini; For a lead form, track in Sheets & notify the team; For a lead form, auto-reply & notify the team |
| Everyday essentials | Get news headlines summarized daily; Get AI news briefs daily |

A card opened in the carousel shows its three steps as three short lines and "Turn on". Turn on makes the flow and turns it on in one step, with no editor in between: the card reads "Starting flow…" and then "Success! Your flow is on and ready to work", with "Edit" and "View Activity". The owner gets an email that the flow was turned on.

**Made by description.** Focusing "Describe a task for Gemini" enlarges the box and offers example prompts as chips (Set a reminder, Manage requests, Catch me up on yesterday, Label emails). Submitting shows "Creating flow…" and, about fifteen seconds later, the editor on a named and complete draft: "Every Monday at 9am, summarize my unread emails and post the summary to me in Chat" became "Weekly unread email summary in Chat" with On a schedule (weekly, 9:00), Recap unread emails and Notify me in Chat, ready for Test run and Turn on.

**Starters.** One per flow. "Show more" hides the less common settings.

| Starter | Settings | Gives to later steps |
| --- | --- | --- |
| On a schedule | Quick choices (Monday at 7:45 AM, Weekdays at 7:45 AM, In 5 minutes); date and time; Repeat: does not repeat, every 15 or 30 minutes, hourly, daily, every weekday, weekly, every other week, monthly, annually; Ends: never, or after 1 hour, day, week, month or year; time zone | Nothing |
| Start manually | Named data fields, each with an optional default, added and removed. Started in Studio, by @ in Gemini, or from a skill | Each data field |
| When I get an email | All emails or specific ones: From, Has the words, Doesn't have, To, Cc or Bcc, a Gmail label, Has attachment, Subject has, size greater or less than 1 to 10 MB; Skip thread replies; "Allow emails by other flows to start this flow", off | Email subject, body, ID, thread ID, Gmail categories, sender's address and display name |
| When someone joins a space | Spaces, or all the person is in | Space ID and name, the new member's name and address |
| When I get a chat message | From specific people or by conversation type (all, direct messages, spaces and named group messages); Message has, Message doesn't have, matched as text or as a regular expression | Message text, link and ID, sender's name and address, space ID and name, chat history (up to 11 messages) |
| When I'm mentioned | All mentions or specific ones | The same as a chat message |
| When an emoji reaction is added | The emojis, conversation type, who reacts | Who reacted (name, address), the emoji, and the message's text, link, ID, sender and history |
| When a sheet changes | Spreadsheet and sheet, then columns and rows to watch | The sheet's columns |
| When an item is added to a folder | Folder, with its subfolders; "Allow this flow to start when other flows add Gmail attachments to Drive", off | Link and name of the item and of the folder |
| When a file is edited | File. Suggestions, comments and renames do not count | The same |
| When an item in a folder is edited | Folder, with its subfolders | The same |
| Based on a meeting | Meeting; an offset in minutes, hours or days, before or after | Meeting title, description, link, video call link, location, ID, attachments, link to the notes |
| When meeting outputs are ready | Transcript or notes by Gemini; all meetings, those the person organized, or specific ones | Link to the output, and the meeting's title, description, location, links and attachments |
| When a form response comes in | Form; also when a response is edited | Links to the responses in Forms and in Sheets, and the response |

**Steps.** The picker groups them. A locked group names the reason: "Access to these steps is restricted by your Workspace admin".

| Group | Step | Settings | Gives to later steps |
| --- | --- | --- | --- |
| AI | Ask Gemini with skills | A prompt with variables; skills to apply; sources: web search, Workspace content the owner can read; the answer as text or as a list (a simple list, email data, task data, or fields the person names) for "Repeat for each" | Content created by Gemini |
| AI | Create with Gemini | A document or a presentation, from instructions | Link to the content |
| AI | Deep Research | A prompt; web and Workspace as sources. The report also arrives by email | Link to the report |
| AI | Recap unread emails | Today, yesterday, the last 7 or 30 days; a long prompt already filled in, to edit | Summary of unread email |
| AI | Extract | The content (variables, text or a link); predefined things to find, and custom ones each with a name and a description for Gemini | What was asked for |
| AI | Decide | A prompt. Answers true or false, false when it cannot tell; meant to be followed by Check if | Decision |
| AI | Summarize | An email, a doc, meeting notes, a spreadsheet's insights, or content from earlier steps; instructions already filled in | Summary by Gemini |
| Tools | Check if | A variable, an operator and a value, joined by AND or OR. Operators: is, is not, >, <, >=, <=, is even, is odd, is empty, is not empty, contains, does not contain, starts with, does not start with, ends with, does not end with, is true, is false. Holds substeps | Nothing |
| Tools | Filter | A list and conditions | The filtered list |
| Tools | Repeat for each | A list; runs its substeps for the first 100 items | Number of successful and of failed runs |
| Tools | Wait until | A day next week, a day and time, or a duration | Seconds waited |
| NotebookLM | Add a source to Gemini Notebook; Ask Gemini Notebook | A notebook; copied text, a Drive file or a link; a prompt | The answer, the notebook's ID and link |
| Gmail | Notify me by email; Send an email; Send a reply; Draft an email; Draft a reply; Forward an email | Recipients, subject and message with variables, Cc and Bcc; reply to the sender or to all; forward without attachments | The email's subject, body, ID, thread ID and categories |
| Gmail | Archive an email; Mark as read; Mark as unread; Star an email; Remove star; Remove labels | The email, from a variable; the labels | Nothing new |
| Gmail | Add labels with Gemini | The email; labels Gemini applies when the email matches their description (Meeting update, Receipts and invoices, Recruiting, Sales, Support, To respond, and the person's own), and plain labels | The email, and whether labels were added |
| Chat | Post in a space; Send a message; Notify me in Chat; Reply to a chat | The space or the people; the message; reply in the thread or quote; notify members whose addresses are in the message | Message text, link and ID, the sender, and for a space its ID and name |
| Sheets | Add a row; Update rows; Clear rows; Get sheet contents | Spreadsheet and sheet; the row's place; column conditions that choose the rows | The sheet's columns |
| Drive | Add email attachments to Drive; Create a folder; Move files or folders; Copy a file or folder; Search for a doc | A location picked in Drive or taken from a variable; a name. A copied folder holds at most 50 items in 3 levels; a search takes the most recent match the person owns | Links, names, locations and IDs; for a search, whether a match was found |
| Calendar | Set up a meeting; Add guests to a meeting | Title, start, a duration from 15 minutes to 4 hours, repeat, guests, a video call, description, time zone. Rooms are not added | The meeting's title, description, links, location, ID, attachments |
| Docs | Create a doc; Add to a doc | Name, content, location; the first tab or a new one, before or after what is there | Link, name, location and ID of the doc |
| Tasks | Create a task | Title, details; no date, the day the run starts, or 1 day to 4 weeks after | Task title, details and status |
| Connectors, in beta | Asana, Jira, HubSpot, Salesforce, Slack | Locked until an administrator allows them | Not read |

OWS Mail exposes **Star message** and **Remove star** through one Flow action, `mail.message.star`. Set `starred` to true or false on a message in a writable mailbox. A `mail.message.starred` event carries the mailbox, message ID and resulting flag for subsequent steps. Web Mail uses this same action in the message list and the conversation.

Google Gemini Notebook is an external product outside the OWS implementation scope. The two NotebookLM actions above describe the Workspace Studio reference. [Google Workspace Studio step catalog](https://support.google.com/workspace-studio/table/17176961?hl=en)

A step's menu moves it up or down or deletes it. The picker's own menu leads to "Get steps from more apps".

**Variables.** "+ Variables" in a field opens a popover with a search field and "From previous steps", one row per earlier step; a row opens that step's outputs, and the chosen one becomes a chip in the field ("Step 1: Topic"). Without earlier outputs it says "No results found".

**Running.** A flow with a manual starter has "Run" where the others have "Test run". The first run of an unnamed flow asks for a name (a dialog 280×228, radius 28px, with a counter to 60 characters). The step panel becomes a run panel: "What will happen?", the starter's data fields filled with their defaults, and "Start" (tonal, 98×40). While it runs each step is a row with a spinner and "Working", then a green check, the step's name and its result ("Topic: measuring"; "Sent message to" with a chip, 20px high on `#e9eef6`, that opens the conversation). It ends in a banner 542×64, radius 28px, `#0f5223` on `#c4eed0`: "Run Completed. The flow ran successfully. To check the results, click the chips in the steps."

**Activity.** In the editor and as the second tab of Flows: when it was last updated, "Data available for 40 days", a filter (All types, Complete, In progress, Had issues) and Refresh. A run is a row with the flow's name, its time, a badge for how it started ("Run" and "Test run", 500 12px/16px `#1157ce` on `#d0e4ff`, radius 4px; none for the starter itself) and "Complete" in `#146c2e`; opened, it shows the steps as the run panel does. A Decide step shows "Gemini responded to the prompt: FALSE", Gemini's reason and thumbs up and down; a Check if that did not hold shows its condition and "Conditions weren't met", and the steps under it do not appear.

**Flows.** Rows 784×72, radius 12px, on `#f0f4f9`: a tile with the icons of the flow's steps, the name 500 14px/20px, the state with a dot (On green, Off and Draft grey; a manual flow shows none) and a menu: Edit, Make a copy, Activity, Turn off, Delete. The filter offers All status, On, Off, Draft, Stopped, Suspended, Deleted. The editor of a flow that is on has Test run, Save changes and Turn off at the bottom.

**Sharing.** "Share a copy", a dialog 540×296: Private ("No one can make a copy of this flow") or the organization, a link to copy, and the note that copies have the latest setup including files, text and email addresses, and that anyone with the link sees the owner's address as the creator.

**Skills.** A page of its own: "Skills are customized, reusable instructions and expertise that you give Gemini for specific tasks. You can use them in Gemini in Workspace or in a flow, and your agents can use them, too." Templates from Google as white cards 247×218, radius 12px (a title 22px/28px, a line 14px/20px `#444746`, a link and a pictogram): Quick Overviews, Shorten text and Form filler with "Turn on"; Team Celebration, Brand Guidelines and Project Summary with "Customize". "Create" opens the skill's editor: at the left a "Skill builder" column 422px wide, a conversation with Gemini that drafts the skill from a sentence and can take sources; at the right the skill as a document with a name, a one-line description, a toolbar (undo, redo, bold, italic, link, three heading levels, two kinds of list, insert from Drive) and the instructions, with Share, Delete and "Turn on". A card says how it is used: "Turn on, then in Workspace apps enter @" and its name.

**Approvals.** A page listing what waits for the person's approval, with "Select all", a filter by state (Pending, Approved, Rejected, Expire soon, Expired) and one by app (Drive, Chat, Sheets, Docs, Gmail). Empty: "No pending approvals. When an action needs your approval, you can manage it here".

**In Gmail.** The Studio button in Gmail's bar opens a side panel 320px wide: "Studio", Help and Close; the tabs Discover, Flows and Activity; flows as compact cards with their state and a menu; and "Do more in Studio" at the bottom.

Not read: a flow's steps for Sheets after a spreadsheet is chosen, the connectors, custom steps from add-ons, webhooks, an approval in progress, and a skill used from another app.

The app is compared on the light theme at 1440px, and that is all Workspace Studio has. It has no phone layout: a phone browser gets the desktop page in a 980px layout viewport ([references.md](references.md#what-google-serves-to-a-phone-browser)), so the workspace's phone layout follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)). It has no dark theme either: read on 2026-11-24 at 1440×900 with the system asking for dark (`prefers-color-scheme: dark` matched), Discover stayed on its white page with text in `rgb(0 0 0 / .87)`. The workspace's dark Flows app therefore takes the dark tokens of the interface pack, whose contrasts `pnpm check` holds.

## Studio navigation measured on 2026-12-15

In the signed-in Google Workspace Studio at 1920 × 889 CSS pixels, the product name stayed Studio across Discover, Flows, Skills and Approvals. The links began at x = 20, at y = 164, 212, 260 and 308. Each measured 218 × 44 expanded and 44 × 44 collapsed. Collapsing on Approvals and going Back to Skills kept the rail collapsed. Create offered Skill first and Flow second.

The Flows column measured 800 px across at (688, 88). The heading used 32 px type with a 40 px line height and stayed Flows on Activity. The two tabs started at y = 144. Skills had its own Create button and templates. Approvals opened with Pending and All selected. Their headings started at (680.5, 92) and (680.5, 88) respectively.

## How it is built today

| Part | Built as | From |
| --- | --- | --- |
| The page | Studio keeps one product bar and a collapsible rail for Discover, Flows, Skills and Awaiting me. The Google and Slack packs each keep their original Flows mark for Studio. Flows and New flow use the Material Symbols conversion path. Each section has an address under `#/flows` | Studio navigation above |
| New flow | A 56 px button with 16 px corners and the control elevation, as Drive's New | Drive's measured New button |
| Discover | An expandable prompt with examples, a featured template carousel and category filters ([Words and AI](#words-and-ai)) | Studio's Discover; the shared product shell and controls |
| Flows and Activity | The library shows flow status, a status filter and the run history. Traces is an additional tab for the workspace's diagnostics | Studio's Flows and Activity tabs |
| The flowchart | In the desktop editor, a top-level action measures 600 × 64 px, with 12 px corners and a 40 px icon tile. Inside a branch, cards use up to 320 px each. Run history uses its own 320 px chart cards and 32 px icon tiles. Round insertion buttons measure 24 × 24 px on the 2 px connector, including inside branches. The final Add a step button is a 40 px high pill | Studio's steps as cards, drawn as a flowchart as the owner asked (decision 0034) |
| The step's panel | A 576 px sheet beside the desktop editor with 16 px corners and 48 px fields. On a narrow phone the sheet is below the canvas. The run details sheet uses the separate 380 px desktop layout | Studio's panel to configure the selected step |
| The quick panel in Chat | A 24 px monochrome outline in a 40 px button immediately before the apps launcher. Its title is text only. A successful manual submission shows Activity beside Chat; a 320 px panel below the Chat header with an 8 px bottom inset, 16 px corners, the menu elevation | Gemini's and Studio's panels beside an app |

When Copilot and a model are available, Create offers a new skill or a flow. Otherwise it creates a blank flow directly. Skills shows the person's skills and six templates with a control to reveal more. Capability library follows Flows. At 1440 × 900 with Skills hidden, Capability library and Awaiting me each measure 218 × 44 at (20, 260) and (20, 308) respectively. The 800 px inbox starts at x = 448. It keeps Google's Pending and All defaults, fixes the state to pending and lets the person filter by type or decide a request. Open Approval Center leads to the full inbox, request creation, history and delegation. Discover opens approval starters in the center's template editor.

The skill editor follows [Google's manual flow interaction](https://support.google.com/workspace-studio/answer/17307546?hl=en-CA) (WSA-006, FLW-016, carry out). Add a flow lists active manual flows that run as the person and shows their input names. Selecting one adds a removable reference. The person describes when to use the flow and how to fill its inputs. Saving and turning on a skill never run a flow. A changed active version requires selecting the flow again. The picker uses the workspace's existing controls. Its dimensions were not measured in Google.

At 1920 × 889 in local Chrome the three sections share an 800 px column starting at (688, 88). The expanded links match the Google positions and sizes above. Activity refreshes the available flows and run list while preserving the selected filters. When filters match no runs, Clear filters returns to the full history.

At 390×844 and 320×640 in touch Chromium, the Workspace navigation scrolls horizontally within its row. Selecting Activity, refreshing with a filter and clearing the filter stayed within the viewport. The Google references above cover the light desktop.

In the Slack pack at 1024 × 768, Studio uses the frame's 228 px sidebar. Its links have 8 px insets and 36 px height. Create sits in the header and the flow editor keeps the four link labels visible. At 390 × 844 the links start immediately below the 40 px workspace bar, with no second title bar. The library, skills and approvals headings use 24 px text on a 32 px line. [The Studio navigation test](../../tests/flows-ai.spec.ts) checks both widths.

The [zoom controls](../../tests/flows.spec.ts) use the shared icon buttons. In desktop Chrome at 1440 × 860, the targets measured 40 × 40 px in Google and 36 × 36 px in Slack. All three Material Symbols draw an 18 × 18 px mark in a 24 × 24 px SVG. The percentage has a fixed minimum width so changing it keeps the controls in place. The four corners fit the chart into the space below the toolbar. A narrow overview can go below the manual 30% zoom limit.

Action names come from the shared workspace catalog in the picker, approval prompts and notifications. The picker searches the localized description, the English registry text and the published identifier. The step panel shows the localized description once, under Action details when the short hint differs. Technical details contains the identifier. The starter list uses the flow event catalog. [The registry test](../../scripts/capabilities.test.mjs) checks English and Simplified Chinese labels for every installed action, event and notification kind, and Chinese descriptions for actions offered in flows.

The same test walks the input schema of every flow action, including nested objects, arrays, alternatives and dictionaries. It checks field names, choices and descriptions against the English source and the Simplified Chinese catalog. The panel and canvas use the same labels. Multi-select fields show checkboxes, and JSON fields offer a guide to their keys. Saved values, custom field names and keys inside JSON keep their original spelling.

The Workspace editor opens its existing typed variable choices in a searchable popover. It groups outputs by starter, earlier step or loop variable. Search can match an output's display name or reference, and choosing it inserts the same document expression used by the editor and verifier.

At 1440×747 in light mode, the Workspace popover measured 320 px wide on `#f8fafd`, with a 272×32 px search field and 32 px output rows. The inserted chip measured 32 px high with a 12 px radius, `#c2e7ff` background and `#004a77` text. In Workspace touch Chromium it stayed 320 px wide at 390×844 and narrowed to 256 px at 320×640. Searching, selecting and loading the saved variable worked at the smaller sizes.

### Authoring review on 2026-12-11

At a 1440×747 CSS viewport the desktop rail in the editor measured 80 px, the adjacent settings panel 576×643 px starting at y=72, and the starter card 600×64 px. The same layout was checked in the Google interface pack's light and dark themes. The comparison with Google Studio uses its light desktop UI. At 390×844, Discover and the step picker fit the device width and the editor places the settings below the canvas.

The step picker opens alongside the chart, focuses search and returns focus to the insertion point on Escape. Selecting a step focuses its card. The step menu supports moving and removing actions. Undo and redo write new draft revisions. The editor's Activity panel reads runs of just the open flow. Test run and activation remain separate controls at the foot of the canvas. While a meeting is docked, the editor reserves 80px below its content for the 64px call controls and their 16px inset.

Discover uses the active theme's surface, primary and tertiary colors for its background. Examples fill the prompt, and Control+Enter or Command+Enter requests a draft. Templates and model-generated proposals open as inactive flows. A conversational request in the private secretary can create an inactive draft. A preview link in the completed turn opens that exact flow in the editor. The personal assistant panel also links to the draft it creates.

In the Studio library each row has a 48×48 surface containing up to four 16 px marks in flow order. Two marks sit side by side and the last of three is centered on a second line. Repeated applications keep their positions. In Discover the marks form a strip, and the featured card shows a count for further steps. Workspace derives both presentations from the saved definition, starting with the trigger and traversing the same branches as the editor. The tile opens its flow, and Office actions use the corresponding editor mark when the resource or creation input identifies it.

On narrow My flows pages (600 px and below), each record groups its 48 px composite and title on the first line with the on/off switch. The starter and any last run have labelled lines below. At 390 px each of the four marks remains 16 px. Agent starters, AI steps and Ask my agent use the same four-point artwork as the header. Registered product marks supply the other application slots, including the Decisions monogram and Sheets grid. An open library rereads the saved definition after a flow update on the live channel.

### Step settings review on 2026-12-19 (FLW-012)

In the 576 px settings panel the title uses the same 40 px mark as the selected card. Text, choice and variable inputs use a 48 px frame. Extract and Ask group each output name, type and removal button above its description. The type and description hints appear once under “About these fields”. A name is saved when the author leaves the field or presses Enter. A duplicate is flagged as the author types and reverts to the original name on leaving the field.

The layout follows the panel width. At 480 px and below the move and remove controls have their own row. At 380 px and below each output type sits below the name. Selecting another step opens its settings at the top. The editor was checked at viewport widths of 1440, 960, 390 and 320 px, with English and Simplified Chinese panels also measured at 576, 376 and 288 px.

## Differences

- Studio's editor is a vertical list of cards; Flows draws the same cards as a flowchart, with paths side by side and joining (decision 0034).
- Studio's Check if holds substeps that run only when its condition holds; it has no path for the other case. Flows draws Check if with paths side by side, each with its label, so "otherwise" is a path of its own.
- At 1440×747 in light mode, the Workspace editor's step panel measured 576px wide. A selected top-level action measured 600×64 with a 40×40 icon tile on the card and a 528×48 text field in the panel. Studio measured 600×64, 40×40 and 526×48 respectively. The commands sit above the canvas and the adjacent panel starts at y=72. An empty flow has a manual starter and a “Choose a step” card carrying the server's missing-action finding.
- At 390×844 on a touch device, the Workspace canvas and panel stacked at 358px wide, the card measured 318×64 and the field measured 326×48. At 320px the title wrapped and the card grew to 80px high. Touch landscape at 844×390 kept both panes side by side. These Workspace measurements leave the corresponding Google phone states open.
- Studio's starters and actions are the ones Google's apps offer; Flows' are every capability the registry offers to flows, so its picker groups them by module rather than by Google app.
- Studio's "On a schedule" is a form of quick choices, a date and time, Repeat, Ends and a time zone. Flows keeps a schedule as a cron expression (or `every`/`after` interval) with its IANA time zone, its policy for hours daylight saving time skips or repeats, its business calendar and its missed-run policy (G4, BP36). The Flows editor's starter panel (`StepPanel.tsx`) provides recurrence presets (every day, weekdays, weekly, monthly, custom 5-field cron, every interval, after last run), time/day pickers, an IANA time zone selector, DST skipped/repeated and missed-run selectors, and a live next-runs preview (`automation.schedule.preview`). The editor bar also offers Export (`automation.flow.export` in YAML or JSON) and My flows / Discover offer Import flow (`automation.flow.import`).
- Test runs, versions and the checks before turning on are Flows' own: Studio disables Test run and Turn on with a tooltip and marks the incomplete card, and Flows does the same on its cards, then adds the checks' findings. For an event starter, the test panel offers sample input and up to 20 recent events visible to the caller, newest first.

## Words and AI

Built with F2 on 2026-11-24: the box to describe a flow and the templates on Discover, the AI steps in the picker and on their cards, and a Decide step's answer in a run. **Not compared with Workspace Studio on that day, and nothing here is a new measure**: the agent that built it had no browser and no access to the product, and the page's own browser test (`tests/flows-ai.spec.ts`) was written and not run by it. What is built takes the measures of 2026-11-23 recorded above; the comparison at 1440 px and 390 px is left to whoever reviews it with access.

| Part | Built as | From |
| --- | --- | --- |
| Describe a flow | On Discover, a tonal panel up to 800 px wide with 24 px padding and 16 px corners: a 24/32 px label, a text area of 16/24 px on white with 12 px corners, a line that says nothing runs until the flow is turned on, and "✦ Create" 48 px high with 24 px corners on the primary color. While the model drafts, "Creating flow…" | Studio's Discover: the prompt box with a 16px/24px text area and the "✦ Create" button 116×48, radius 24px; "Creating flow…" from "Made by description" |
| Describe, clarification | A correction under the input replaces example chips while the prompt has an error. An 18 px icon sits 8 px from 14/20 px text in a tonal surface with 10 px vertical and 12 px horizontal padding and 12 px corners. Focus returns to the unchanged description. Editing clears the alert. | Local treatment for a drafting refusal, checked in English and Simplified Chinese in Chrome. No corresponding Google error state was measured. |
| Describe, unavailable | The same box with the text area and the button disabled and the reason in the line under it, as the server says it (no model chosen, turned off) | The rule that what cannot be done is shown disabled with the reason |
| Templates | A section per category with a 500 14/20 px heading over cards 254 px wide and at least 200 px high, 24 px padding, 12 px corners, on the tonal surface: the name in 500 16/24 px, a 14/20 px line, the steps as a numbered list in 12/16 px and "Use template". One that cannot be built here is disabled and says what is missing | Studio's category sections: a 500 14px/20px heading over cards 254×200 with 24px padding; a card's three steps as three short lines |
| The picker | A section "AI" before Logic, each step by its own name (Ask, Extract, Summarize, Classify, Write, Decide, Write a document, Research) with a sparkle and a line of what it does; a step whose feature was turned off is left out, one without a model is disabled with the reason | Studio's "Add step": AI and AI actions before Tools |
| An AI step's card and panel | The card of every step with a sparkle in its icon tile and "AI" as its app; the panel's form made from the step's inputs, as for any step: the fields of an Extract as rows of a name, a type and a description | The step cards and the step panel above |
| A Decide step in a run | In the run's panel, a tonal box above the step's input and output: "Decided: yes" or "Decided: no" in 500, and the reason under it | Studio's Activity: "Gemini responded to the prompt: FALSE" with Gemini's reason |

What differs from Studio and why:

- Studio's Discover opens on a lilac gradient with a 45px title and a carousel of featured starters. Flows keeps its page heading and has neither the gradient nor the carousel: the interface pack has no token for either, and the templates are four.
- Studio turns a template on in one step from its card, with no editor in between. Flows opens the template as a flow that is off, so that its checks are read before it is turned on, as for a described flow (FLW-010, FLW-020).
- Studio's Ask takes its skills and web search. Skills are built (WA6): the step's panel lists the owner's skills that are on, as checkboxes under "Skills", not compared with Studio's chooser; web search is not built ([modules/automation](../../modules/automation/DESIGN.md#open)). Its "Create with Gemini" makes a document or a presentation; Flows' step makes a document.
- Studio's Check if after a Decide holds substeps for the yes case only; Flows draws both paths, as for every Check if.
- In Copilot, @ offers active skills and enabled manual flows that run as the person. Choosing a flow inserts its name. Copilot uses the flow tools after the person sends the message.
- On a phone the template cards wrap to one column and the describe box takes the page's width; neither was looked at on a device.

## Connections

In Admin, the data connections, published nodes and personal oversight tabs can occupy separate rows when their labels would exceed the available space.

Built with X6 on 2026-11-24: Admin › Connections › Connections for flows, the connection and operation of a step, and what a run that waits says. **Not compared with a Google page, and nothing here is a new measure.** Workspace Studio's connectors (Asana, Jira, HubSpot, Salesforce, Slack) are fixed ones an administrator allows, and their settings were "Not read" above; its Approvals page is a person's own list, read above only while empty. No capture was made for this package: the agent that built it had no browser access to Google's products. What is built takes measures already recorded here and in [admin.md](admin.md), and the comparison is left to whoever reviews it with access.

| Part | Built as | From |
| --- | --- | --- |
| The page | The console's page: the heading 24/32 px, a lead of 14/20 px, section headings of 500 16/24 px, tables on the console's card (`ad-table`), state as the console's pills (`ad-status`), buttons 36 px high with 18 px corners (`ad-button`) | The Admin console as built ([admin.md](admin.md)), as Admin › Apps › AI models uses it |
| Waiting for approval | A table above the connections: the flow, its owner, the connection, what is asked (the flow's use, or one run sending named kinds of data), when; Approve filled and Decline outlined, Decline opening a dialog for the reason | Studio's Approvals as a list with a state per row; the console's table |
| Connections | A table up to 1200 px wide with 16 px between its eight columns: name with the address under it in 12/16 px, the proof and whether a secret is kept, the operations as chips, who may use it, the data it may receive and whether it leaves the company, when approval is asked, the last test; Test, Edit, New signing secret and Remove at the row's end | AI models' Connections table ([admin.md](admin.md), "AI models") |
| Add and Edit | The workspace's dialog, 560 px wide here: 28 px corners, 24 px padding, labels of 12/16 px over 56 px fields with 4 px corners, 16 px between fields, groups for who may use it, the data and the approval, text buttons at the end. The key or client secret is a password field, typed only to set or replace it | The workspace's dialog as built (`app-dialog` in `interfaces/google/skin/shell.css`) |
| The signing secret | A dialog after adding or rotating: the secret in a read-only field, once, with what the service does with it | The console's dialogs; a subscription's secret shown once ([admin.md](admin.md), "Developer tools") |
| The step's panel | "Connection" and "Operation" as selects of the connections the person may use, by name; the body as named fields with variable chips; the callback's schema as JSON | The step panel's fields above (48 px in the editor) |
| A waiting run | The reason under the state in Activity and in the run's header in 12 px; on the step, a tonal box with the reason, what happens next and, for an administrator, Approve and Decline | The step panel's box for a test run that waits for confirmation |

What differs from Studio and why: Studio's connectors are chosen from a fixed list and their approvals are Google's; here an administrator describes any HTTP service, so the page has a form Studio has no counterpart for. People and groups are chosen from checklists of the organization's members and groups, not by search as Google's pickers do, which will not do for a large organization. On a phone the tables scroll sideways inside the page, as the console's other tables do.

### Connections for people and agents

Built with X8 on 2026-11-25: Settings › Connections in the account menu, and Admin › Connections › Outside services and agents. **Not compared with a Google page, and nothing here is a new measure.** No capture was made: the agent that built it had no browser access to Google's products. Settings › Connections takes the layout of "MCP / CLI settings" ([README.md](README.md#mcp--cli-settings)), itself after Google Account's "Your connections to third-party apps & services": a column of cards 720 px wide under a centred title and lead, one card per service with its state and account, what it may do as chips marked Reads or Changes something, where it was used, and Connect, Sign in again and Disconnect at the card's foot. Admin › Connections › Outside services and agents takes the console's tables and dialogs as Connections for flows does: the switch "People may add their own MCP servers", the tools waiting to be allowed with what each said before and says now, the connectors, and the servers people added. The comparison is left to whoever reviews it with access.

X9 exposes the same connection cards in a private secretary conversation. Each account has its current status and a test that reads its tool catalog. The provider's sign-in page returns to the original conversation. The member can enter a custom URL or choose a preset, then select an account on the provider's own page. The administrator controls who may add services and which data can leave the workspace. For OAuth, four presets require client details from the [GitHub remote MCP server](https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md), [Salesforce read-only SObject server](https://developer.salesforce.com/docs/platform/hosted-mcp-servers/references/reference/sobject-reads.html), [HubSpot remote MCP server](https://developers.hubspot.com/ai-tools/mcp) and [Asana v2](https://developers.asana.com/docs/integrating-with-asanas-mcp-server).

Where the organization allows personal services, **Add a personal connection** shows the providers directly in Settings and in the private secretary's **Sources → Manage connections** dialog. Each button shows a local 32 px service mark, name and setup method. The account cards, setup dialogs and Admin catalog use the same [artwork](../licenses.md). An exact match to the service address determines the mark on an existing connection. Custom addresses keep the generic icon even if their display name matches a built-in service. GitHub opens the personal token form with a link to create a fine-grained token. **More options** lets a person name the account, choose OAuth for GitHub or enter a supported token for Intercom, Linear, monday.com, Notion or Stripe. The built-in addresses are fixed. **Add an MCP server** keeps manual setup for a custom address. X9 captures the service list and the GitHub dialog.

The account detail and disconnect controls follow Google's list of linked apps and its per-app access review. The card uses the measured [personal Settings layout](README.md#mcp--cli-settings). The OAuth form uses the existing workspace dialog. The X9 Chromium case in `tests/connectors.spec.ts` attaches cropped images of the setup form and the checked account. Real provider consent screens depend on the deployment's registration. [Google Account linked-app controls](https://support.google.com/accounts/answer/13533235)

In Admin and Settings, **Register an OAuth client automatically with this service** starts checked for [Notion](https://developers.notion.com/docs/get-started-with-mcp), [Linear](https://linear.app/docs/mcp), [Atlassian for Jira and Confluence](https://support.atlassian.com/atlassian-ai-gateway/docs/configure-oauth-2-1/), [Intercom](https://developers.intercom.com/docs/guides/mcp), [monday.com](https://developer.monday.com/api-reference/docs/integrate-with-monday-mcp), [Sentry](https://github.com/getsentry/sentry-mcp) and [Stripe](https://docs.stripe.com/mcp). Adding the connector requests a public client with the workspace callback. Clear the checkbox to use an existing app or if the provider requires prior approval. A custom server address always shows the manual fields.

In Admin, choose **Add a connector**, select a provider and use **Organization account (OAuth)**. For manual setup, register the displayed redirect URL with the provider and enter the client details. Choose who can use the account. This also offers personal sign-in to those people. Choose **Add and sign in** and authorize a dedicated account with only the permissions the team needs. On return, review the account and allow the required tools before use.

To retry sign-in or change access, open **Actions → Connections** for the service. You can grant people, groups or flows access to a specific organization account. The existing 560 px dialog uses a shared search box and scrollable lists up to 10 rem high. The new connector form folds data and usage controls into **Advanced settings**. Changing the personal audience leaves organization grants intact.

In the flow editor, the app and account selector lists accounts with an approved operation of the step's kind. Switching accounts on the same service preserves a compatible operation and its arguments. **Use account IDs or variables** lets authors inspect or edit references granted only to a flow. The AGT-19 browser scenario in `tests/connectors.spec.ts` captures both forms. No fresh Google comparison was made for these controls.

## Durable runs

Built with F3 on 2026-11-24: what a run waits for, the decisions waiting for the reader, and the steps Ask for approval, Wait, Wait for an event and If a step fails. **Not compared with a Google page, and nothing here is a new measure.** Workspace Studio's Approvals page was read above only while empty, and its wait and failure steps were not captured; the agent that built this had no browser access to Google's products. What is built takes measures already recorded here, and the comparison is left to whoever reviews it with access.

| Part | Built as | From |
| --- | --- | --- |
| Waiting for your approval | A section above Activity's filters, heading 500 16/24 px; each decision a row with 1 px outline and 8 px corners, 12 px padding: the question in 14 px, the flow as a link with who asked and until when in 12 px, then Approve filled and Decline outlined. Absent when nothing waits | Studio's Approvals as a list with an action per row; Activity's table and the connections' approvals above |
| A step that waits | On its card the state pill "Waiting"; in the step's panel the tonal box the connections' waits use, with what it waits for and until when, and for someone a decision names, Approve and Decline | The step panel's box for a test run that waits for confirmation |
| Ask for approval, Wait, Wait for an event | Cards as every step's: the icon set's Hand, Clock3 and Bell in the icon place, the title, and one line: the question, "For 2 days", the event's description | The step cards measured above |
| If a step fails | A frame drawn as a loop's (2 px dashed outline, 16 px corners) with its card, a "Try" label over its steps and, below a dashed rule, an "If a step fails" label in the error container's colors over the steps taken when one fails | The loop's frame and the Check if's path labels above |
| A wait's length | A number and a unit (minutes, hours, days) side by side, as the condition's fields are, with the length in words under them | The step panel's fields above |
| The starter | "Every 15 minutes" or "1 hour after the last run ends", with the zone, where a cron starter shows its rule | The schedule starter as built for G4 |

What differs from Studio and why: Studio waits are steps of its own catalog; here they are the Open Workflow tasks `wait`, `listen` and `try` (decision 0036), so a failure path is drawn as a frame around the steps it guards. An administrator with edit access can choose **Run for organization** on a draft or turn on an announcement flow to choose its service account and task owner. An active service flow opens **Organization approvals** to change who reviews its tasks. Clearing the task owner sends reviews to current organization administrators. The service credential stays with its existing custodian. In desktop Chrome at 1440 × 900 CSS px, the organization approvals dialog with an appointed employee measured 608 × 422 px, and its service account field was 56 px tall. The Flows browser test captures this dialog alongside the Chat approval.


Under **Logic**, **Wait until a date and time** uses the existing time-step card and variable picker. Its date-time field is labelled UTC. **Filter a list** uses the same condition operators as **Check if** and offers the fields of a known list item. Both use the step panel and card measurements above.

The Calendar occurrence starter offers the calendars the runner can read, meeting start or end, and a Before/After choice with a Minutes field. Its settings persist in the saved Flow document.

## Tables and agents

The committed edit and value-change starters use the spreadsheet chooser. Authors select a worksheet by name, then a fixed range such as `B2:D10`, a row or column span, or a defined name that follows edits. Definitions keep worksheet and defined-name IDs through renames.

Built with F4 on 2026-11-25: the starter "A record was added to a table" with its spreadsheet and table, the step Find records, the steps Add a record and Send to an agent named on their cards, and the choice to offer a manual flow to other agents. **Not compared with a Google page, and nothing here is a new measure.** Workspace Studio's starters from Sheets ("When a row is added") and from outside apps were not captured: the agent that built this had no browser access to Google's products, and the page's browser test (`tests/flows-tables-agents.spec.ts`) was written and not run by it. What is built takes the measures already recorded here; the comparison at 1440 px and 390 px is left to whoever reviews it with access.

| Part | Built as | From |
| --- | --- | --- |
| The table starter | In the starter's panel, under "Starts": a line of what the starter does, "Spreadsheet" as a 48 px field with Open beside it, then "Table or named range" as a select of the spreadsheet's tables and named ranges by name, with the worksheet and the cells they cover now | The step panel's fields above; Sites' binding of a sheet, which chooses the same things |
| Find records | The step's panel with the same two fields in place of the ids, then the conditions and the limit as the form made from its schema | The step panel above |
| Add a record, Send to an agent | Cards as every step's, named by these words; Send to an agent chooses its connection and operation as any step through a connection does | The step cards and the connections' step panel above |
| Offered to agents | Under a manual flow's values, a checkbox "Other agents may start this flow over A2A", a line that says it runs as its owner and only they start it, and once checked a 3-line text area for what it does | The step panel's fields above |

The record starter watches a table or a named range because those keep their place when rows are inserted (S2). Studio has no counterpart for offering a flow to other agents.

### Choosing files in the editor

FLW-012 and GLB-021. In both interface packs, **Choose from Drive** opens the [shared Drive picker](drive.md). Paste a workspace file link and press Enter or choose **Open** to use it directly. The field shows the chosen name. A replacement that cannot be opened leaves the existing selection intact. A step can also take a variable from the starter, an earlier step or a loop. For example, a file-save starter supplies the file in its `id` field. A folder event supplies the child in `item`.

With a fixed workbook, choose a worksheet and use a table or named range, or enter an address. A cell field takes the first cell of the chosen block. For a workbook supplied at run time, use variables or manual entries for its worksheet and range. The panel follows the step and variable controls above. The combined Drive and link controls have no new Google measurement.

## The Workspace Agent

Built with WA4 on 2026-11-25: the starter "When my agent decides", the step "Ask my agent" and the list of what the agent decided on a flow's page. **Not compared with a Google page, and nothing here is a new measure.** Workspace Studio has no starter decided by an agent: its starters are events, schedules and people. The agent that built this had no browser access to Google's products, and the page's browser test (`tests/agent-flows.spec.ts`) was written and not run by it. What is built takes the measures already recorded here; the comparison at 1440 px and 390 px is left to whoever reviews it with access.

| Part | Built as | From |
| --- | --- | --- |
| The agent starter | Under "Starts", the option "When my agent decides"; then a line of what it does, "Condition" as a 3-line text area, "What it watches" as rows of an event select, a field for one item and a remove button, with "Watch something" below, and "Run within (hours)" as a number field with its hint. The starter's card says "When my agent decides" and the condition | The step panel's fields and the starter's filter rows above |
| What the agent decided | Under the starter's panel, a list headed "What your agent decided": each decision in words with its time, the reasons as a hint line, when it runs and how many sources it read; 8 px between entries, a 1 px line of `outline-variant` under each | The panel's hint lines above; the interface pack's tokens |
| Ask my agent | A card named so, as every step's; in its panel, the task and the tools as the form made from its schema, and "Shape of the answer" as a JSON text area with its hint | The step cards and the connections' JSON field above |


## Incoming Chat messages

The Chat starter puts the conversation, sender, words and app mention in the existing step panel. The [production browser case](../../tests/flows-chat-source.spec.ts) measured the conversation selector and the text field at 528 × 48 CSS pixels in a 1440 × 900 viewport on both databases. The Workspace Studio step panel recorded above uses 526 × 48 fields. The sender and mention choices follow the selected conversation. Within a paired space, **Sent by → Paired Slack channels** offers the approved channel under its Slack name. The production [private-channel scenario](../../tests/chat-private-channel.spec.ts) selects the channel, adds a phrase and receives a fixed internal notice for a signed ordinary post. Selecting the channel clears a previous native app-mention filter. The disabled field explains that Slack mentions arrive as plain text. Its screenshot captures the existing 528 px wide sender field and label (72 px combined at 1440 × 900).

For an outside app, **I mention the app in a connected conversation** lists eligible named conversations after the speaker completes the platform link consent. The panel explains that it watches only the person’s own verified mentions. The author can add a word or phrase to the selected conversation. The desktop browser case above reads the saved choice through the public API and attaches the rendered panel and selector measurements. In a 1440 × 900 Chrome window, a linked member selected **Discord · #sales** and saved the word **approved**. The selector measured 528 × 48 CSS pixels at (864, 328) on SQLite and PostgreSQL, alongside the 526 × 48 Workspace Studio reference. The Discord cases took 6.8 and 8.4 seconds. Admin showed **Receive mentions** as supported and **Send messages** as unsupported.

### Preview a Chat message

In the step picker, **Send message** opens the recipient picker and the ordinary flow field editor. The author can type text, insert individual values from the starter or a previous step, and use a member ID from the data. A personal flow also offers Me. For expressions, example values are entered locally. Only the resulting text and recipient references are submitted for preview. Each recipient gets a separate rendering. **Use this message** applies the reviewed selection to the draft.

In the [desktop production scenario](../../tests/flows-chat-message.spec.ts), the author selected a sales room and Me. The customer and quote number appeared twice; the quote amount stayed in the browser's example. At 1440 × 900 the Apply control measured 145 × 40 CSS pixels. The action uses the existing Workspace Studio step editor and its measured controls above. The per-destination privacy preview is specific to Open Workspace. Playwright retains the screenshot with its test.

## Personal meeting minutes

Under Better meetings, Google Workspace Studio offers “Send me summaries & action items after meetings”. In the workspace, “Draft minutes when my meeting transcript is ready” and “Keep a private Doc of my meeting minutes” are independent templates. “Use the template” opens the new flow with its switch off. Turning it on authorizes future ready events for the signed-in person. The second flow puts one link in that person's notification bell. Opening it shows the native Doc and the cited transcript passages.

At 1440 × 900 in production desktop Chrome, both cards measured 254 px wide, the template buttons 36 px high and the editor switches 36 px high on both SQLite and PostgreSQL. The reference above records Studio's 40 px “Turn on” control. `tests/meeting-artifact-flows.spec.ts` captures the template chooser, notification and measurements with the same scenario on either database.

The additional meeting templates use the existing Discover cards and approval controls. A Calendar goal opens an agenda review, and dated next steps or decisions in private minutes can open a Calendar or Mail review. The bell links to **Activity**. The private decision names the proposed slot or draft destination. The desktop meeting scenario above opens the notification, reads the date and action, and approves a private event.

## Studio connection management (BP52, AGF-013, AGF-024, AGF-028, GLB-021)

Connections is a fifth Studio destination for the carry out stage. It extends the four destinations in the supplied Studio reference. The connection manager uses the existing Studio navigation and account cards on both Google and Slack. It reuses the library tab treatment with wrapping and 0.75rem inline padding. The standalone account settings link continues to work.

My connections supports personal account sign-in, testing, credential replacement and removal. Shared with me shows organization accounts, approved service definitions and granted nodes. Available connectors lists offered services. Data nodes shows the public names, versions and parameter labels. Administrators publish and grant nodes from Admin › Connections › Data connections & nodes. A grant exposes the named operation without its SQL, host or credentials.

In a step, adding an available connection selects it in the same editor. OAuth sign-in opens a separate provider window. Test connection checks the selected endpoint or MCP catalog. Check access verifies permissions without sending a business operation. Run a test read executes a published read with concrete input. Writes retain their confirmation and approval requirements. Ad-hoc SQL offers personal databases and the published names of shared databases with explicit query access. The test issues a single probe, leaving the author’s query untouched. Changing the sync destination clears the previous sheet, cell and table.

## Personal review in Discover

The suggested review uses the existing featured template carousel. In desktop Chrome the 800 px strip included a 456 px main card with a 40 px **Use template** action. A three-step inset shows the schedule, the risk check and the conditional task. The footer calls out that the saved flow starts off. The explanation omits record titles and identifiers. See [the discovery scenario](../../tests/knowledge-indexing.spec.ts).

## Finding a flow, an event or a step (FLW-001, FLW-010 to FLW-014)

On 2026-12-16 the Google Workspace Studio comparison showed task-based categories on Discover, status on Flows, and a Starter followed by Actions. Its Add step panel grouped 65 choices under AI actions, Tools, products and connectors. Counts depend on the account. The Open Workspace test workspace had 626 events and 1,098 step choices. The panel keeps the measured 576px desktop width, 24px inset and two columns of tiles at least 72px tall. Search and filters use 40px controls. On a phone the tiles stack and the filters wrap.

| Surface | Previous behavior | Open Workspace extension |
| --- | --- | --- |
| Discover | One category per template | One card in All, searchable under each relevant topic. Approval starters open the template editor in the Approval Center. |
| Starter | Four starting modes and every event in a single select | App event opens a searchable picker. Cancel preserves the selected starter and its filters. |
| Add a step | Full list grouped by module | Search across all entries, narrow by app and type, show 36 results at a time. Common, recent and favorite choices use the same catalog. The unfiltered picker can suggest up to three next steps with reasons. |
| Flows | Status | Combine status, starter, app, step type, personal views and text. The search includes calls in nested branches. |
| Capability library | No separate page | Browse app counts and inspect schemas, scopes, template examples and visible flows. Creating a draft neither enables nor runs it. |

Suggested next steps is a local extension. For example, an incoming message can lead to a condition or a table record. When the workspace makes AI steps available, the same picker can offer Summarize and Extract. A list in scope suggests For each and Filter a list. A condition can use a previous decision. Each suggestion occupies one place in the results. Searching or filtering restores the usual grouping and order.

**Suggest with AI** appears when Flows from words is ready. It opens a goal field with a disclosure of what the model receives. Submitting a goal requests a short list and reasons. An empty response or an unavailable model leaves the rule-based choices visible. **Browse steps** returns to the regular search and filters. A recommendation inserts nothing until the person chooses it. This optional interaction extends the comparison above.

The Capability library and the extra filters are also local extensions. The comparison does not imply that Google provides them. The browser tests in `tests/flows.spec.ts` cover both locales, direct event selection, aliases, phone layout and compound filters.
