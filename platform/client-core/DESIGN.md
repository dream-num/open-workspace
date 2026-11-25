# Client core: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/client-core`: `api/` (the client for capabilities), `apps/` (manifests, kinds, contribution points), `shell/`, `editor/` (the editor shell), `ui/` (components, icons, overlays), `i18n/`, `storage/`, and `text.ts`, `names.ts`, `fonts.ts` and `direction.ts` for text, the order and search of names, fonts and direction. `interface.ts`, `frames/places.ts`, `navigation.ts`, `ui/arrange.ts` and `skin.ts` are what an interface pack is built against (U2); `frames/own.tsx` are the frames without a pack, and `base.css` what every pack needs.

## Contracts

A sketch of the shape, not a published interface. Names are settled when the step that builds them starts.

```ts
interface AppManifest { id: string; name: string; icon: Icon; color: string; Page: Component; kinds?: FileKind[]; contributes?: Contributions }

interface Contributions {
  navigation?: NavigationEntry[];
  fileActions?: FileAction[];                 // shown by a file's capabilities, never by a role worked out in the page
  contextProvider?: ContextProvider;          // tells Copilot what the person is looking at
  adminPages?: AdminPage[];
}

interface WorkspaceClient { call<I, O>(capability: string, input: I): Promise<O>; capabilitiesOf(resource: ResourceRef): FileCapabilities }
```

## Data

In the workspace database, in both of its forms, every row with its workspace.

- In the browser only: the offline copy of files, content and covers, and remembered choices

## How it works

