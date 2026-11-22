# Client core

What every client is built from: the API client, the contribution points, the shell, the editor shell, the interface components and the texts.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, U1, U2, W10, K2, G3, G5, V1 (`VoiceInput`, [design](../../docs/design/voice-input.md)), PE1 (`PeoplePicker`, `PersonCard`, [decision 0030](../../docs/decisions/0030-people-and-mentions.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | MOD-02, EXT-02, EXT-04, COP-03, GLB-019, GLB-026, GLB-044 to GLB-046 |
| Read first | [Architecture, sections 13 and 18](../../docs/architecture.md#18-the-default-client), [The default client](../../docs/ui/README.md) |
| Depends on | `platform/core` |
| Today | `platform/client-core/src/`. Every app's page starts with the product bar (`home/ProductBar.tsx`); an app that is planned gets the page that says what is coming (`home/PlannedApp.tsx`) and is greyed in the launcher. The form factor (`formFactor.ts`) picks each app's, kind's and editor's part for phones, and the editor shell keeps one row on a phone; `admin.ts` is where modules register their Admin pages, and `capabilities.ts` how a page calls a capability. With accounts, the account menu names the organization one works in, switches to another and answers invitations, and `NoOrganization.tsx` is the page of someone signed in who belongs to none. Files on a workspace server carry the person's role and capabilities (`model.ts`: `can`, `isMine`); `sharing/ShareDialog.tsx` is Google's Share dialog, loaded when first opened, and the editor shell keeps someone who may not edit from saving and says so with a View only pill (W5). On a workspace server the page keeps one live channel (`live.ts`, the connection in `live/channel.ts` loaded with the first listener, K2): the frame reads the catalog again when `files.file.*` arrives, so Drive's lists and the editor shell follow what others change; without a server the tabs of a browser tell each other through a `BroadcastChannel`. People (PE1, [decision 0030](../../docs/decisions/0030-people-and-mentions.md)): `people/` holds the directory as the page asks it, `PeoplePicker` for choosing people without text, `MentionMenu` and `mentionQueryAt` for @ in any text, including a canvas editor whose keys it takes while open, and `PersonName`, which opens the person card on hover and focus with the actions whose apps are here and on; the Share dialog, Admin's Users and Groups and the editors' comments use them. The launcher offers Admin to a group's administrators too (W16), and a module marks the Admin pages it offers them (`groupAdministrators`). |

## Owns

- App manifests, file kinds, routing, the launcher, the account menu, dialogs
- The editor shell: title bar, menus, toolbar, save state
- Contribution points: navigation, file menu, resource type, opener, context provider
- The shared people picker with its @ for any text input, and the person card, which every app uses instead of its own
- The storage facade and the API client
- The live channel in the page: `connectLive`, `liveChannel` and `useLiveEvents`

## Offers to others

- The public client SDK that apps and modules' client packages build on

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes a package with the same behavior | done |
| W5 | Shows and hides by the capabilities that come with each file | planned |
| U1 | Shared shell and product home styles read the interface tokens; the editor theme adapter reads the same ramps | in progress |
| U2 | What an interface pack is built against: `InterfacePack`, the command catalog, the frames' places, the list of the components' class names | planned |
| W10 | Entry points for an embedded file picker and editor (AT-02) | planned |
| K2 | The live channel: `connectLive()` with reconnecting, a growing pause and resuming after the last event; `useLiveEvents(types, handler, onReset)`; Drive's lists and the editor shell refresh on `files.file.*` | done |
| C1 | The context provider contribution point | planned |
| G3 | Texts as message ids from the module catalogs; the language chosen from the resolved context, not the browser | message ids done (G3.1, `src/i18n`); the language still comes from the browser until G2 |
| G5 | Logical direction, isolation of mixed text, IME composition, lengths in graphemes, the bundled fonts (GAT-23, GAT-24) | planned |
| PE1 | `PeoplePicker`, the @ behavior (`MentionMenu`, `mentionQueryAt`) and the person card (`PersonName`), after Google's people suggestions, @ menu and hover card; the Share dialog finds people through them | done; measures from Google's screens still to take ([docs/ui/people.md](../../docs/ui/people.md)) |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Knows no app and no module
- The first script carries manifests only; the size check guards it
- Never imports the Univer SDK
