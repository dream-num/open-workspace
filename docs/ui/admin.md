# Admin

The Admin console (`modules/admin/client`), against the Google Admin console. Built 2026-11-20 from the console's structure, the organization's pages 2026-11-21; the console itself was measured on 2026-11-23 in the owner's Business Plus test organization ([below](#measured-on-2026-11-23)).

The existing Open Workspace Admin pages remain the design reference for implementation. The measurements below document the comparison with Google.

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

The workspace's AI model settings were built with A1 on 2026-11-22. The [Business Plus comparison](#account-and-generative-ai) covers Google's organization settings for Gemini. The workspace's provider-connection dialog and usage controls have their own design.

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

## Measured on 2026-11-23

Read in the Business Plus test organization at a viewport of 1440×747 (window 1440×900). The console mixes two generations of Google's styles: the shell, Manage shared drives and the newer pages use Google Sans with the Material 3 colors; most settings pages, Users and Groups still use Roboto with the older Material colors. Both are recorded, since both are what an administrator sees.

### Shell

| Part | Google |
| --- | --- |
| Bar | 64px, white (not `#f8fafd`); a 48px round menu button, the Admin mark and name; a search 722×48 at (266, 8) on `#f5f5f5`, radius 28px, 16px type in `#444746`, which also asks Gemini; on the right Alerts, Tasks and Help as 48px buttons, then Gemini, the launcher and the account as 40px buttons |
| Navigation | A white column 266px wide with 16px at the top. Entries 256×40, flat on the left and rounded on the right (radius 0 20px 20px 0); the current entry on `#e8f0fe` with a 500 14px/20px Roboto `#3367d6` label; others 400 14px/20px `#424242`. Top level: Home, Directory, Chrome browser, Devices, Apps, Generative AI, Billing, Account, then "Show more" as an outlined 205×36 button, radius 20px, 1px `#dadce0`. A section opens in place: Apps › Overview, Google Workspace › Service status and one entry per service, each a 28px link indented to x 88; Directory › Users, Guests, Groups, Target audiences, Organizational units, Buildings and resources, Directory settings, External directories, Unmanaged users; Generative AI › Gemini app, Gemini Enterprise, Gemini in Workspace, Gemini Notebook, Gemini reports; Account › Account settings, Admin roles, Domains. Footer links 12px/16px `#3367d6` and "Send feedback" |
| Page | A breadcrumb strip of 48px ("Apps › Google Workspace › Settings for Drive and Docs › Sharing settings"); content on white; promotional banners that can be dismissed |
| Home | The organization's name 24px/32px; an onboarding block 800px wide on `#f8fafd`, radius 12px, holding a white card (radius 18px, 1px `#e1e3e1` at 80%, a shadow) of 64px rows with a bottom line; "Start setup" as a 500 14px `#3367d6` link |

### A service's settings

| Part | Google |
| --- | --- |
| Service status | A table card: "Showing status for apps in all organizational units" and "ADD SERVICES" (500 14px uppercase `#3367d6`); header row 49px on `#f5f5f5` with 500 12px `#616161` labels; rows 49px, 13px Roboto at 87% black, a 1px `#e0e0e0` line, hover `#eeeeee`; columns: a 20px checkbox (radius 3px), Services with the product icon, Service Status ("ON for everyone" in green), Actions; footer "Rows per page: 50 ▾" and "Page 1 of 1" |
| Left card | 270px, white, radius 2px, a shadow: the product's 48px icon and name in 24px; "Status / ON for everyone"; then Users ▾, Groups ▾ and Organizational Units ▴ with a search and the tree, to choose what the settings apply to |
| Settings page | A 64px information strip (1px `#e0e0e0`, padding 16px 24px); "Showing settings for users in <organization>" 62px, 17px; then cards 833px wide, white, radius 2px, a shadow, 8px apart. Closed, a card shows its title in 18px Roboto `#444746` and a 14px description at 54% black, or the value itself (Service status: "ON for everyone" at the end) |
| An open card | A 48px header on `#fafafa` with a 1px `#e0e0e0` line and a collapse chevron; rows with the name in 500 14px at 87% black and "Applied at '<organization>'" 12px at 54% under it in a left column, and in a second column from +232 each setting's name 14px/22.4px at 54% with its value 14px/22.4px `#212121` under it; a hovered row turns `#f5f5f5` and shows a 48px round pencil at the end |
| Editing a row | The row lifts into a white panel 857px wide (12px wider than the card) with a shadow: the setting's title 500 16px/24px `#212121`, a 14px/20px hint in `#424242`, radio options with 48px targets and 14px/22px labels, nested checkboxes indented under the option they belong to; at the bottom CANCEL and SAVE as flat 88×36 buttons, radius 3px, 500 14px, SAVE greyed until something changes |

### Shared drives in the console, measured on 2026-11-23

Reached from a "Manage shared drives" card on Drive and Docs ("Manage membership of all shared drives"), at `/ac/list/shareddrives`, in the newer style.