- The first script holds manifests; an app's page and an editor load when they are opened.
- The page calls capabilities through one client, which carries the session and reports refusals with their reason.
- On a workspace server the page keeps one WebSocket for its account and organization (K2, `live.ts`). Listeners name the event types they want. When they need a fresh read, the page first checks that the session still belongs to the same scope. A temporary session lookup failure keeps the last known identity. The catalog follows `files.file.*`, coalesces changes during a read, and discards superseded responses.
- What a person may do with a file arrives with the file as capabilities; menus and buttons follow them and say why something is unavailable.
- Voice input is one component, `voice/VoiceInput.tsx`, loaded with the composer that shows it. `voice/session.ts` owns one capture and one engine and speaks in the messages of `platform/core/src/voice.ts`: with the server's engine they come over the WebSocket; with an engine on the device `voice/device.ts` makes the same messages from the browser's Web Speech API, so nothing above the session knows which one heard. Before asking the server, the component asks the browser which recognizers it has for the language (`deviceRecognizers`: `device` only with the language's pack installed, `vendor` for any browser with the API) and sends them with `models.voice.get` and the session's start; the server chooses. A session granted for the device sets `processLocally` or fails, and never continues with another engine. The capture worklet runs for every engine, for the timer, the meter, the silence rule and the longest duration; with an engine on the device its samples go nowhere. The session's end is reported to the server with `keepalive`, also on cancel and when the page is left ([design/voice-input.md, section 5](../../docs/design/voice-input.md#5-engines-on-the-device)).
- An interface pack (U2, [docs/design/interface.md](../../docs/design/interface.md)). The application installs one before the first page (`installPack`); a pack built for another `INTERFACE_CONTRACT` is refused with the reason. Three frames take named places (`frames/places.ts`): the bar from the product bar and the product home, the editor frame from the editor shell, the home frame from the product home; each is the pack's, or the platform's own (`frames/own.tsx`), which draws the places in order with no layout. The launcher and the drawer of the product homes offer their entries to the pack's `arrange.navigation` (`navigation.ts`) and draw them in its order and groups; which entries they offer stays theirs. When an editor opens, its declared menus, toolbar and actions become a catalog of commands by id and an arrangement of those ids (`ui/arrange.ts`); the pack may answer another arrangement for the kind of file, which is placed and checked, the menus' search keeping every declared command. Nothing of the arrangement decides whether a command runs: that and the file's capabilities are applied after it. The class names and data attributes a skin may style are listed in `skin.ts`, and `skin.test.ts` holds every stylesheet to them.
- Where a person starts. An address that names a page is kept through signing in. One that names none, the workspace's address alone, shows the home app, unless an app of the organization says otherwise: the frame asks each app with `landing`, in the launcher's order, once as the page loads, waits at most three seconds for each, and goes to the first address named. An app answers from its own module, as the company home does from the organization's setting; the frame knows no app.

- Text a person wrote (G5, `text.ts`). A name may be in any language and direction whatever the interface is in. Where one is drawn it goes through `UserText`, a `<bdi>`: its direction is its own first strong character's, and it does not reorder the date and the buttons beside it. Inside a message, where no markup can stand, a name with right-to-left letters or direction controls is wrapped in isolates (`embedded`); a plain name stays the string it was, so labels and test locators are unchanged. A field that takes a name has `dir="auto"` once it holds text.
- Composition. While an input method composes, Enter confirms a candidate and Escape discards it. Every key handler of the shell, the editor shell, the toolbar, the Share dialog and the product homes asks `composing(event)` first, which reads `isComposing` and the key code 229 that Safari reports for the Enter that ended a composition. A field's limit is not applied while composing, since what stands in it is not text yet.
- Lengths. A name is held to `NAME_LENGTH`, 200, counted in graphemes by `platform/intl`, in place of `maxLength`, which counts UTF-16 units and can halve an emoji.
- Order and search (`names.ts`). `byName(locale)` is the interface language's collation with digits by value, the order Drive's server pages by for the same language; `nameFilter(query, locale)` finds a name by the rules of the name's own language. The product homes and the embedded picker use them. They are apart from `text.ts` so that the search rules load with the pages that list files; the first script carries only what the shell needs, the isolation, the composition check and the grapheme count.
- Direction (`direction.ts`). The interface's direction is the language's, set on the root element by `i18n`. The stylesheets name sides logically, so in a left-to-right language every value is on the side it was, and a right-to-left one turns the layout without a second stylesheet. Icons do not turn, except those that point along the reading direction, which carry `ow-mirror`. `physicalSides` lists a stylesheet's physical declarations; each package's `direction.test.ts` requires none, apart from those marked `physical:` with their reason. `voice/` is left out of the client core's check until its package takes it on.
- Fonts (`fonts.ts`, a chunk of its own, loaded when the language is shown and when a text beyond Latin is drawn). The interface pack names the interface's fonts in three stacks; a character they lack falls to what stands behind them. For the scripts of the reader's languages, the interface's first and then the browser's, and for the scripts names on screen are written in (`UserText` reports them), the page puts the deployment's families and then the system's into the three stacks before their generic families, as an inline value on the root element. Only the sets of scripts in use are declared with `@font-face`, so a set without `unicode-range` is not fetched for a page that never shows its script. Sets come from `registerFonts(manifest, base)`, called by the application that bundles them, or from a manifest named by `<meta name="workspace-fonts" content="…">`, fetched once from the page's own origin. Without the tag nothing is requested; a manifest on another origin, or one that names files on one, is not used.

## Drafts kept on a conflict (EN1)

ENT-001 and ENT-002. The editor shell (`editor/Editor.tsx`) holds what an editor has when saving is refused for good: a whole-snapshot save the server refuses because the file moved on (`CHANGED_ELSEWHERE`), three failed saves in a row, or a collaborated editor's conflict (`CollaborationState.conflicts`) with changes the server had not taken. It stops saving, holds the editor read-only, and hands the editor's content to Drive as the person's draft (`drive.draft.keep`, `storage.ts`), again every ten seconds until the server has it; until then the tab holds it in memory and asks before it closes. Nothing of it is written to the browser's storage, for any file: a protected file keeps no draft anywhere (ENT-025), and the dialog says that its changes are kept nowhere. `editor/DraftDialog.tsx` offers Compare (the editor module's `compare`, from the file's content now and the draft), Download my changes (when the file's settings let the person download it, asked of the server again; otherwise disabled with the reason), Keep mine as a copy (`drive.draft.copy`, which opens the copy), Later and Keep theirs (the draft goes and the editor opens again from the server). A draft found when a file opens is offered in a bar under the toolbar. Without a server nothing conflicts between tabs, and a save that keeps failing offers only the download.

## Interface

The shell follows Google Workspace: the header with search, the launcher of nine dots and the account picture, measured on Google Drive. The editor shell follows Google's editors. Recorded in `docs/ui/editor.md` and `docs/ui/home.md`; the frames and stylesheets that draw them are the pack `google`'s, apart from those that load with a component's chunk.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

Google's look is one interface pack among those there can be. This part defines what a pack is built against (U2); Google's frames, its shell and home stylesheets and its navigation are in the pack ([interfaces/DESIGN.md](../../interfaces/DESIGN.md#open)): [docs/design/interface.md](../../docs/design/interface.md), [interfaces/](../../interfaces/README.md).

## Open

- EN1: three failed saves in a row count as saving that keeps failing, and a draft not yet kept is handed to the server again every ten seconds. Neither Google nor Microsoft publishes a number for either; they are constants of the shell, not settings, until someone needs to change them.

- **Which fonts ship.** The mechanism is built and tested with a stand-in manifest; no font was added, since a dependency and its license are the owner's to add. The sets it was built for are the Fontsource packages of Noto Sans, all under OFL-1.1, which [decision 0019](../../docs/decisions/0019-licenses.md) allows: `@fontsource-variable/noto-sans-sc` 5.3.1, `noto-sans-tc` 5.3.1, `noto-sans-hk` 5.3.1, `noto-sans-jp` 5.3.1, `noto-sans-kr` 5.3.1 and `noto-sans-arabic` 5.3.0 (versions as published on 2026-11-24). They unpack to between 1.2 and 5.9 MB each, cut into `unicode-range` slices a browser fetches one by one. Adding them means: the packages in the root `package.json` and [docs/licenses.md](../../docs/licenses.md), and in `apps/web` one `registerFonts` call per set, loaded with `import()` for the scripts in use, so that the first script and the first stylesheet do not grow.
- **Where a deployment's own fonts are served from.** The design names a font provider chosen by `WORKSPACE_FONTS_PROVIDER`. Today the page reads a manifest beside itself (the meta tag) and the files lie under the page's root. A provider in the server, with a directory of its own that survives an upgrade of the page and a route that serves it, needs a setting in `platform/server-core/src/config.ts` and a route in `apps/api`, which are not this part's.
- **The pack's stacks are extended from outside.** The script families are put into `--ow-font-family-display`, `-body` and `-mono` as inline values on the root element. An interface pack should name the place itself, a token such as `--ow-font-family-script` that its stacks include, so that a pack decides where the script fonts stand. U2 built the pack's contract without it: the token and `fonts.ts` change together, and it waits for the step that takes on the fonts again.
- **Right-to-left is prepared, not accepted.** No right-to-left language is offered yet (decision 0009), so no person has used the interface in one. Known to remain physical: the positions of menus and popovers worked out in script, `background-position` in other packages' stylesheets, and every other package's own stylesheet, which `physicalSides` can be run over as each is taken on. Univer's rendering of right-to-left content is Univer's (decision 0009) and G6's.
- **Not compared with a Google screen.** The issue asks for Google Docs' font menu, line heights and right-to-left paragraphs to be measured into `docs/ui/editor.md`. This step ran without a browser and without access to a Google account; the section there says what is built and that the measures are missing.

- Voice input on the device opens the microphone twice, once for the capture's meter and once inside the Web Speech API. Giving the recognizer the capture's own track (`start(track)` in Chrome) would make it one; it waits for a browser to try it in.
- Messages are in catalogs per module and language (G3.1). An administrator's overrides and published packs come with G3.2
