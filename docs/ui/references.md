# Which Google product each part follows

The default client is a replica of Google Workspace, screen by screen. This page names, for every part with an interface, the Google product it follows, and says how a screen is replicated. It is the rule behind item 4 of "Done means" in the [repository guide](../../AGENTS.md#done-means).

## How a screen is replicated

1. **Capture the whole screen of the Google product**, signed in, at 1440×900 and at 390×844, in the light theme, with the states that matter: empty, filled, a menu open, a dialog open, hover and focus.
2. **Measure, do not estimate.** Sizes, spacing, radii, colors, fonts and line heights are read from the live page's computed styles and written into the part's page under `docs/ui/`, with the date and the window width.
3. **Build, then put the two side by side** at the same size, and repeat until the differences are the ones that are written down.
4. **Write down what differs and why.** What the SDK or the platform cannot do is shown disabled with the reason, never imitated and never left out silently.
5. **Do not copy what is Google's own**: its logos, product marks, illustrations and the texts of its help. Layout, measures and behavior are followed; marks are drawn for this project.
6. **Screenshots are working material.** They are compared and then discarded, and are not committed. What stays in the repository is the measures and the list of differences.
7. **Ask before opening a person's account.** A screen of Gmail, Chat, Calendar or the Admin console shows private content. It is captured only with the owner's permission, and nothing is changed there. On 2026-11-20 the owner of the project allowed captures in the account signed in to their Chrome. The same day the owner allowed that browser to be used for comparing with any Google Workspace product. What a capture shows of that account's content is not written into any document: only layout and measures are.

## Parts and their references

| Part | Follows | State |
| --- | --- | --- |
| [`platform/client-core`](../../platform/client-core/DESIGN.md) | The shell follows Google Workspace: the header with search, the launcher of nine dots and the account picture, measured on Google Drive. The editor shell follows Google's editors. Recorded in `docs/ui/editor.md` and `docs/ui/home.md`. | Measured |
| [`modules/identity`](../../modules/identity/DESIGN.md) | The sign-in page and the account menu follow Google's: the account chooser and the password step, and the panel under the account picture. | Google's sign-in pages are measured and compared in [sign-in.md](sign-in.md); the account menu is measured |
| [`modules/organization`](../../modules/organization/DESIGN.md) | The members and groups pages in Admin follow the Users and Groups pages of the Google Admin console. | Not measured: the interface is not built |
| [`modules/admin`](../../modules/admin/DESIGN.md) | Follows the Google Admin console: the left navigation, the cards of the home page, the rows of a service's settings ([admin.md](admin.md)) | Built from the console's structure; not measured: the console asks for the password again before it opens, which only the owner types |
| [`modules/automation`](../../modules/automation/DESIGN.md) | The Flows app follows Google Workspace Studio: its button beside Gemini's, Discover, Flows, Skills and Approvals, a starter at the top, steps below it as cards, a panel to configure the selected step, a box to describe the flow in words; the cards are drawn as a flowchart with branches side by side ([decision 0034](../decisions/0034-flows.md)). | Measured on 2026-11-23 in the Plus test organization: Discover, Flows, the editor and Activity ([flows.md](flows.md)) |
| [`modules/drive`](../../modules/drive/DESIGN.md) | Follows Google Drive, measured: the side column, the list and grid, the file menu, the viewer. The Share dialog follows Google Drive's; its permission settings go beyond Google's on purpose. See `docs/ui/drive.md`. | Measured, and Google's Share dialog is recorded in [drive.md](drive.md#the-share-dialog-as-google-has-it). Not the viewer: opening a file there records a visit |
| [`modules/office`](../../modules/office/DESIGN.md) | Follows Google Docs, Sheets and Slides entry by entry, measured; what the SDK cannot do is disabled with the reason. See `docs/ui/editor.md` and `docs/ui/menus/`. | Measured |
| [`modules/copilot`](../../modules/copilot/DESIGN.md) | Follows the Gemini side panel of Google Workspace: the button in the header, the panel on the right, suggestions, the conversation with its steps shown. To be measured when built. | Built (C1). Gemini's page in Drive is measured in [copilot.md](copilot.md), with what Copilot takes from it; the side panel in the editors is not measured, and its width is chosen until it is |
| [`modules/sites`](../../modules/sites/DESIGN.md) | The list of sites and the publish dialog follow Google Sites. The pages themselves are whatever the agent writes. | Google Sites' start page is measured in [sites.md](sites.md) |
| [`modules/chat`](../../modules/chat/DESIGN.md) | Follows Google Chat: the list of conversations on the left, the conversation in the middle, the composer, threads, the unread marks in the launcher. | The home page is measured in [chat.md](chat.md); an open conversation is not |
| [`modules/meet`](../../modules/meet/DESIGN.md) | Follows Google Meet: the lobby before joining, the grid of people, the bar of controls at the bottom, the side panel for people and chat. | The home page is measured in [meet.md](meet.md); the lobby and the call are not |
| [`modules/mail`](../../modules/mail/DESIGN.md) | Follows Gmail: the side column of labels, the list of threads, the reading pane, the composer. | Measured in [mail.md](mail.md): the inbox, a conversation and the composer |
| [`modules/contacts`](../../modules/contacts/DESIGN.md) | Follows Google Contacts: the list, the detail pane, the merge suggestions. | The list is measured in [contacts.md](contacts.md) |
| [`modules/calendar`](../../modules/calendar/DESIGN.md) | Follows Google Calendar: the week grid, the small month on the left, the event dialog. | The week and the event dialog are measured in [calendar.md](calendar.md) |
| [`modules/notifications`](../../modules/notifications/DESIGN.md) | The bell follows the round buttons of Google's header; its panel the notification panels of the Admin and Cloud consoles; desktop notifications Gmail's; the phones the devices of a Google account. | Built on the header's measured values; the panel is not measured ([notifications.md](notifications.md)) |
| [`modules/media`](../../modules/media/DESIGN.md) | The video editor follows Google Vids; the image editor follows the editor of Google Photos. | Not measured: the interface is not built |

Smart tables, the whiteboard and the PDF editor have no Google product to follow. They follow the common layout of such products and the SDK's own interface, as [README.md](README.md) says.
