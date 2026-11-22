# Admin

The Admin console (`modules/admin/client`), against the Google Admin console. Built 2026-11-20 from the console's structure, the organization's pages 2026-11-21; not measured yet, because the console asks for the owner's password again before it opens ([references.md](references.md)).

## What follows the console

| Part | Google Admin console | Here |
| --- | --- | --- |
| Product bar | Product mark and name, a search box for users, groups and settings, the apps launcher, the account | The bar of the product home pages: the Admin mark and name, "Search settings", the language switch, the launcher, the account |
| Navigation | A left column: Home, then Directory, Devices, Apps (with each Google Workspace service), Security, Reporting, Billing, Account | The same sections. Under Apps an overview of the services and a page per module that declares settings; the server's own under Account. The pages Google's has that nothing here has built are kept in their place, greyed, and say which work package brings them |
| Home | Cards for the areas, each with what is under it | A card per section with its pages, how many settings each has, and the greyed ones |
| Apps › Overview | The services with their status, on or off for everyone or by unit | The services this server has: on, off on this server (`WORKSPACE_MODULES`), or coming; and for the organization a switch with "On for everyone" or "Off for everyone". The services every other stands on (Accounts, Organizations, Permissions, Admin, Drive) have their switch on and disabled, with the reason. There are no units, so a service is on or off for the whole organization |
| A service's settings | Rows of a card: the setting's name and description at the start, its value and whether it is inherited at the end; a row opens to change it, with Save and Cancel, and "Inherit" where it was overridden | The same rows, drawn from each setting's definition: a switch, a number, a list, a choice, an address or a secret. The value in effect, where it comes from, a lock and its reason, "A limit", "Takes effect when the server restarts". Change, Save, Cancel, and "Use the inherited value" |
| Organizational units | A column to choose which unit the settings are for | Not there, and not planned: an organization's people are gathered in groups, which is what directories carry ([decision 0020](../decisions/0020-organizations.md)). Installations come with W10 |
| Directory › Users | A table of users with name, email, status and last sign-in; "Add new user" and "Invite new user"; a user's page with reset, rename, suspend and delete | A table with name, email, role, status and when they joined; "Invite new user" asks for an address and a role. A row changes the role, suspends or reactivates, and removes after asking. Invitations not yet taken up are listed under it, with Revoke. Nobody is added with a password: people sign in with the deployment's provider |
| Directory › Groups | A table of groups with name, email and member count; "Create group"; a group's page with its members | The same table and button; a group's page lists its people and groups, adds one of either, removes, edits and deletes |
| Account › Account settings | The organization's profile: name, contact, language, preferences | The organization's name, and who joins it without an invitation: only invited people, also people at its verified domains, or everyone the deployment lets sign in, which only the deployment's administrators can choose |
| Account › Admin roles | The roles, built-in and custom, with their privileges and who is assigned | The four roles with what each can do and who holds owner and administrator. Roles given to groups and roles of one's own are not there |
| Account › Domains | Manage domains: the primary domain, secondary domains and aliases, each with its verification state | The organization's domains, each with its state and the TXT record that verifies it; Add, Verify, Remove |
| Apps › Files | Not one page: Drive's investigation tool finds files and changes their sharing, and Drive and Docs › Transfer ownership hands a person's files over | One page after the console's tables: a search by name and owner, then a file's page with what it is and where, who has access with Remove, each setting with its value, who set it and a lock with its reason, and Transfer ownership. Nothing opens the file |
| Apps › Mail | Gmail's settings, and Google's own mail service behind them | Planned (E1 to E5): not configured, with a local test, connecting a Stalwart instance or the deployment guide; once connected, the instance's state and domains, testing it, personal and shared mailboxes with their members and rights, delivery search per recipient, and the organization's Gmail, Microsoft 365 and IMAP with SMTP providers ([requirements](../requirements-mail.md)) |
| Apps › Sites | Google Sites' settings: who can create and edit sites, and sharing outside the organization | Planned (S1, S4): who may create and publish Sites and whether programs may publish them; and the company home, which Google does not have: its Site, name, logo, theme, navigation, audience, publishers and whether people land on it, in the console's rows of settings, with the Site's own page as Apps › Files has one ([design/sites.md](../design/sites.md#3-the-company-home)) |
| Reporting › Audit and investigation | A log of events by application, with filters by date, user and event, and conditions | The organization's audit log, newest first: when, who (or the workspace itself), the action's id, the way in (the page, the API, MCP, a flow or task) and the outcome. Filtered by action and outcome; "Show more" pages on |
| Reporting › Tasks | Not there: Google runs its own queues | The organization's tasks with their state, place in line, what they wait for, who asked, the attempts and the last error, with Cancel and Try again; for the deployment's administrators the queues with their limits and whether one rests. It reads again every five seconds |
| Account › Organizations | Not there: a Google account is one organization | For the deployment's administrators only: every organization of the deployment, how many people each has, "Create organization" with an owner to invite, and a way to work in it |

## AI models

Built 2026-11-22 with A1 from the console's structure and its pages already recorded above; not measured, and not yet put beside the console's own generative AI settings, which the lead captures in the owner's browser ([references.md](references.md)).

