# Connect an AI assistant

The person's page for connecting an AI assistant (X7, AGF-016), in the account menu beside Language and region. It
follows Google Account's "Your connections to third-party apps & services" (myaccount.google.com › Security): a
centered title and lead, then cards, each a heading with an icon and a line under it, and rows divided by a rule.

| | Google Account | Open Workspace |
| --- | --- | --- |
| Where | Account menu › Manage your Google Account › Security › Your connections to third-party apps & services | Account menu › Connect an AI assistant (`#/connect`) |
| Header | The account's own header | The product bar every app page has (`ProductBar`) |
| Title and lead | Centered | Centered, 28/36 px Google Sans; the lead 16/24 px in the muted color, at most 576 px wide |
| Column | One column of cards | At most 720 px, cards with a 1 px outline-variant border and an 8 px radius, 24 px between them |
| Card heading | Icon, title and a line | A 24 px icon in the primary color, a 22/28 px title and a 14/20 px line, 24 px padding |
| Rows | Divided by a rule | 16 × 24 px padding, a 1 px rule above each, a 14/20 px medium label |
| An app with access | Its name, what it may do, since when, a way to remove it | The same, from `identity.app.list`, with Remove access (`identity.app.revoke`) |

Cards, in order:

1. **With MCP**: the address to give the assistant, with Copy; the tools it lists, the core ones (the default, written
   as the bare address) or every tool (`?toolsets=all`); how it signs in: once, on this workspace's consent page,
   with the scopes listed (read, write, and administer for an administrator), or, in a workspace of one's own, not at
   all, on this computer only.
2. **With the command line**: the published install command, greyed with the reason (the command line is not on the
   public registry yet), the command that works from a copy of the repository, and `skills get core`.
3. **Apps with access**: the apps the person gave access, as the account menu's dialog lists them; in a workspace of
   one's own, that no app holds a token.

## What differs

- Google lists apps a person connected; it gives no address or command, since Google's assistants are its own. The
  address, the tools and the command line are this workspace's.
- The published install command is shown disabled with its reason, never as if it worked.

## To measure

Google Account's connections page at 1440×900 and 390×844: the column's width, the cards' border, radius and padding,
the title and lead, a row of an app. The values above are the Material 3 tokens the shell already uses, not measures
of Google's page; the page was not captured, since it shows the owner's own connections.
