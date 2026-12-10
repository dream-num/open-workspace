# Which Google product each part follows

The default client is a replica of Google Workspace, screen by screen. This page names, for every part with an interface, the Google product it follows, and says how a screen is replicated. It is the rule behind item 4 of "Done means" in the [repository guide](../../AGENTS.md#done-means).

## How a screen is replicated

1. **Capture the whole screen of the Google product**, signed in, at 1440×900, in the light theme, with the states that matter: empty, filled, a menu open, a dialog open, hover and focus. At 390×844 the layout follows the design standard, the interface pack's tokens and Material Design 3 for compact windows, and is held by the end-to-end tests at that size; Google's page is compared where Google serves one to a phone browser ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md), [the list](#what-google-serves-to-a-phone-browser)).
2. **Measure, do not estimate.** Sizes, spacing, radii, colors, fonts and line heights are read from the live page's computed styles and written into the part's page under `docs/ui/`, with the date and the window width.
3. **Build, then put the two side by side** at the same size, and repeat until the differences are the ones that are written down.
4. **Write down what differs and why.** What the SDK or the platform cannot do is shown disabled with the reason, never imitated and never left out silently.
5. **Do not copy what is Google's own**: its logos, product marks, illustrations and the texts of its help. Layout, measures and behavior are followed; marks are drawn for this project.
6. **Screenshots are working material.** They are compared and then discarded, and are not committed. What stays in the repository is the measures and the list of differences.
7. **Ask before opening a person's account.** A screen of Gmail, Chat, Calendar or the Admin console shows private content. It is captured only with the owner's permission, and nothing is changed there. On 2026-11-20 the owner of the project allowed captures in the account signed in to their Chrome. The same day the owner allowed that browser to be used for comparing with any Google Workspace product. What a capture shows of that account's content is not written into any document: only layout and measures are. On 2026-11-23 the owner opened a Google Workspace Business Plus test organization in the same Chrome, allowed its Admin console to be captured, and allowed test content to be created there (a shared drive, a group, files) so that every screen can be captured filled; replicating follows the Plus edition.

## Parts and their references

| Part | Follows | State |
| --- | --- | --- |
| [`platform/client-core`](../../platform/client-core/DESIGN.md) | The shell follows Google Workspace: the header with search, the launcher of nine dots and the account picture, measured on Google Drive. The editor shell follows Google's editors. Recorded in `docs/ui/editor.md` and `docs/ui/home.md`. | Measured |
| [`modules/identity`](../../modules/identity/DESIGN.md) | The sign-in page and the account menu follow Google's: the account chooser and the password step, and the panel under the account picture. | Google's sign-in pages are measured and compared in [sign-in.md](sign-in.md); the account menu is measured |
| [`modules/organization`](../../modules/organization/DESIGN.md) | Users and Groups in Google Admin provide the comparison for the organization directory. | The Business Plus desktop [directory measurements](admin.md#directory) cover the user list, group creation and membership. What Google Groups offers its members is in [groups.md](groups.md), as a reference only. |
| [`modules/admin`](../../modules/admin/DESIGN.md) | The existing Open Workspace Admin pages are the design reference, including **Admin › Account › Start page** (HP1), following the Google Admin console's structure. | The [Google Admin comparison](admin.md#measured-on-2026-11-23) records the Business Plus console at 1440×747 in the light theme. |
| [`modules/automation`](../../modules/automation/DESIGN.md) | The Flows app follows Google Workspace Studio: its button beside Gemini's, Discover, Flows, Skills and Approvals, a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words; the cards are drawn as a flowchart with branches side by side ([decision 0034](../decisions/0034-flows.md)). | Measured on 2026-11-23 in the Plus test organization: Discover, Flows, the editor and Activity ([flows.md](flows.md)) |
| [`modules/drive`](../../modules/drive/DESIGN.md) | Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`. | Measured, and Google's Share dialog is recorded in [drive.md](drive.md#the-share-dialog-as-google-has-it). Not the viewer: opening a file there records a visit |
| [`modules/forms`](../../modules/forms/DESIGN.md) | Follows Google Forms: template gallery with miniature previews, centered 770px builder with borderless header, flush section tabs, floating right-side rail, live Theme drawer, Summary/Question/Individual responses, and MD3 Settings switches, extended with 1:1 Univer Bases smart-table binding. | Recorded in [forms.md](forms.md) at 1440×900 (light & dark) and 390×844 |
| [`modules/office`](../../modules/office/DESIGN.md) | Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`. | Measured |
| [`modules/copilot`](../../modules/copilot/DESIGN.md) | Gemini's Drive page and Docs sidebar provide the comparisons for the Copilot app and panel. | The [desktop Docs measurement](copilot.md#gemini-in-docs-measured-on-2026-11-23) covers the open panel, composer and conversation. Narrow Docs, Sheets and Slides panels, history and settings still need a live comparison. |
| [`modules/sites`](../../modules/sites/DESIGN.md) | The list of sites and the publish dialog follow Google Sites. The pages themselves are whatever the agent writes. | Google Sites' start page is measured in [sites.md](sites.md) |
| [`modules/chat`](../../modules/chat/DESIGN.md) | Follows Google Chat: the list of conversations on the left, the conversation in the middle, the composer, threads, the unread marks in the launcher, workspace link and file cards, the message hover toolbar and More menu, and conversation list previews (LK3, LK5). Extensions marked in [chat.md](chat.md): owner access chip on cards, Translate, Mark as a decision, and recall mode. | [Chat measurements](chat.md) cover Home and a populated desktop space, its thread and composer. Link/file cards, hover toolbar, More menu, direct messages, a second member’s unread state and the narrow layout are measured in the threadin.io test workspace |
| [`modules/meet`](../../modules/meet/DESIGN.md) | Follows Google Meet: the lobby before joining, the grid of people, the bar of controls at the bottom, the side panel for people and chat. Follow-along of a live presented file with each follower's own rights (MP1) follows Microsoft Teams' PowerPoint Live, since Google Meet has none. | The home page is measured in [meet.md](meet.md); the lobby and the call are not |
| [`modules/mail`](../../modules/mail/DESIGN.md) | Follows Gmail: the side column of labels, the list of threads, the reading pane, the composer. | Measured in [mail.md](mail.md): the inbox, a conversation and the composer |
| [`modules/contacts`](../../modules/contacts/DESIGN.md) | Follows Google Contacts: the list, the detail pane, the merge suggestions. | The list, a contact, creating and editing, merging, import and export, labels, Other contacts and Trash are in [contacts.md](contacts.md) |
| [`modules/calendar`](../../modules/calendar/DESIGN.md) | Follows Google Calendar: the week grid, the small month on the left, the event dialog. | The week and the event dialog are measured in [calendar.md](calendar.md) |
| [`modules/notifications`](../../modules/notifications/DESIGN.md) | The bell follows the round buttons of Google's header; its panel the notification panels of the Admin and Cloud consoles; desktop notifications Gmail's; the phones the devices of a Google account. | Built on the header's measured values; the panel is not measured ([notifications.md](notifications.md)) |
| [`modules/media`](../../modules/media/DESIGN.md) | The video editor follows Google Vids; the image editor follows Google Pics ([decision 0092](../decisions/0092-image-editor-in-phase-1.md)). | Vids measured on 2026-11-23 in Business Plus ([media.md](media.md)); Pics measured on 2026-12-10: Drive's entry, the editor's bars, the Transform mode and the menus ([media.md](media.md#the-image-editor-compared-with-google-pics)). Its prompts, object selection and version history are not measured |

The set-up pages (FR1) follow no Google product either: Google has none, and they have a look of their own ([SET-027](../requirements-first-run.md)); what they are made of is recorded in [setup.md](setup.md).

Smart tables, the whiteboard and the PDF editor have no Google product to follow. They follow the common layout of such products and the SDK's own interface, as [README.md](README.md) says.

## What Google serves to a phone browser

Read on 2026-11-24, signed in to the Plus test organization, in a browser emulating 390×844 with an Android Chrome user agent and touch (a Pixel 8). Chrome's own window cannot be narrower than 606px, which is why this width stayed open before. Not every Google product has a phone layout in a browser; many send a phone to their app. Where there is none, there is nothing at 390×844 to compare with, the part's page says so, and its phone layout follows the design standard ([decision 0062](../decisions/0062-phone-layouts-follow-the-design-standard.md)).

| Product | What a phone browser gets | Measured in |
| --- | --- | --- |
| Google Account | A phone layout | [settings.md](settings.md#google-account-on-a-phone) |
| Admin console | A phone layout with a drawer | [admin.md](admin.md#the-admin-console-on-a-phone) |
| Drive | The older mobile Drive at `/drive/mobile/`: a list or a grid, a drawer, details and sorting; no New | [drive.md](drive.md#google-drive-on-a-phone) |
| Docs, Sheets and Slides home | The product's marketing page (`workspace.google.com/products/…`), signed out | Nothing to measure |
| A Docs file | `…/mobilebasic`: a read-only page with a 57px bar, the title and a sheet that offers the app; no toolbar, no menus, no Gemini panel | [home.md](home.md) |
| Chat | A page that offers the app (`chat.google.com/download`) | Nothing to measure |
| Calendar, its settings, Workspace Studio | The desktop page in a 980px layout viewport, panned sideways | Nothing to measure |
| Cloud console, API Library | Asked for the password again; not read | Open |
| Meet, Sites | Did not load in the emulating browser on that day | Open |
| Gemini app | Loads with a phone layout; not measured | Open |