| Part | Google Admin console | Here |
| --- | --- | --- |
| Where | Apps › Google Workspace › Gemini (generative AI), and a service's settings rows for its AI features | Apps › AI models, one page after the services' settings |
| Layout | A service's page: settings as rows of a card, a row opening to change it | Tabs under the heading, 48 px high with a 3 px underline on the chosen one: Connections, Models, Uses, Policies, Usage. Tables on the console's card (`ad-table`), switches and buttons of the console's rows |
| Connections | Not there: Google runs its own models | A table with the name and address, the provider, the region, whether data leaves the company, whether a key is set, and the last test (working with its count of models, or the reason it failed); Add connection opens a dialog with the provider, name, address, key and region, and "Runs on our own machines"; each row has Test, Edit and Remove |
| Models | Not there | A table with what each model can do as chips, its price per million tokens, whether its data leaves the company, a switch, and Edit for capabilities and price |
| Uses | A switch per AI feature of a service, on or off for the organization | Defaults by kind at the top (a choice of model per kind), then a table per module: the use with its description, id and kind, its model ("Default for its kind" or one chosen), its fallbacks in order with Add and remove, its status with the reason when it cannot run, and its switch |
| Policies | Who may use Gemini, by unit | Greyed: policies and budgets come with A2 |
| Usage | Reports › Apps usage, with Gemini's own counts | Every call newest first: when, use, who, model and connection, tokens in and out, the estimated cost, the time and the outcome with its reason; a filter by outcome and Show more |

## Manage shared drives (W15)

The [Google Workspace administrator guide](https://knowledge.workspace.google.com/admin/drive/manage-shared-drives-as-an-admin) documents the path through Apps › Google Workspace › Drive and Docs › Manage shared drives. The list filters by name and can find Drives with no managers. Each Drive has a members view with role changes and removal, and a settings view with sharing restrictions and an option to lock them against Drive managers.

Open Workspace's Apps › Manage shared drives page uses the Admin console's existing table and settings controls. The list can show archived Drives alongside active ones, with the same recovery workflow. The recovery scenario starts with the filter for Drives without managers, opens the members view, and appoints a manager without opening a file. Administrators can remove inactive memberships while guest policy or organization membership blocks access. The settings view covers the ceilings and locks listed in [Drive's design](../../modules/drive/DESIGN.md#team-drive-roles-w15).

The owner chose the existing Open Workspace Admin pages as the visual reference for this screen. The interactions follow the public Google guide. The workspace implementation was checked on 2026-11-22 in the light theme at 1440×900 and 390×844. At the narrower width, the Settings rows stack the lock controls below each label and checkbox, fitting within their 241px container. The members table scrolls within its container when needed.

## Developer tools (X5)

Admin › Security › Developer tools uses the existing Admin navigation and tables. The capability catalog shows the server's descriptions, schemas, channel availability and reasons a capability is unavailable. Administrators can inspect the organization's subscriptions and their delivery attempts, pause or resume a subscription, and send a test delivery.

The event catalog opens each registered JSON schema in its row. Under Apps and grants, an app link opens its grants, each with the person, scopes and dates. The confirmation names the app and person before revoking access. Chromium at 1440×900 and 390×844 exercised the existing Admin layout. At 390px wide, the grant confirmation fits without expanding the document beyond the viewport. The mobile journey also opens the event and app lists in Simplified Chinese. The design uses the existing Google Admin console reference for API controls.

Issue #68 also names the Google Cloud console’s API Library for the catalog layout. Its live list has not yet been measured at 1440×900 or 390×844. The authorized Chrome session was unavailable on 2026-11-22. Capture the computed spacing, radii, colors, typography and line heights at both sizes in that session, then compare the two catalog layouts. The measurements above describe the Open Workspace pages.

## What differs

- The server's own settings are shown with the variable that sets them and cannot be changed here; the console has no such part, since Google runs its own servers.
- A save names the version it read. When someone saved in between, the row says so and offers to reload, rather than overwriting.
- A secret is shown as set or not set, never as its value. So is a connection's key in AI models.
- AI models has connections, models and usage, which Google's console does not: Google runs its own models, and this workspace calls the providers and servers an administrator connects.
- The organization's pages are offered to its owners and administrators as well as the deployment's; the deployment's own settings and its organizations stay with the deployment's administrators. The server decides either way ([decision 0020](../decisions/0020-organizations.md)).

## To measure

The Overview's service status column and its switch against the console's "Service status", row height and padding, the navigation's widths and the active entry's shape, the card's border and radius, the edit state of a row, the search results page, the Users and Groups tables and their dialogs. Captured in the owner's Chrome, with the owner typing the password.

AI models against the console's Generative AI settings: the tab bar, the tables, the dialog that adds a connection, a settings row opened. Left to the lead, who captures the console in the owner's browser.


## Group administrators

W16 uses the Directory › Groups list, role controls, settings rows, preview and history from the existing Admin design. An organization administrator can grant or revoke a group assignment. A delegated administrator sees one Directory destination and the groups assigned to them. The editor shows the value in effect, its source and a lock reason when the organization fixed it.

Chromium acceptance on SQLite and PostgreSQL exercised the English and Simplified Chinese interface at 1440 × 900. At 390 × 844 the delegated navigation moves above the group settings, and the editor and history use one column. The mobile test opens the preview and history, checks the organization lock, and allows at most one pixel between the viewport and the measured document and content widths. This comparison uses the existing Google Admin design reference.
