# Admin

The Admin console (`modules/admin/client`), against the Google Admin console. Built 2026-11-20 from the console's structure; not measured yet, because the console asks for the owner's password again before it opens ([references.md](references.md)).

## What follows the console

| Part | Google Admin console | Here |
| --- | --- | --- |
| Product bar | Product mark and name, a search box for users, groups and settings, the apps launcher, the account | The bar of the product home pages: the Admin mark and name, "Search settings", the language switch, the launcher, the account |
| Navigation | A left column: Home, then Directory, Devices, Apps (with each Google Workspace service), Security, Reporting, Billing, Account | The same sections. Under Apps an overview of the services and a page per module that declares settings; the server's own under Account. The pages Google's has that nothing here has built are kept in their place, greyed, and say which work package brings them |
| Home | Cards for the areas, each with what is under it | A card per section with its pages, how many settings each has, and the greyed ones |
| Apps › Overview | The services with their status, on or off for everyone or by unit | The services this server has: on, off on this server (`WORKSPACE_MODULES`), or coming. Turning one on or off for an organization comes with per-organization enablement |
| A service's settings | Rows of a card: the setting's name and description at the start, its value and whether it is inherited at the end; a row opens to change it, with Save and Cancel, and "Inherit" where it was overridden | The same rows, drawn from each setting's definition: a switch, a number, a list, a choice, an address or a secret. The value in effect, where it comes from, a lock and its reason, "A limit", "Takes effect when the server restarts". Change, Save, Cancel, and "Use the inherited value" |
| Organizational units | A column to choose which unit the settings are for | Not there: until W4 there is one organization. Installations come with W10 |

## What differs

- The server's own settings are shown with the variable that sets them and cannot be changed here; the console has no such part, since Google runs its own servers.
- A save names the version it read. When someone saved in between, the row says so and offers to reload, rather than overwriting.
- A secret is shown as set or not set, never as its value.

## To measure

Row height and padding, the navigation's widths and the active entry's shape, the card's border and radius, the edit state of a row, the search results page. Captured in the owner's Chrome, with the owner typing the password.
