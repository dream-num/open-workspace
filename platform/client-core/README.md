# Client core

What every client is built from: the API client, the contribution points, the shell, the editor shell, the interface components and the texts.

Technical design: [DESIGN.md](DESIGN.md). Implementation plan: [PLAN.md](PLAN.md).

| | |
| --- | --- |
| Work packages | W1, U1, U2, W10, K2, C1, G3, G5, V1 and V4 (`VoiceInput` and its engines on the device, [design](../../docs/design/voice-input.md)), PE1 (`PeoplePicker`, `PersonCard`, [decision 0030](../../docs/decisions/0030-people-and-mentions.md)), in the [roadmap](../../docs/roadmap.md) |
| Requirements | MOD-02, EXT-02, EXT-04, COP-03, GLB-019, GLB-026, GLB-043 to GLB-047 |
| Read first | [Architecture, sections 13 and 18](../../docs/architecture.md#18-the-default-client), [The default client](../../docs/ui/README.md) |
| Depends on | `platform/core` |
| Today | `platform/client-core/src/`. Every app's page starts with the product bar (`home/ProductBar.tsx`); an app that is planned gets the page that says what is coming (`home/PlannedApp.tsx`) and is greyed in the launcher. The form factor (`formFactor.ts`) picks each app's, kind's and editor's part for phones, and the editor shell keeps one row on a phone; `admin.ts` is where modules register their Admin pages, and `capabilities.ts` how a page calls a capability. With accounts, the account menu names the organization one works in, switches to another and answers invitations, and `NoOrganization.tsx` is the page of someone signed in who belongs to none. Files on a workspace server carry the person's role and capabilities (`model.ts`: `can`, `isMine`); `sharing/ShareDialog.tsx` is Google's Share dialog, loaded when first opened, and the editor shell keeps someone who may not edit from saving and says so with a View only pill (W5). On a workspace server the page keeps one live channel (`live.ts`, the connection in `live/channel.ts` loaded with the first listener, K2): the frame reads the catalog again when `files.file.*` arrives, so Drive's lists and the editor shell follow what others change; without a server the tabs of a browser tell each other through a `BroadcastChannel`. The portal opens the picker and the Office editor directly, with the host’s origin-bound session. Composers can lazy-load `@open-workspace/client-core/voice`. Its microphone streams PCM to the configured speech engine and returns the edited text, cursor and send or review choice to the host. Where the server gives a session to the device (an encrypted conversation, or the person's choice), `voice/device.ts` recognizes with the browser's Web Speech API instead, held to the device with `processLocally`, or with the browser maker's service where the organization turned that switch on; then no audio and no text leaves the page, and the server is only told how the session ended (V4). An app may contribute a side panel (`AppManifest.panel`): its button sits before the apps launcher in every header and in the editor's, and the open panel stands on the right of the page, which narrows beside it (`panels.tsx`, C1). What a person has open is described for a reader such as Copilot in the context protocol (`surface.ts`): the frame says which app, page or file is open, and an editor whose session has `surface` says what is selected in it. Drive and the shared Office homes use a phone list and a modal navigation drawer. The phone layout preference is independent of the desktop one. K3 adds the notification contracts and module integration ([decision 0052](../../docs/decisions/0052-notifications-rendered-per-reader.md)). An app may say whether the launcher offers it to this person (`AppManifest.offered`) and where a person starts when they arrive without naming a page, as after signing in (`AppManifest.landing`, asked once by the frame); the product bar takes an organization's own name and picture and a page's navigation in place of a product's mark and search (`ProductBar`'s `brand` and `navigation`). The company home of the sites module is their first user (S4). Over the interface pack the frame wears the organization's brand (U4, `brand.ts`): the app that keeps it hands it over (`AppManifest.brand`), and its color, corner shape and font reach every stylesheet through the pack's tokens; the organization's logo stands before the account in every header (its small mark on a phone, its name where there is no logo), its links under the apps in the launcher, and the product bar of a page that is the organization's own shows the organization's logo where the page has none. Text people wrote is handled as text in any language (G5, `text.ts`): a name is shown isolated (`UserText`, a `<bdi>`), keys pressed while an input method composes run nothing (`composing`), a name is held to 200 graphemes (`limitedInput`), and names are ordered by the interface language's collation and found by the rules of their own language (`byName` and `nameFilter` in `names.ts`, loaded with the pages that list files). The stylesheets name sides logically, so a right-to-left language turns the layout, and `direction.ts` is the check each package's tests run over its stylesheets. `fonts.ts`, loaded after the first script, puts the fonts for the reader's language and for the scripts their content shows into the interface pack's stacks, the deployment's sets before the system's; a deployment's sets are registered by the application or named in a `workspace-fonts` meta tag. No font for Chinese, Japanese, Korean or Arabic ships yet. The people picker, the @ behavior and the person card (`people/`, PE1): `PeoplePicker` for fields that pick people, `useMentions` for any text that takes @ with the plain logic and its tests in `mentions.ts`, `PersonName` and `MentionChip` that show the card on hover and focus and draw a name from its id, actions registered by the installed apps; Admin's Users and group pages use them. What an interface pack is built against (U2): `interface.ts` (`InterfacePack`, its contract version, `installPack`, which the application calls before the first page), the editors' commands as a catalog apart from their arrangement (`ui/arrange.ts`; the editor shell asks the pack in `editor/arrangement.ts`), the frames with named places (`frames/`: the bar, the editor and the home, Google's layout as the platform's own), and the components' class names as the skin's contract (`skin.ts`). |

## Owns

- App manifests, file kinds, routing, the launcher, the account menu, dialogs
- The editor shell: title bar, menus, toolbar, save state
- Contribution points: navigation, file menu, resource type, opener, context provider, side panel
- The shared people picker with its @ for any text input, and the person card, which every app uses instead of its own
- The storage facade and the API client
- The live channel in the page: `connectLive`, `liveChannel` and `useLiveEvents`
- How the page treats text a person wrote: isolation, composition, lengths in graphemes, the order and search of names
- The fonts behind the interface pack's own, per script, and the check that stylesheets name sides logically

## Offers to others

- The public client SDK that apps and modules' client packages build on

## Plan

| Step | Delivers | State |
| --- | --- | --- |
| W1 | Becomes a package with the same behavior | done |
| K3 | A place in every header for an app's own control, drawn before the launcher wherever the launcher is (`AppManifest.header`) | done |
| W5 | Shows and hides by the capabilities that come with each file | planned |
| U1 | Shared shell and product home styles read the interface tokens; the editor theme adapter reads the same ramps | in progress |
| U2 | What an interface pack is built against: `InterfacePack`, the command catalog, the frames' places, the list of the components' class names | in progress: all four are built and tested in Node; the end-to-end suite was not run in the batch that built it, and the frames and stylesheets are still the client core's ([interfaces/DESIGN.md](../../interfaces/DESIGN.md#open)) |
| W10 | Entry points for an embedded file picker and editor (AT-02) | done. Implemented in [#179](https://github.com/dream-num/open-workspace/pull/179); the picker follows Google Picker's measures of 2026-11-24 |
| K5 | The embedded editor in a native app's WebView (MOD-02): `/embed/editor?host=app`, the app's bridge, renewal in place, Back and the closing handshake (`src/embed/connection.ts`) | in progress: written, its browser case in `tests/embed.spec.ts` |
| S4 | What the company home needs of the shell: `AppManifest.offered` and `landing`, and the product bar's `brand` and `navigation` | done |
| U4 | The organization's brand on the page (`brand.ts`): an app says it keeps the brand (`AppManifest.brand`), the frame asks it once who is signed in is known and after the events it names, writes the ramp over the pack's primary palette and names the pack's shape and font contexts on the root element; the account menu shows the organization's logo, mark or name, the launcher its links, and a page of the organization's own falls back to its logo | done |
| K2 | The live channel: `connectLive()` with reconnecting, a growing pause and resuming after the last event; `useLiveEvents(types, handler, onReset)`; Drive's lists and the editor shell refresh on `files.file.*` | done |
| C1 | The context provider contribution point (`surface.ts`: the frame describes every page, an editor's session what is selected in it) and the side panels apps contribute (`AppManifest.panel`, `panels.tsx`: a button in every header, the panel on the right) | done |
| V1 | `VoiceInput`: the microphone, the listening composer, Send, Stop and Cancel, the live text, the silence rule, the states and the shortcut, with the server's engine | done |
| V4 | The engines on the device behind `VoiceInput`: the Web Speech API on the device, the vendor's service where its switch is on, the language pack fetched when the person asks, the session's end reported | done: `tests/voice-device.spec.ts` (VAT-11). The states were not compared with a Google screen: none has them ([ui/voice-input.md](../../docs/ui/voice-input.md)) |
| G3 | Texts as message ids from the module catalogs; the language chosen from the resolved context, not the browser | message ids done (G3.1, `src/i18n`); the language still comes from the browser until G2 |
| G5 | Logical direction, isolation of mixed text, IME composition, lengths in graphemes, the bundled fonts (GAT-23, GAT-24) | done for the client core's own pages: `text.ts`, `names.ts`, `direction.ts`, `fonts.ts` with their tests, and `tests/text.spec.ts`, which was written and not yet run in a browser. The font sets themselves are not added: the mechanism is tested with a stand-in ([DESIGN.md](DESIGN.md#open)). Not compared with a Google screen |
| PE1 | `PeoplePicker`, the @ behavior and `PersonCard`, filled from the directory (`organization.people.*`), for every app ([decision 0030](../../docs/decisions/0030-people-and-mentions.md)) | in progress: the components and their logic are built, with Admin's group page as their first user; Chat, to-dos, comments and Mail's compose take them in their own packages |

Set a step's state here when it is merged (`planned`, `in progress`, `done`), and keep the "Today" line true.

## Rules here

- Knows no app and no module
- The first script carries manifests only; the size check guards it
- Never imports the Univer SDK
- A stylesheet names sides logically (`inline-start`, `inline-end`); a physical left or right says why in a `physical:` comment, and the package's `direction.test.ts` refuses the rest
- A name is drawn through `UserText`, a key handler asks `composing` first, and a length is counted with `limited`, never with `maxLength` or `.length`