| Part | Google | This application |
| --- | --- | --- |
| Units | A 321×585 panel on `#f0f4f9`, radius 12px: the product's name 20px with its icon; "Organizational Units" with the radios All / Selected; a pill search; a "Single select \| Multi select" segmented button; the unit tree; "MANAGE ORGANIZATIONAL UNITS" at the bottom | No units ([decision 0020](../decisions/0020-organizations.md)) |
| Heading | "Manage shared drives" 24px/32px `#1f1f1f`; under it 16px/24px `#444746` "Showing shared drives from all organizational units"; "Add filter ▾" as a 500 14px `#0b57d0` text button | The same heading; a name filter and the "no managers" filter |
| Filters | A list 232px wide, options 48px, padding 8px 16px, hover `#f0f4f9`: a search, Status, No members, No managers, Shared drive name, Date created | Name and no managers |
| Table | An outlined container, 1px `#c4c7c5`, radius 4px; header cells 56px, 500 14px/20px `#444746` on white with a 1px `#c4c7c5` line, padding 0 16px; rows 52px, 14px/20px `#1f1f1f`. Columns: checkbox, Name (with the shared drive icon), Organizational unit, Status, Organizational unit path, Creation time ("7m ago"), Creator, Storage used, Storage used percentage, Storage limit (?), Item cap (?), Shared drive ID with a copy button, and "Manage columns"; each row ends in an "Actions ▾" tonal button 104×40, radius 20px. Footer 53px: "Rows per page [20 ▾]", "1–1 of 1" and first, previous, next and last | Name, members, managers, settings and locks; inactive memberships listed separately |
| Actions | A 201px menu, radius 4px, 48px rows: Manage members, Settings, then Change organizational unit, Delete, Restore | Members, settings with locks, delete and restore |
| Members and settings | Manage members opens the same dialog as Drive's ([drive.md](drive.md#shared-drives-in-google-workspace-measured-on-2026-11-23)). Settings opens "Shared drive settings" with, above the managers' own settings, "Allow managers to modify shared drive settings", which is Google's lock: one switch for the whole drive, not one per setting and with no reason. Under "outside the organization" a note says it only applies where the unit's sharing settings allow it, with a link to them | A lock per setting, with its reason |

### Directory

| Part | Google |
| --- | --- |
| Users | The units card on the left (270px, white, radius 3px, 1px at 12% black): "All organizations", radios for all or selected units, a pill search, single or multi select, the tree. The table card 841px: a 56px strip on `#f5f5f5` with "Users \| Showing users from all organizational units" and the text actions "Add new user", "Download users", "More options ▾" in 14px `#3367d6`; "+ Add a filter" in a 56px bar; header row 49px on `#f5f5f5`; columns checkbox, Name ↑, Email, Status, Last sign in and a column picker; rows 49px with a 36px round picture, the name as a `#3367d6` link, the status 13px at 54% ("Active (Added recently)"), the last sign-in ("About an hour ago", "Hasn't signed in"); footer "Rows per page: 20 ▾" and "Page 1 of 1" |
| Groups | A security-groups information strip; the card "Groups  Showing all groups" with "Create group" and "Inspect groups"; "+ Add a filter"; columns Group name ↑, Group ID, Members, Access type; an empty state with an illustration and "CREATE A GROUP" |
| Create group | A full page over the console: a 72px `#3367d6` bar with × and the title in white; a 48px white stepper with a shadow ("1 Group information — 2 Group settings", 24px numbered circles, a finished step `#3367d6` with a check); the page `#eeeeee`; a 1024px white card, radius 4px, 1px `#dfe1e5`. Step 1: underlined fields for name, address (with "@ <domain ▾>"), description and owners, labels as checkboxes (Mailing fixed on, Security). Step 2: the access type as radios Public, Team, Announcement Only, Restricted, Custom with a line that explains the choice, then a grid of who may contact the owners, view conversations, post, view members and manage members, against Owners, Managers, Members, Entire organization and External, each cell 80×36, radius 3px: fixed on `#f5f5f5` with 1px `#bdbdbd`, chosen `#e6ecfa` with 1px `#90caf9`; then joining and outside members; Previous and Create group. A last page confirms with green checks and offers Add members, See group details, Create another group and Done |
| A group | A left card with the name 20px and its address, then uppercase text actions Rename group, Add members, Bulk upload members, Access settings, Inspect group, Delete group, and "Group labels" as chips ("Access type: Public", "Mailing"). On the right tabs "Direct members" and "Direct and indirect members" (uppercase, a 2px underline) over a Members card: "No members added · Add members · Upload members · Download members", "+ Add a filter", columns Member, Member ID, Role, Type |
| Add members | A dialog 520×498, radius 2px, a shadow, with a 72px `#3367d6` header "Add members to <group>" in white; a note on the default email delivery; "Find a user or group" as an underlined field with suggestions (picture, name, address); "Advanced" at the start of the footer, CANCEL and ADD TO GROUP at the end; a snackbar says the change may take time to show |

### Account and Generative AI

| Part | Google |
| --- | --- |
| Account settings | The same settings page: Profile (name, customer ID, primary admin), Preferences (release track for new features and products, email options), Smart features, Account management. Profile opens into Profile info, Contact info, Support message and "Language and timezone": the organization's language as one select list of every language, and its time zone as a country then a zone ([settings.md](settings.md)) |
| Gemini in Workspace | The settings page with a 24px title and subtitle, a blue information strip, then cards: which apps Workspace Intelligence may read (Calendar, Drive and Docs, Gmail, Chat, Tasks, each On or Off), beta features, conversation history and its deletion, notifications when people reach feature limits |

What differs here is in "What differs" above and in each table's last column. The console's own conventions that this application does not follow on purpose: organizational units, and a settings page per service reached from a list of services rather than one page per module.

## Group administrators

W16 uses the Directory › Groups list, role controls, settings rows, preview and history from the existing Admin design. An organization administrator can grant or revoke a group assignment. A delegated administrator sees one Directory destination and the groups assigned to them. The editor shows the value in effect, its source and a lock reason when the organization fixed it.

Chromium acceptance on SQLite and PostgreSQL exercised the English and Simplified Chinese interface at 1440 × 900. At 390 × 844 the delegated navigation moves above the group settings, and the editor and history use one column. The mobile test opens the preview and history, checks the organization lock, and allows at most one pixel between the viewport and the measured document and content widths. This comparison uses the existing Google Admin design reference.
