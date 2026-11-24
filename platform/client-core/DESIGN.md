# Client core: technical design

How this part is built. What it owns and where it stands is in [README.md](README.md); the steps are in [PLAN.md](PLAN.md). Nothing here is built unless the README's "Today" line says so.

## Shape

`@open-workspace/client-core`: `api/` (the client for capabilities), `apps/` (manifests, kinds, contribution points), `shell/`, `editor/` (the editor shell), `ui/` (components, icons, overlays), `i18n/`, `storage/`.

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
- Where a person starts. An address that names a page is kept through signing in. One that names none, the workspace's address alone, shows the home app, unless an app of the organization says otherwise: the frame asks each app with `landing`, in the launcher's order, once as the page loads, waits at most three seconds for each, and goes to the first address named. An app answers from its own module, as the company home does from the organization's setting; the frame knows no app.

## Interface

The shell follows Google Workspace: the header with search, the launcher of nine dots and the account picture, measured on Google Drive. The editor shell follows Google's editors. Recorded in `docs/ui/editor.md` and `docs/ui/home.md`.

The rule for following a Google product, and the screens to capture, are in [docs/ui/references.md](../../docs/ui/references.md).

Google's look is one interface pack among those there can be. This part defines what a pack is built against and holds no look of its own once U2 is done: [docs/design/interface.md](../../docs/design/interface.md), [interfaces/](../../interfaces/README.md).

## Open

- Voice input on the device opens the microphone twice, once for the capture's meter and once inside the Web Speech API. Giving the recognizer the capture's own track (`start(track)` in Chrome) would make it one; it waits for a browser to try it in.
- Messages are in catalogs per module and language (G3.1). An administrator's overrides and published packs come with G3.2
